"""POST /api/ingest/statement: read a monthly ICICI or HDFC savings-account statement PDF, or the
monthly CDSL Consolidated Account Statement (CAS).

Called by the Gmail Apps Script (scripts/gmail-cdsl-sync.gs) with the same X-Ingest-Token as the
SMS Shortcut. Body: JSON {"pdf": "<base64 PDF>"}.

Bank statement PDFs arrive password-protected. The passwords live only in Vercel environment
variables (STATEMENT_PASSWORD_ICICI, STATEMENT_PASSWORD_HDFC, or any STATEMENT_PASSWORD_*); each
is tried in turn. The PDF exists only in memory for this request.

What is stored, per account and statement period, in the hash dhan:statements: bank, the account's
last 4 digits, the period, opening/closing balance and one row per transaction (date, debit/credit,
amount, running balance, counterparty name). No account numbers, addresses, UPI IDs or reference
numbers are kept. lib/statements.js compares these rows with the SMS transactions.

A CDSL CAS is stored in the hash dhan:demat:cas, keyed by its "as on" date: per demat account the
depository and broker (DP) name, and per holding the ISIN, name, units, price and value. No BO IDs,
PAN or address. lib/demat.js uses it as the true holdings on that date.

Python because pdfminer (already deployed for api/cas.py) gives each text line's position, which
is what makes these column layouts readable.
"""

import base64
import binascii
import hmac
import io
import json
import os
import re
import urllib.request
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from http.server import BaseHTTPRequestHandler

STATEMENTS_KEY = "dhan:statements"
CAS_KEY = "dhan:demat:cas"
MAX_BODY_BYTES = 4_400_000

