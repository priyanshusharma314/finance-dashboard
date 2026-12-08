"""POST /api/ingest/statement: read a monthly ICICI or HDFC savings-account statement PDF, the
monthly CDSL Consolidated Account Statement (CAS), or an EPFO member passbook.

/api/ingest/statement?whatsapp=1 is also the Kosh WhatsApp bot's webhook (Meta's WhatsApp Cloud
API): a PDF or EPFO balance message forwarded to the bot is read and saved, and the bot replies
with what it saved. See "WhatsApp bot" below.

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
import urllib.error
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


# ---------------------------------------------------------------------------------------------
# EPFO member passbook (one per Member ID, i.e. per employer). Password: date of birth DDMMYYYY
# (STATEMENT_PASSWORD_EPF). Layout: a header (establishment, member ID, DOB, UAN), the balance
# now (employee / employer / pension), then per financial year one row per credit or debit
# (wage month, date, CR/DR, particulars, EPF and EPS wages, employee / employer / pension amounts)
# and the year's totals: contributions, transfers in, withdrawals, interest, closing balance.
# Kept: the employer's name, the last 4 digits of the member ID, the amounts and dates. Not kept:
# the full member ID, name, date of birth, UAN or wages.

EPF_LATEST = "dhan:epf"
EPF_HISTORY = "dhan:epf:history"
EPF_PASSBOOK = "dhan:epf:passbook"
FULL_MEMBER_ID = re.compile(r"^[A-Z]{5}\d{10,17}$")
WAGE_MONTH = re.compile(r"^([A-Z][a-z]{2})-(\d{4})$")
WHOLE = re.compile(r"^-?[\d,]+(?:\.\d{1,2})?$")
FY_HEADER = re.compile(r"Financial Year\s*-\s*(\d{4})\s*-\s*(\d{4})", re.I)
SUMMARY = [("contributions", re.compile(r"^Total Contributions", re.I)), ("transfersIn", re.compile(r"^Total Transfer", re.I)),
           ("withdrawals", re.compile(r"^Total Withdrawals", re.I)), ("interest", re.compile(r"^Interest credited", re.I)),
           ("closing", re.compile(r"^Closing Balance", re.I))]
SHORT_MONTHS = {m: i + 1 for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"])}


def utc_iso(moment):
    """Like JavaScript's toISOString(), so stored times compare as strings."""
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def epf_key(member_id):
    """The same key lib/epf.js makes from the WhatsApp bot's masked ID ('ABCDE0XXXXXXXXX00012345'):
    the 5-letter office code and the last 5 digits."""
    import hashlib
    member_id = member_id.upper()
    return "pf:" + hashlib.sha256(f"{member_id[:5]}|{member_id[-5:]}".encode()).hexdigest()[:16]


def is_epf_passbook(pages):
    text = " ".join(l["text"] for lines in pages[:1] for l in lines).upper()
    return "MEMBER PASSBOOK" in text and "PROVIDENT FUND" in text


def printed_rows(pages):
    """Each page's lines grouped into printed rows (same baseline, give or take), left to right."""
    for lines in pages:
        rows = []
        for line in sorted(lines, key=lambda l: (l["top"], l["x0"])):
            if rows and abs(rows[-1][0]["top"] - line["top"]) <= 2.5:
                rows[-1].append(line)
            else:
                rows.append([line])
        for row in rows:
            yield sorted(row, key=lambda l: l["x0"])


def three_amounts(row):
    """Employee, employer and pension: the last three numbers on a row (wages come before them)."""
    numbers = [to_paise(l["text"]) for l in row if l["x0"] > 300 and WHOLE.match(l["text"])]
    if len(numbers) < 3 or None in numbers[-3:]:
        return None
    employee, employer, pension = numbers[-3:]
    return {"employeePaise": employee, "employerPaise": employer, "pensionPaise": pension}


