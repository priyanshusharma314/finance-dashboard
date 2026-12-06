"""POST /api/cas: parse a CAMS/KFintech Consolidated Account Statement and save fund holdings.

Body: JSON {"password": "...", "pdf": "<base64 PDF>"}. The PDF and its password exist only in
memory for this request. What is stored is the minimum needed to value the portfolio: scheme,
ISIN/AMFI code, units, cost and the statement's own valuation. No PAN, folio numbers, names,
addresses or transactions are kept.

Python because casparser (the maintained open-source CAS parser) is Python. The session check
mirrors lib/auth.js; keep the two in step.
"""

import base64
import binascii
import hashlib
import hmac
import io
import json
import os
import time
import urllib.request
from datetime import date, datetime, timezone
from decimal import Decimal
from http.server import BaseHTTPRequestHandler

COOKIE = "dhan_session"
PORTFOLIO_KEY = "dhan:portfolio:mf"
MAX_BODY_BYTES = 4_400_000  # Vercel rejects request bodies over 4.5 MB anyway.
MIN_UNITS = Decimal("0.0005")


def auth_configured():
    return len(os.environ.get("DASHBOARD_PASSWORD", "")) >= 12 and len(os.environ.get("SESSION_SECRET", "")) >= 32


def is_authenticated(cookie_header, now_ms=None):
    if not auth_configured():
        return False
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    value = None
    for part in (cookie_header or "").split(";"):
        part = part.strip()
        if part.startswith(COOKIE + "="):
            value = part[len(COOKIE) + 1:]
    if not value or "." not in value:
        return False
    expires, signature = value.split(".", 1)
    if not expires.isdigit() or int(expires) <= now_ms:
        return False
    digest = hmac.new(os.environ["SESSION_SECRET"].encode(), expires.encode(), hashlib.sha256).digest()
    expected = base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
    return hmac.compare_digest(expected, signature)


def redis(command):
    url = os.environ.get("UPSTASH_REDIS_REST_URL") or os.environ.get("KV_REST_API_URL")
    token = os.environ.get("UPSTASH_REDIS_REST_TOKEN") or os.environ.get("KV_REST_API_TOKEN")
    if not url or not token:
        raise RuntimeError("Storage is not configured.")
    request = urllib.request.Request(
        url,
        data=json.dumps(command).encode(),
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.loads(response.read())


def to_paise(amount):
    return None if amount is None else int((Decimal(str(amount)) * 100).quantize(Decimal(1)))


def iso(value):
    if isinstance(value, (date, datetime)):
        return value.isoformat()[:10]
    try:
        return datetime.strptime(str(value), "%d-%b-%Y").date().isoformat()
    except ValueError:
        return str(value)


def holdings_from_cas(cas):
    """Collapse folios into one holding per scheme (the same fund bought via two apps = two folios)."""
    merged = {}
    for folio in cas.folios:
        for scheme in folio.schemes:
            units = Decimal(str(scheme.close))
            if units < MIN_UNITS:
                continue  # Fully redeemed.
            key = scheme.isin or scheme.amfi or scheme.scheme
            valuation = scheme.valuation
            entry = merged.setdefault(key, {
                "isin": scheme.isin,
                "amfi": scheme.amfi,
                "name": " ".join(scheme.scheme.split()),
                "amc": " ".join((folio.amc or "").split()),
                "type": scheme.type if scheme.type in ("EQUITY", "DEBT") else "OTHER",
                "units": Decimal(0),
                "costPaise": 0,
                "costKnown": True,
                "statementNav": float(valuation.nav or 0),
                "statementValuePaise": 0,
                "statementDate": iso(valuation.date),
            })
            entry["units"] += units
            entry["statementValuePaise"] += to_paise(valuation.value) or 0
            cost = to_paise(valuation.cost)
            if cost is None:
                entry["costKnown"] = False
            else:
                entry["costPaise"] += cost

    holdings = []
    for entry in merged.values():
        entry["units"] = float(entry["units"])
        if not entry.pop("costKnown"):
            entry["costPaise"] = None
        holdings.append(entry)
    holdings.sort(key=lambda h: -h["statementValuePaise"])
    return holdings


def parse_statement(pdf_bytes, password):
    # Imported lazily so the auth/validation paths stay fast and testable without the parser.
    from casparser import read_cas_pdf
    from casparser.exceptions import CASParseError, IncorrectPasswordError

    try:
        cas = read_cas_pdf(io.BytesIO(pdf_bytes), password, force_pdfminer=True)
    except IncorrectPasswordError:
        return None, (400, "That password didn't open the PDF.")
    except CASParseError:
        return None, (422, "Couldn't read this PDF. Use the CAMS + KFintech consolidated statement (CAS).")
    except Exception:  # pdfminer raises a zoo of errors on non-CAS or damaged files.
        return None, (422, "Couldn't read this PDF. Use the CAMS + KFintech consolidated statement (CAS).")
    return cas, None


def handle(method, headers, body):
    """Pure request handler, returns (status, payload). Kept separate from the HTTP plumbing for tests."""
    if method != "POST":
        return 405, {"error": "Method not allowed"}
    if not is_authenticated(headers.get("cookie")):
        return 401, {"error": "Sign in required"}
    if len(body) > MAX_BODY_BYTES:
        return 413, {"error": "That file is too large. CAS PDFs are usually well under 3 MB."}
    try:
        payload = json.loads(body or b"{}")
        password = str(payload.get("password", ""))
        pdf_bytes = base64.b64decode(str(payload.get("pdf", "")), validate=True)
    except (ValueError, binascii.Error, AttributeError):
        return 400, {"error": "Send the PDF and its password."}
    if not pdf_bytes.startswith(b"%PDF"):
        return 400, {"error": "That file isn't a PDF."}
    if not password or len(password) > 64:
        return 400, {"error": "Enter the password you chose when requesting the CAS."}

    cas, error = parse_statement(pdf_bytes, password)
    if error:
        return error[0], {"error": error[1]}

    holdings = holdings_from_cas(cas)
    if not holdings:
        return 422, {"error": "No fund holdings with a balance were found in this statement."}

    record = {
        "uploadedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "statementFrom": iso(cas.statement_period.from_),
        "statementTo": iso(cas.statement_period.to),
        "casType": str(cas.cas_type),
        "holdings": holdings,
    }
    try:
        redis(["SET", PORTFOLIO_KEY, json.dumps(record)])
    except Exception:
        return 500, {"error": "Couldn't save your holdings. Try again."}
    return 201, {
        "ok": True,
        "schemes": len(holdings),
        "statementTo": record["statementTo"],
        "valuePaise": sum(h["statementValuePaise"] for h in holdings),
    }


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
            return self._respond(413, {"error": "That file is too large. CAS PDFs are usually well under 3 MB."})
        body = self.rfile.read(length) if length else b""
        status, payload = handle(self.command, {"cookie": self.headers.get("cookie")}, body)
        self._respond(status, payload)

    do_POST = _dispatch
    do_GET = _dispatch
    do_PUT = _dispatch
    do_DELETE = _dispatch

    def log_message(self, *args):
        pass  # Never log request details: the body holds the statement and its password.