DATE = re.compile(r"^(\d{2})[/-](\d{2})[/-](\d{2}|\d{4})$")
AMOUNT = re.compile(r"^-?[\d,]+\.\d{2}(?:\s*(?:Cr|Dr|CR|DR))?$")
MONTHS = {m: i + 1 for i, m in enumerate(
    ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"])}


class Locked(Exception):
    pass


class Unsupported(Exception):
    pass


# ---------------------------------------------------------------------------------------------
# PDF -> positioned text lines

def unlock(pdf_bytes, passwords):
    """The first password (none first) that opens the PDF. Raises Locked if none does."""
    from pdfminer.pdfdocument import PDFDocument, PDFPasswordIncorrect
    from pdfminer.pdfparser import PDFParser

    for password in [""] + passwords:
        try:
            PDFDocument(PDFParser(io.BytesIO(pdf_bytes)), password=password)
            return password
        except PDFPasswordIncorrect:
            continue
        except ValueError:
            continue  # AES-256 (R6) rejects some characters, e.g. a stray newline, before checking
    raise Locked()


def read_lines(pdf_bytes, passwords, figures=False):
    """[[{top, x0, x1, text}] per page], opened with the first password that works.
    figures: also read text drawn inside figures (the CDSL CAS puts every page in one)."""
    from pdfminer.high_level import extract_pages
    from pdfminer.layout import LAParams, LTFigure, LTTextContainer, LTTextLine

    def walk(element, page, lines):
        for child in element:
            if isinstance(child, LTTextLine):
                if child.get_text().strip():
                    lines.append({"top": page.height - child.y1, "x0": child.x0, "x1": child.x1,
                                  "text": " ".join(child.get_text().split())})
            elif isinstance(child, LTTextContainer) or (figures and isinstance(child, LTFigure)):
                walk(child, page, lines)

    pages = []
    laparams = LAParams(all_texts=True) if figures else None
    for page in extract_pages(io.BytesIO(pdf_bytes), password=unlock(pdf_bytes, passwords), laparams=laparams):
        lines = []
        walk(page, page, lines)
        lines.sort(key=lambda l: (round(l["top"]), l["x0"]))
        pages.append(lines)
    return pages


def to_paise(text):
    try:
        value = Decimal(re.sub(r"[,\s]|Cr|Dr|CR|DR", "", text))
    except InvalidOperation:
        return None
    return int((value * 100).quantize(Decimal(1)))


def to_iso(text):
    match = DATE.match(text.strip())
    if not match:
        return None
    dd, mm, yy = match.groups()
    year = int(yy) + 2000 if len(yy) == 2 else int(yy)
    try:
        return datetime(year, int(mm), int(dd)).date().isoformat()
    except ValueError:
        return None


def leading_date(text):
    """The date a table line starts with. Older ICICI statements print the date and the mode
    in one line ('25-07-2025 NET BANKING')."""
    words = text.split()
    return to_iso(words[0]) if words else None


def long_date(text):
    """'October 01, 2026' -> '2026-10-01'."""
    match = re.match(r"([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})", text.strip())
    if not match or match.group(1).lower() not in MONTHS:
        return None
    return datetime(int(match.group(3)), MONTHS[match.group(1).lower()], int(match.group(2))).date().isoformat()


def value_right_of(lines, label):
    """The text to the right of a 'Label : value' pair on the same printed line."""
    for line in lines:
        if line["text"].lower().startswith(label.lower()):
            rest = line["text"][len(label):].strip(" :")
            if rest:
                return rest
            same_row = [l for l in lines if abs(l["top"] - line["top"]) < 3 and l["x0"] > line["x1"]]
            if same_row:
                return min(same_row, key=lambda l: l["x0"])["text"].strip(" :")
    return None


# ---------------------------------------------------------------------------------------------
# Counterparty names: keep the payee's name, drop UPI IDs, account and reference numbers.

def tidy(name):
    name = re.split(r"\bValue Dt\b|\bRef\b", name)[0]  # HDFC: "... Value Dt 12/11/2026 Ref 1234"
    name = re.sub(r"\S*[@*]\S*", " ", name)            # UPI IDs and masked numbers
    name = re.sub(r"\b[A-Z]{4}0[A-Z0-9]{6}\b", " ", name)  # IFSC codes
    name = re.sub(r"\b\w*\d{5,}\w*\b", " ", name)        # references, account numbers
    name = " ".join(name.replace("/", " ").split()).strip(" -.,")
    return name[:60] or None


def hdfc_counterparty(narration):
    text = narration.strip()
    for prefix in ("UPI-", "IMPS-", "NEFT CR-", "NEFT DR-", "RTGS CR-", "RTGS DR-"):
        if text.upper().startswith(prefix):
            parts = [p.strip() for p in text[len(prefix):].split("-")]
            # UPI-<name>-<vpa>...; NEFT/IMPS/RTGS-<ifsc or ref>-<name>-...
            candidates = parts[:1] if prefix == "UPI-" else parts[1:2] + parts[:1]
            for part in candidates:
                name = tidy(part)
                if name and not re.fullmatch(r"[A-Z]{4}0\w+|\d+", part):
                    return name
    match = re.match(r"ACH\s*[DC]-\s*(.+?)(?:-|$)", text, re.I)
    if match:
        return tidy(re.sub(r"\s+PR$", "", match.group(1).strip()))
    return tidy(text)


def icici_counterparty(lines):
    for text in lines:
        if text.upper() in ("B/F", "C/F"):
            return None
        if text.upper().startswith("UPI/"):
            parts = text.split("/")
            return tidy(parts[1]) if len(parts) > 1 else None
        return tidy(text)
    return None


# ---------------------------------------------------------------------------------------------
# Transaction tables. Both banks print one row per transaction with the date, amounts and running
# balance on one line; the narration wraps over several lines (HDFC: starting on the date line,
# ICICI: centred around it). Amounts are assigned to a column by their right edge.

def table_rows(lines, header_top, end_top, date_x, narration_x, columns, centred):
    """date_x: date lines start left of this. narration_x: (left, right) of the narration column.
    columns: {'withdrawal': x1, 'deposit': x1, 'balance': x1}, the right edges of the header labels.
    centred: the narration is vertically centred on the date line (ICICI) rather than starting on it (HDFC)."""
    dates = [l for l in lines if header_top + 2 < l["top"] < end_top and l["x0"] < date_x and leading_date(l["text"])]
    texts = sorted((l for l in lines if header_top + 2 < l["top"] < end_top and narration_x[0] <= l["x0"] < narration_x[1] - 5),
                   key=lambda l: l["top"])
    narrations = centred_blocks(dates, texts) if centred else [
        [t["text"] for t in texts if d["top"] - 2 <= t["top"] < (dates[i + 1]["top"] - 2 if i + 1 < len(dates) else end_top)]
        for i, d in enumerate(dates)]

    rows = []
    for date_line, narration in zip(dates, narrations):
        amounts = {}
        for line in lines:
            if abs(line["top"] - date_line["top"]) < 2.5 and line["x0"] > narration_x[1] - 5 and AMOUNT.match(line["text"]):
                column = min(columns, key=lambda c: abs(columns[c] - line["x1"]))
                amounts[column] = to_paise(line["text"])
        rows.append({"date": leading_date(date_line["text"]), "withdrawal": amounts.get("withdrawal") or 0,
                     "deposit": amounts.get("deposit") or 0, "balance": amounts.get("balance"), "narration": narration})
    return rows


def centred_blocks(dates, texts):
    """Split the narration lines into consecutive runs, one per date, each centred on its date line.
    Midpoints between dates don't work: a one-line row next to a four-line row puts the boundary
    inside the bigger row."""
    blocks, start = [], 0
    for index, date_line in enumerate(dates):
        remaining = len(texts) - start
        rows_left = len(dates) - index - 1
        best_k, best_gap = 0, float("inf")
        for k in range(1, min(10, remaining) + 1):
            if index + 1 < len(dates) and start + k < len(texts) and texts[start + k - 1]["top"] > dates[index + 1]["top"] + 2:
                break  # this run would reach past the next row's date line
            gap = abs(sum(t["top"] for t in texts[start:start + k]) / k - date_line["top"])
            if gap < best_gap - 0.5:
                best_k, best_gap = k, gap
        if rows_left == 0:
            best_k = remaining  # the last row takes whatever is left before the total
        blocks.append([t["text"] for t in texts[start:start + best_k]])
        start += best_k
    return blocks


def find_header(lines, labels):
    """The printed table header: a line for each label, all on one row."""
    for line in lines:
        if line["text"].lower() == labels[0].lower():
            row = [l for l in lines if abs(l["top"] - line["top"]) < 3]
            found = {label: next((l for l in row if l["text"].lower() == label.lower()), None) for label in labels}
            if all(found.values()):
                return line["top"], found
    return None, None


def first_top(lines, pattern, after):
    tops = [l["top"] for l in lines if l["top"] > after and re.match(pattern, l["text"])]
    return min(tops) if tops else 10_000


def parse_hdfc(pages):
    accounts = {}
    summary = None
    for lines in pages:
        header_top, header = find_header(lines, ["Txn Date", "Narration", "Withdrawals", "Deposits", "Closing Balance"])
        if header_top is None:
            continue
        number = re.sub(r"\D", "", value_right_of(lines, "Account Number") or "")
        period = re.search(r"(\d{2}/\d{2}/\d{2,4})\s+To\s+(\d{2}/\d{2}/\d{2,4})", value_right_of(lines, "Statement From") or "")
        if len(number) < 4 or not period:
            continue
        key = (number[-4:], to_iso(period.group(1)), to_iso(period.group(2)))
        account = accounts.setdefault(key, {"opening": to_paise(value_right_of(lines, "Opening Balance") or ""), "rows": []})
        end_top = first_top(lines, r"^(SUMMARY|STATEMENT SUMMARY)\b", header_top)
        date_x = header["Txn Date"]["x1"]
        narration_x = (date_x + 5, header["Withdrawals"]["x0"])
        columns = {"withdrawal": header["Withdrawals"]["x1"], "deposit": header["Deposits"]["x1"], "balance": header["Closing Balance"]["x1"]}
        for row in table_rows(lines, header_top, end_top, date_x, narration_x, columns, centred=False):
            row["name"] = hdfc_counterparty(" ".join(row.pop("narration")))
            account["rows"].append(row)
        if end_top < 10_000:
            summary = hdfc_summary(lines, end_top)
            if summary:
                account["summary"] = summary
    return [dict(bank="HDFC", accountHint=k[0], periodFrom=k[1], periodTo=k[2], **v) for k, v in accounts.items()]


def hdfc_summary(lines, top):
    """SUMMARY block: Opening Balance, Debit Amount, Credit Amount, Closing Balance, then counts."""
    numbers = sorted((l for l in lines if l["top"] > top and AMOUNT.match(l["text"])), key=lambda l: (round(l["top"]), l["x0"]))
    counts = sorted((l for l in lines if l["top"] > top and re.fullmatch(r"\d{1,5}", l["text"])), key=lambda l: l["x0"])
    if len(numbers) < 4:
        return None
    opening, debits, credits, closing = (to_paise(n["text"]) for n in numbers[:4])
    result = {"opening": opening, "debits": debits, "credits": credits, "closing": closing}
    if len(counts) >= 2:
        result["debitCount"], result["creditCount"] = int(counts[0]["text"]), int(counts[1]["text"])
    return result


def parse_icici(pages):
    accounts = {}
    for lines in pages:
        header_top, header = find_header(lines, ["DATE", "PARTICULARS", "DEPOSITS", "WITHDRAWALS", "BALANCE"])
        if header_top is None:
            continue
        title = " ".join(l["text"] for l in lines if l["top"] < header_top)
        match = re.search(r"Statement of Transactions in .*?Account\s+X*(\d{3,6})\s+in\s+\w+\s+for the period\s+"
                          r"([A-Za-z]+ \d{1,2}, \d{4})\s*-\s*([A-Za-z]+ \d{1,2}, \d{4})", title)
        if not match:
            continue
        key = (match.group(1)[-4:], long_date(match.group(2)), long_date(match.group(3)))
        account = accounts.setdefault(key, {"opening": None, "rows": []})
        end_top = first_top(lines, r"^Total:?$", header_top)
        narration_x = (header["PARTICULARS"]["x0"] - 3, header["DEPOSITS"]["x0"])
        columns = {"deposit": header["DEPOSITS"]["x1"], "withdrawal": header["WITHDRAWALS"]["x1"], "balance": header["BALANCE"]["x1"]}
        for row in table_rows(lines, header_top, end_top, header["DATE"]["x1"], narration_x, columns, centred=True):
            narration = row.pop("narration")
            if any(t.upper() == "B/F" for t in narration) and not row["withdrawal"] and not row["deposit"]:
                if account["opening"] is None and not account["rows"]:
                    account["opening"] = row["balance"]
                continue
            row["name"] = icici_counterparty(narration)
            account["rows"].append(row)
    return [dict(bank="ICICI", accountHint=k[0], periodFrom=k[1], periodTo=k[2], **v) for k, v in accounts.items()]


def finish(account):
    """Debit/credit from the running balance, checked against the amount columns."""
    previous = account.get("opening")
    breaks = 0
    rows = []
    for row in account["rows"]:
        amount = row["withdrawal"] or row["deposit"]
        kind = "debit" if row["withdrawal"] else "credit"
        if previous is not None and row["balance"] is not None:
            delta = row["balance"] - previous
            if abs(delta) == amount and amount:
                kind = "credit" if delta > 0 else "debit"
            else:
                breaks += 1
        if amount:
            rows.append({"date": row["date"], "kind": kind, "amountPaise": amount, "balancePaise": row["balance"], "name": row["name"]})
        if row["balance"] is not None:
            previous = row["balance"]
    closing = next((r["balancePaise"] for r in reversed(rows) if r["balancePaise"] is not None), account.get("opening"))
    warnings = []
    if breaks:
        warnings.append(f"{breaks} row(s) don't follow the running balance")
    summary = account.get("summary")
    if summary:
        debits = sum(r["amountPaise"] for r in rows if r["kind"] == "debit")
        credits = sum(r["amountPaise"] for r in rows if r["kind"] == "credit")
        if (summary["debits"], summary["credits"], summary["closing"]) != (debits, credits, closing):
            warnings.append("totals don't match the statement summary")
    return {
        "bank": account["bank"], "accountHint": account["accountHint"],
        "periodFrom": account["periodFrom"], "periodTo": account["periodTo"],
        "openingPaise": account.get("opening"), "closingPaise": closing,
        "rows": rows, "warnings": warnings,
    }


# ---------------------------------------------------------------------------------------------
# CDSL Consolidated Account Statement (CAS): the month-end holdings of every demat account.

NUMBER = re.compile(r"^-?[\d,]+(?:\.\d+)?$")
ISIN = re.compile(r"^IN[A-Z0-9]{9}\d$")


def number(word):
    return 0.0 if word == "--" else float(word.replace(",", "")) if NUMBER.match(word) else None


def cas_name(isin, lines):
    """'SBI FUNDS MANAGEMENT LIMITED#SBI MF-SBI GOLD FUND DIRECT PL GROWTH' -> 'SBI GOLD FUND DIRECT
    PL GROWTH'; 'VODAFONE IDEA LTD # EQUITY SHARES' -> 'VODAFONE IDEA LTD'."""
    name = " ".join(lines)
    if "#" in name:
        if isin.startswith("INF"):
            name = re.sub(r"^.*?\bMF\s*-\s*", "", name.split("#")[-1].strip()) or name.split("#")[-1]
        else:
            name = name.split("#")[0]
    return " ".join(name.split())[:80]


def parse_cas(pages):
    """{asOf, accounts: [{depository, dp, holdings: [{isin, name, units, price, valuePaise}],
    valuePaise}], valuePaise, warnings}. Only the holdings tables are read: no BO IDs, PAN or address."""
    stream = [dict(l, top=l["top"] + index * 10_000) for index, lines in enumerate(pages) for l in lines]
    stream.sort(key=lambda l: (round(l["top"]), l["x0"]))
    warnings, accounts, as_of = [], [], None
    depository, dp = None, None

    i = 0
    while i < len(stream):
        text = stream[i]["text"]
        held = re.match(r"DEMAT ACCOUNTS HELD WITH (CDSL|NSDL)", text)
        if held:
            depository = held.group(1)
        named = re.match(r"DP Name\s*:\s*(.+)", text)
        if named:
            dp = " ".join(named.group(1).split())
        heading = re.match(r"HOLDING STATEMENT AS ON (\d{2}-\d{2}-\d{4})", text)
        if not heading or "OTHER DETAILS" in text.upper():  # margin-pledge records, no balances
            i += 1
            continue

        as_of = to_iso(heading.group(1))
        start = stream[i]["top"]
        end_index = next((j for j in range(i + 1, len(stream)) if stream[j]["text"].startswith("Portfolio Value")), None)
        if end_index is None:
            warnings.append(f"{dp}: the holdings table has no Portfolio Value line.")
            break
        # The table ends at the Portfolio Value line, or earlier at an "(Other Details)" table of
        # margin-pledge records for the same holdings (one row per pledge, all zero balances).
        table_end = next((j for j in range(i + 1, end_index) if "OTHER DETAILS" in stream[j]["text"].upper()
                          and stream[j]["text"].startswith("HOLDING STATEMENT")), end_index)
        end = stream[table_end]["top"]
        section = [l for l in stream[i + 1:table_end] if start < l["top"] < end]
        isins = [l for l in section if ISIN.match(l["text"]) and l["x0"] < 100]
        names = sorted((l for l in section if 95 <= l["x0"] <= 115 and l["x1"] < 245 and l["text"].isascii()), key=lambda l: l["top"])
        names = [n for n in names if not isins or n["top"] > isins[0]["top"] - 25]  # not the column headers
        blocks = centred_blocks(isins, names) if isins else []

        holdings = []
        for isin_line, block in zip(isins, blocks):
            top = isin_line["top"]
            # The current balance is the first figure right of the security name, on the ISIN line
            # (CDSL) or the line just above it (NSDL prints its 'a)' and 'b)' balances on two lines).
            near = [l for l in section if top - 8 <= l["top"] <= top + 2.5 and l["x0"] > 160]
            first_row = min((round(l["top"]) for l in near), default=None)
            current = [l for l in near if round(l["top"]) == first_row]
            units = number(min(current, key=lambda l: l["x0"])["text"].split()[0]) if current else None
            words = [w for l in sorted((l for l in section if abs(l["top"] - top) < 2.5 and l["x0"] > 160), key=lambda l: l["x0"])
                     for w in l["text"].split()]
            value = number(words[-1]) if words else None
            price = number(words[-2]) if len(words) > 1 else None
            if units is None or value is None:
                warnings.append(f"Couldn't read the row for {isin_line['text']}.")
                continue
            if price and abs(units * price - value) > max(1.0, value * 0.005):
                warnings.append(f"{isin_line['text']}: units × price doesn't match the value.")
            holdings.append({"isin": isin_line["text"], "name": cas_name(isin_line["text"], block),
                             "units": round(units, 4), "price": price, "valuePaise": round(value * 100)})

        stated = re.search(r"([\d,]+\.\d{2})\s+as on", stream[end_index]["text"])
        total = sum(h["valuePaise"] for h in holdings)
        if stated and to_paise(stated.group(1)) != total:
            warnings.append(f"{dp}: holdings add up to {total / 100:.2f}, the statement says {stated.group(1)}.")
        accounts.append({"depository": depository, "dp": dp, "holdings": holdings, "valuePaise": total})
        i = end_index + 1

    if not as_of:
        raise Unsupported()
    text = " ".join(l["text"] for l in stream)
    stated = re.search(r"Total Portfolio Value across investments\s+\S*\s*([\d,]+\.\d{2})", text)
    read = sum(a["valuePaise"] for a in accounts)
    if stated and to_paise(stated.group(1)) != read:
        warnings.append(f"The CAS total is {stated.group(1)}; the holdings read add up to {read / 100:.2f}.")
    period = re.search(r"FOR THE PERIOD FROM (\d{2}-\d{2}-\d{4}) TO (\d{2}-\d{2}-\d{4})", text)
    if re.search(r"MF Folios", text, re.I) and not re.search(r"No MF Folios", text, re.I):
        warnings.append("This CAS also lists mutual fund folios held outside demat; those aren't read from it.")
    return {"asOf": as_of, "periodFrom": to_iso(period.group(1)) if period else None,
            "periodTo": to_iso(period.group(2)) if period else as_of,
            "accounts": accounts, "valuePaise": sum(a["valuePaise"] for a in accounts), "warnings": warnings}


def is_cas(pages):
    text = " ".join(l["text"] for lines in pages[:2] for l in lines).upper()
    return "CONSOLIDATED ACCOUNT STATEMENT" in text and "CENTRAL DEPOSITORY SERVICES" in text


def parse_pdf(pdf_bytes, passwords):
    """Bank statements in this PDF. Raises Unsupported for anything else."""
    return parse_bank(read_lines(pdf_bytes, passwords))


def parse_document(pdf_bytes, passwords):
    """('statements', [bank statement]) or ('cas', CDSL CAS holdings)."""
    try:
        return "statements", parse_bank(read_lines(pdf_bytes, passwords))
    except Unsupported:
        pages = read_lines(pdf_bytes, passwords, figures=True)
        if is_cas(pages):
            return "cas", parse_cas(pages)
        raise


def parse_bank(pages):
    text = " ".join(l["text"] for lines in pages[:3] for l in lines).upper()
    if "HDFC" in text and any(find_header(lines, ["Txn Date", "Narration"])[0] is not None for lines in pages):
        accounts = parse_hdfc(pages)
    elif "ICICI" in text and "STATEMENT OF TRANSACTIONS IN" in text:
        accounts = parse_icici(pages)
    else:
        raise Unsupported()
    statements = [finish(a) for a in accounts if a["periodFrom"] and a["periodTo"]]
    if not statements:
        raise Unsupported()
    return statements


# ---------------------------------------------------------------------------------------------
# HTTP

def redis(command):
    url = os.environ.get("UPSTASH_REDIS_REST_URL") or os.environ.get("KV_REST_API_URL")
    token = os.environ.get("UPSTASH_REDIS_REST_TOKEN") or os.environ.get("KV_REST_API_TOKEN")
    if not url or not token:
        raise RuntimeError("Storage is not configured.")
    request = urllib.request.Request(url, data=json.dumps(command).encode(),
                                     headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.loads(response.read())


def passwords_from_env():
    """Each STATEMENT_PASSWORD_* value, plus a copy without surrounding whitespace (a value pasted
    into Vercel can keep an invisible trailing space or newline)."""
    values = [v for k, v in sorted(os.environ.items()) if k.startswith("STATEMENT_PASSWORD") and v]
    return list(dict.fromkeys(values + [v.strip() for v in values if v.strip()]))


def token_ok(header):
    expected = os.environ.get("INGEST_TOKEN") or ""
    return bool(header) and bool(expected) and hmac.compare_digest(header.encode(), expected.encode())


def handle(method, headers, body, store=None):
    """Pure request handler, returns (status, payload)."""
    if method != "POST":
        return 405, {"error": "Method not allowed"}
    if not token_ok(headers.get("x-ingest-token")):
        return 401, {"error": "Unauthorised"}
    if len(body) > MAX_BODY_BYTES:
        return 413, {"error": "PDF too large."}
    try:
        pdf_bytes = base64.b64decode(str(json.loads(body or b"{}").get("pdf", "")), validate=True)
    except (ValueError, binascii.Error, AttributeError):
        return 400, {"error": "Send the PDF as base64 in \"pdf\"."}
    if not pdf_bytes.startswith(b"%PDF"):
        return 400, {"error": "Not a PDF."}

    passwords = passwords_from_env()
    try:
        kind, parsed = parse_document(pdf_bytes, passwords)
    except Locked:
        # Say how many passwords this deployment has (never which), so a missing redeploy or a
        # variable saved only for Preview is told apart from a wrong password.
        if not passwords:
            return 423, {"passwordsTried": 0, "error": "This deployment has no STATEMENT_PASSWORD_* variable. Add it in Vercel for Production, then redeploy."}
        count = sum(1 for k, v in os.environ.items() if k.startswith("STATEMENT_PASSWORD") and v)
        return 423, {"passwordsTried": count, "error": f"Tried {count} STATEMENT_PASSWORD_* value(s); none opens this PDF. Check the password format the email gives (a CDSL CAS opens with your PAN in capitals)."}
    except Unsupported:
        return 422, {"error": "Not an ICICI or HDFC savings account statement or a CDSL CAS."}
    except Exception:
        return 422, {"error": "Couldn't read this PDF."}

    imported_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    if kind == "cas":
        try:
            (store or redis)(["HSET", CAS_KEY, parsed["asOf"], json.dumps({**parsed, "importedAt": imported_at})])
        except Exception:
            return 500, {"error": "Couldn't save the CAS."}
        return 201, {"ok": True, "cas": {
            "asOf": parsed["asOf"], "valuePaise": parsed["valuePaise"], "warnings": parsed["warnings"],
            "accounts": [{"depository": a["depository"], "dp": a["dp"], "holdings": len(a["holdings"])} for a in parsed["accounts"]]}}

    statements = parsed
    try:
        for s in statements:
            field = f"{s['bank']}:{s['accountHint']}:{s['periodFrom']}"
            (store or redis)(["HSET", STATEMENTS_KEY, field, json.dumps({**s, "importedAt": imported_at})])
    except Exception:
        return 500, {"error": "Couldn't save the statement."}
    return 201, {"ok": True, "statements": [
        {k: s[k] for k in ("bank", "accountHint", "periodFrom", "periodTo", "warnings")} | {"rows": len(s["rows"])} for s in statements]}


class handler(BaseHTTPRequestHandler):
    def _respond(self, status, payload):
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _dispatch(self):
        length = int(self.headers.get("content-length") or 0)
        if length > MAX_BODY_BYTES:
            return self._respond(413, {"error": "PDF too large."})
        body = self.rfile.read(length) if length else b""
        status, payload = handle(self.command, {"x-ingest-token": self.headers.get("x-ingest-token")}, body)
        self._respond(status, payload)

    do_POST = _dispatch
    do_GET = _dispatch

    def log_message(self, *args):
        pass  # Never log request details: the body is a bank statement.