def entry_kind(type_, particulars):
    text = particulars.lower()
    if re.match(r"int\b", text) or "interest" in text:
        return "interest"
    if "transfer" in text or "trf" in text:
        return "transfer"
    if type_ == "DR" or "claim" in text or "withdraw" in text:
        return "withdrawal"
    return "contribution" if "cont" in text else "other"


def parse_epf(pages):
    member = employer = printed = balance = fy = None
    years, entries, warnings = {}, [], []
    establishment_x = balance_label = None
    for row in printed_rows(pages):
        texts = [l["text"] for l in row]
        joined = " ".join(texts)
        if member is None:
            member = next((t for t in texts if FULL_MEMBER_ID.match(t)), None)
        if printed is None:
            m = re.search(r"Printed On:\s*(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})", joined)
            if m:
                dd, mm, yyyy, h, mi, s = (int(v) for v in m.groups())
                printed = datetime(yyyy, mm, dd, h, mi, s).isoformat() + "+05:30"
        if "ESTABLISHMENT ID/NAME" in joined.upper():
            establishment_x = row[0]["x0"]
            continue
        if establishment_x is not None and employer is None:
            names = [l["text"] for l in row if abs(l["x0"] - establishment_x) < 15 and re.search(r"[A-Za-z]{3}", l["text"]) and not FULL_MEMBER_ID.match(l["text"])]
            if names:
                employer = (tidy(names[0]) or names[0])[:80]
        if "EMPLOYEE BALANCE" in joined.upper():
            balance_label = True
            continue
        if balance_label is True and fy is None:
            numbers = [to_paise(t) for t in texts if WHOLE.match(t)]
            if len(numbers) >= 3:
                balance = {"employeePaise": numbers[0], "employerPaise": numbers[1], "pensionPaise": numbers[2]}
                balance_label = False
        m = FY_HEADER.search(joined)
        if m:
            fy = f"{m.group(1)}-{m.group(2)[2:]}"
            years.setdefault(fy, {"fy": fy})
            continue
        if fy is None:
            continue
        wage = WAGE_MONTH.match(texts[0]) if row[0]["x0"] < 80 else None
        if wage and wage.group(1).lower() in SHORT_MONTHS:
            amounts = three_amounts(row)
            date = next((to_iso(t) for t in texts[1:] if to_iso(t)), None)
            type_ = next((t for t in texts if t in ("CR", "DR")), "CR")
            particulars = " ".join(t for t in texts[1:] if not WHOLE.match(t) and not to_iso(t) and t not in ("CR", "DR"))
            if amounts is None:
                warnings.append(f"A {wage.group(0)} row had no amounts.")
                continue
            entries.append({"fy": fy, "month": f"{wage.group(2)}-{SHORT_MONTHS[wage.group(1).lower()]:02d}", "date": date,
                            "type": type_, "kind": entry_kind(type_, particulars), **amounts})
            continue
        for field, pattern in SUMMARY:
            if pattern.match(joined):
                amounts = three_amounts(row)
                if amounts:
                    years[fy][field] = amounts
                    if field == "closing":
                        on = re.search(r"(\d{2})/(\d{2})/(\d{4})", joined)
                        years[fy]["closingOn"] = to_iso(on.group(0).replace("/", "-")) if on else None
                break
    if member is None or (balance is None and not any("closing" in y for y in years.values())):
        raise Unsupported()
    if balance is None:
        balance = {k: v for k, v in years[max(y for y in years if "closing" in years[y])]["closing"].items()}
    for y in years.values():  # the rows should add up to the year's printed total
        rows = [e for e in entries if e["fy"] == y["fy"] and e["kind"] == "contribution"]
        if "contributions" in y and rows and sum(e["employeePaise"] for e in rows) != y["contributions"]["employeePaise"]:
            warnings.append(f"FY {y['fy']}: monthly rows don't add up to the year's total.")
    contributions = [e["date"] for e in entries if e["kind"] == "contribution" and e["date"]]
    return {
        "key": epf_key(member), "label": member[-4:], "employer": employer, "printedAt": printed,
        "balance": balance, "lastContribution": max(contributions) if contributions else None,
        "years": sorted(years.values(), key=lambda y: y["fy"]), "entries": entries, "warnings": warnings,
    }


def save_epf(passbook, store, now_iso):
    """Saves the passbook (merged with earlier ones by financial year) and its balance as the
    account's latest check, in the same shape lib/epf.js keeps the WhatsApp bot's replies."""
    key = passbook["key"]
    old = store(["HGET", EPF_PASSBOOK, key]).get("result")
    old = json.loads(old) if old else {"years": [], "entries": []}
    fys = {y["fy"] for y in passbook["years"]}
    merged = {
        **{k: passbook[k] for k in ("key", "label", "employer", "printedAt", "lastContribution")},
        "years": sorted([y for y in old["years"] if y["fy"] not in fys] + passbook["years"], key=lambda y: y["fy"]),
        "entries": [e for e in old["entries"] if e["fy"] not in fys] + passbook["entries"],
        "importedAt": now_iso,
    }
    store(["HSET", EPF_PASSBOOK, key, json.dumps(merged)])
    b = passbook["balance"]
    checked_at = utc_iso(datetime.fromisoformat(passbook["printedAt"])) if passbook["printedAt"] else now_iso
    record = {"key": key, "label": passbook["label"], "totalPaise": b["employeePaise"] + b["employerPaise"], **b,
              "lastContribution": passbook["lastContribution"], "checkedAt": checked_at, "source": "passbook"}
    added = store(["HSETNX", EPF_HISTORY, f"{key}|{record['lastContribution'] or ''}|{record['totalPaise']}", json.dumps(record)]).get("result") == 1
    current = store(["HGET", EPF_LATEST, key]).get("result")
    if not current or json.loads(current)["checkedAt"] <= checked_at:
        store(["HSET", EPF_LATEST, key, json.dumps(record)])
    return record, added


def is_cas(pages):
    text = " ".join(l["text"] for lines in pages[:2] for l in lines).upper()
    return "CONSOLIDATED ACCOUNT STATEMENT" in text and "CENTRAL DEPOSITORY SERVICES" in text


def parse_pdf(pdf_bytes, passwords):
    """Bank statements in this PDF. Raises Unsupported for anything else."""
    return parse_bank(read_lines(pdf_bytes, passwords))


def parse_document(pdf_bytes, passwords):
    """('statements', [bank statement]), ('cas', CDSL CAS holdings) or ('epf', EPFO passbook)."""
    pages = read_lines(pdf_bytes, passwords)
    if is_epf_passbook(pages):
        return "epf", parse_epf(pages)
    try:
        return "statements", parse_bank(pages)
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


def locked_error(passwords):
    # Say how many passwords this deployment has (never which), so a missing redeploy or a
    # variable saved only for Preview is told apart from a wrong password.
    if not passwords:
        return "This deployment has no STATEMENT_PASSWORD_* variable. Add it in Vercel for Production, then redeploy.", 0
    count = sum(1 for k, v in os.environ.items() if k.startswith("STATEMENT_PASSWORD") and v)
    return (f"Tried {count} STATEMENT_PASSWORD_* value(s); none opens this PDF. An EPF passbook opens with your date of birth "
            "as DDMMYYYY (STATEMENT_PASSWORD_EPF); a CDSL CAS with your PAN in capitals."), count


def read_and_save(pdf_bytes, store):
    """Reads any supported PDF and saves it. (status, payload, reply for WhatsApp)."""
    if not pdf_bytes.startswith(b"%PDF"):
        return 400, {"error": "Not a PDF."}, "That file isn't a PDF."
    passwords = passwords_from_env()
    try:
        kind, parsed = parse_document(pdf_bytes, passwords)
    except Locked:
        error, count = locked_error(passwords)
        return 423, {"passwordsTried": count, "error": error}, "Couldn't open that PDF. " + error
    except Unsupported:
        error = "Not an EPF passbook, an ICICI or HDFC savings account statement or a CDSL CAS."
        return 422, {"error": error}, error
    except Exception:
        return 422, {"error": "Couldn't read this PDF."}, "Couldn't read that PDF."

    imported_at = utc_iso(datetime.now(timezone.utc))
    if kind == "epf":
        try:
            record, added = save_epf(parsed, store, imported_at)
        except Exception:
            return 500, {"error": "Couldn't save the passbook."}, "Couldn't save the passbook. Try again in a bit."
        name = parsed["employer"] or "PF account"
        months = sum(1 for e in parsed["entries"] if e["kind"] == "contribution")
        reply = (f"Saved your EPF passbook for {name} (••{parsed['label']}): balance {rupees(record['totalPaise'])}"
                 f" (you {rupees(record['employeePaise'])}, employer {rupees(record['employerPaise'])}), {months} monthly"
                 f" contribution{'' if months == 1 else 's'}{', latest ' + month_name(parsed['lastContribution']) if parsed['lastContribution'] else ''}.")
        if parsed["warnings"]:
            reply += " Note: " + " ".join(parsed["warnings"])
        return 201, {"ok": True, "epf": {"label": parsed["label"], "added": added, "years": [y["fy"] for y in parsed["years"]],
                                          "entries": len(parsed["entries"]), "warnings": parsed["warnings"]}}, reply
    if kind == "cas":
        try:
            store(["HSET", CAS_KEY, parsed["asOf"], json.dumps({**parsed, "importedAt": imported_at})])
        except Exception:
            return 500, {"error": "Couldn't save the CAS."}, "Couldn't save the CAS. Try again in a bit."
        return 201, {"ok": True, "cas": {
            "asOf": parsed["asOf"], "valuePaise": parsed["valuePaise"], "warnings": parsed["warnings"],
            "accounts": [{"depository": a["depository"], "dp": a["dp"], "holdings": len(a["holdings"])} for a in parsed["accounts"]]}}, \
            f"Saved your CDSL CAS as on {parsed['asOf']}."

    statements = parsed
    try:
        for s in statements:
            field = f"{s['bank']}:{s['accountHint']}:{s['periodFrom']}"
            store(["HSET", STATEMENTS_KEY, field, json.dumps({**s, "importedAt": imported_at})])
    except Exception:
        return 500, {"error": "Couldn't save the statement."}, "Couldn't save the statement. Try again in a bit."
    return 201, {"ok": True, "statements": [
        {k: s[k] for k in ("bank", "accountHint", "periodFrom", "periodTo", "warnings")} | {"rows": len(s["rows"])} for s in statements]}, \
        "Saved " + ", ".join(f"{s['bank']} ••{s['accountHint']} {s['periodFrom']} to {s['periodTo']}" for s in statements) + "."


def rupees(paise):
    """₹1,23,456 (Indian grouping, whole rupees)."""
    whole = str(round(paise / 100))
    head, tail = whole[:-3], whole[-3:]
    groups = []
    while len(head) > 2:
        groups.insert(0, head[-2:])
        head = head[:-2]
    return "₹" + ",".join(([head] if head else []) + groups + [tail])


def month_name(ymd):
    return datetime.fromisoformat(ymd).strftime("%b %Y")


def handle(method, headers, body, store=None):
    """POST from the Gmail script / Shortcut with X-Ingest-Token. Returns (status, payload)."""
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
    status, payload, _ = read_and_save(pdf_bytes, store or redis)
    return status, payload


# ---------------------------------------------------------------------------------------------
# WhatsApp bot (Meta's WhatsApp Cloud API). Forward the EPFO passbook PDF to the bot's number, or
# a bank statement / CDSL CAS PDF, or the EPFO bot's "Your EPF Balance" message; it replies with
# what it saved. Webhook URL: https://YOUR-DOMAIN/api/ingest/statement?whatsapp=1
# Vercel env: WHATSAPP_TOKEN (permanent system-user token), WHATSAPP_APP_SECRET (signs every
# webhook), WHATSAPP_PHONE_NUMBER_ID (the bot's number), WHATSAPP_VERIFY_TOKEN (any random value,
# typed again in Meta's webhook settings), WHATSAPP_ALLOWED_FROM (your WhatsApp number with
# country code, digits only; comma-separate several). Messages from anyone else are ignored.

GRAPH = "https://graph.facebook.com/" + (os.environ.get("WHATSAPP_API_VERSION") or "v23.0")
MAX_MEDIA_BYTES = 10_000_000
HELP = ("*Ask me about your money*, like “net worth”, “balance”, “spent today”, “what’s due”, “budgets”, "
        "“loan”, “PPF” or “food last month”.\n\n"
        "Forward me your EPFO passbook PDF (EPFO bot → Download Passbook) or its “Your EPF Balance” message, "
        "and I'll update Kosh. ICICI/HDFC statement PDFs and CDSL CAS PDFs work too.")
GREETING = re.compile(r"^\s*(?:hi|hello|hey|help|menu|start)\b", re.I)


def http_request(url, data=None, headers=None, method=None, limit=MAX_MEDIA_BYTES):
    request = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    with urllib.request.urlopen(request, timeout=20) as response:
        body = response.read(limit + 1)
        if len(body) > limit:
            raise ValueError("Too large.")
        return response.status, body


def graph(path, body=None, http=http_request):
    headers = {"Authorization": "Bearer " + os.environ.get("WHATSAPP_TOKEN", "")}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode()
    return json.loads(http(f"{GRAPH}/{path}", data=data, headers=headers, method="POST" if body is not None else "GET")[1])


def download_media(media_id, http=http_request):
    info = graph(media_id, http=http)
    if int(info.get("file_size") or 0) > MAX_MEDIA_BYTES:
        raise ValueError("Too large.")
    return http(info["url"], headers={"Authorization": "Bearer " + os.environ.get("WHATSAPP_TOKEN", "")})[1]


def send_text(to, text, http=http_request):
    graph(f"{os.environ.get('WHATSAPP_PHONE_NUMBER_ID', '')}/messages",
          {"messaging_product": "whatsapp", "to": to, "type": "text", "text": {"body": text[:4000]}}, http=http)


def allowed_senders():
    return {re.sub(r"\D", "", n) for n in (os.environ.get("WHATSAPP_ALLOWED_FROM") or "").split(",") if re.sub(r"\D", "", n)}


def signature_ok(header, body):
    secret = os.environ.get("WHATSAPP_APP_SECRET") or ""
    if not secret or not header or not header.startswith("sha256="):
        return False
    expected = hmac.new(secret.encode(), body, "sha256").hexdigest()
    return hmac.compare_digest(header[7:], expected)


def epf_text_reply(text, host, http=http_request):
    """The EPFO bot's balance message goes to the SMS endpoint, where lib/epf.js reads it."""
    try:
        status, body = http(f"https://{host}/api/ingest/sms", data=json.dumps({"epf_text": text}).encode(),
                            headers={"Content-Type": "application/json", "X-Ingest-Token": os.environ.get("INGEST_TOKEN", "")}, method="POST")
        result = json.loads(body)
    except urllib.error.HTTPError as error:
        result = json.loads(error.read() or b"{}")
    return result.get("message") or result.get("error") or "Couldn't save that."


def ask_text_reply(text, host, http=http_request):
    """Any other text is a question about your money: lib/bot.js answers it via the SMS endpoint."""
    try:
        status, body = http(f"https://{host}/api/ingest/sms", data=json.dumps({"ask_text": text[:2000]}).encode(),
                            headers={"Content-Type": "application/json", "X-Ingest-Token": os.environ.get("INGEST_TOKEN", "")}, method="POST")
        result = json.loads(body)
    except urllib.error.HTTPError as error:
        result = json.loads(error.read() or b"{}")
    except Exception:
        return "Couldn't look that up just now. Try again in a minute."
    return result.get("message") or result.get("error") or HELP


def whatsapp_message(message, host, store, http=http_request):
    """Handles one incoming message. Returns the reply text, or None to stay silent."""
    if re.sub(r"\D", "", str(message.get("from", ""))) not in allowed_senders():
        return None
    # Meta can deliver the same message more than once.
    if store(["SET", f"dhan:wa:seen:{message.get('id')}", "1", "NX", "EX", "604800"]).get("result") != "OK":
        return None
    # When you last wrote: WhatsApp delivers the bot's own alerts only within a day of this (lib/whatsapp.js).
    store(["SET", "dhan:wa:last", str(int(datetime.now(timezone.utc).timestamp() * 1000))])
    kind = message.get("type")
    if kind == "document":
        document = message.get("document") or {}
        if "pdf" not in str(document.get("mime_type", "")).lower():
            return "Send it as a PDF."
        try:
            pdf_bytes = download_media(document["id"], http=http)
        except Exception:
            return "Couldn't download that file from WhatsApp. Forward it again in a minute."
        return read_and_save(pdf_bytes, store)[2]
    if kind == "text":
        text = str((message.get("text") or {}).get("body", ""))
        if re.search(r"total\s+pf\s+balance", text, re.I):
            return epf_text_reply(text, host, http=http)
        if not text.strip() or GREETING.match(text):
            return HELP
        return ask_text_reply(text, host, http=http)
    return HELP


def whatsapp(method, query, headers, body, store=None, http=http_request):
    """Meta's webhook. GET: the one-time subscription check. POST: messages. Returns (status, payload)."""
    store = store or redis
    if method == "GET":
        token = os.environ.get("WHATSAPP_VERIFY_TOKEN") or ""
        given = (query.get("hub.verify_token") or [""])[0]
        if query.get("hub.mode", [""])[0] == "subscribe" and token and hmac.compare_digest(given.encode(), token.encode()):
            return 200, (query.get("hub.challenge") or [""])[0]
        return 403, {"error": "Verification failed."}
    if method != "POST":
        return 405, {"error": "Method not allowed"}
    if not signature_ok(headers.get("x-hub-signature-256"), body):
        return 401, {"error": "Bad signature."}
    try:
        data = json.loads(body or b"{}")
    except ValueError:
        return 400, {"error": "Invalid JSON."}
    for entry in data.get("entry") or []:
        for change in entry.get("changes") or []:
            for message in (change.get("value") or {}).get("messages") or []:
                try:
                    reply = whatsapp_message(message, headers.get("host") or "", store, http=http)
                    if reply:
                        send_text(message["from"], reply, http=http)
                except Exception:
                    pass  # Always answer 200, or Meta keeps retrying; nothing about the message is logged.
    return 200, {"ok": True}


class handler(BaseHTTPRequestHandler):
    def _respond(self, status, payload):
        text = isinstance(payload, str)
        data = payload.encode() if text else json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "text/plain" if text else "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _dispatch(self):
        from urllib.parse import parse_qs, urlsplit
        length = int(self.headers.get("content-length") or 0)
        if length > MAX_BODY_BYTES:
            return self._respond(413, {"error": "PDF too large."})
        body = self.rfile.read(length) if length else b""
        query = parse_qs(urlsplit(self.path).query)
        if "whatsapp" in query:
            host = self.headers.get("x-forwarded-host") or self.headers.get("host") or ""
            status, payload = whatsapp(self.command, query, {"x-hub-signature-256": self.headers.get("x-hub-signature-256"), "host": host}, body)
        else:
            status, payload = handle(self.command, {"x-ingest-token": self.headers.get("x-ingest-token")}, body)
        self._respond(status, payload)

    do_POST = _dispatch
    do_GET = _dispatch

    def log_message(self, *args):
        pass  # Never log request details: the body is a bank statement or your EPF passbook.
