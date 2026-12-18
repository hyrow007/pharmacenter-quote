#!/usr/bin/env python3
"""PharmaCenter print agent -- runs on the Raspberry Pi wired to the Zebra.

Every few seconds it asks ship.pharmacenter.app for the next label in the
print queue (sending its key and what CUPS says about the printer), prints
the PDF on the Zebra through CUPS, waits for CUPS to finish, and reports
printed / failed back. It only ever connects OUT to the app.

Config comes from /etc/pharmacenter-print-agent.env (see install.sh).
Python 3 standard library only.
"""
import base64
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

VERSION = "1.3"
APP = os.environ.get("APP_URL", "https://ship.pharmacenter.app").rstrip("/")
KEY = os.environ.get("AGENT_KEY", "")
PRINTER_ID = os.environ.get("PRINTER_ID", "zebra-1")
CUPS = os.environ.get("CUPS_PRINTER", "zebra")
POLL = float(os.environ.get("POLL_SECONDS", "3"))
# ZPL ^MD darkness adjustment (-30..30). The CUPS raster path printed blank on
# PharmaCenter's FedEx fanfold stock (2026-12-17); a direct ZPL job with ^MD15
# printed dark, so labels are rendered here and sent as a ZPL graphic.
DARKNESS = int(os.environ.get("DARKNESS", "15"))
DPI = 203
WIDTH_DOTS = 812   # 4 in
HEIGHT_DOTS = 1218  # 6 in
# FedEx's thermal stock (part 156148-434) is 4 x 6.75 in: a 0.75 in doc tab plus
# the 4x6 label. Measured 2026-12-17: printing at the stock's top put the label
# 0.75 in early, across the tab. On 12/18 the FedEx samples at 152 dots just
# touched the tab's cut line with ~0.1 in spare at the bottom, so the offset is
# 162 dots (0.8 in) on 6.75 in stock. The 4x6
# image starts below the tab. Plain 4x6 stock: TOP_OFFSET_DOTS=0, STOCK_LENGTH_DOTS=1218.
TOP_OFFSET_DOTS = int(os.environ.get("TOP_OFFSET_DOTS", "162"))
STOCK_LENGTH_DOTS = int(os.environ.get("STOCK_LENGTH_DOTS", "1370"))
PRINT_TIMEOUT = 120


def log(*a):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), *a, flush=True)


def post(path, body):
    req = urllib.request.Request(
        APP + path,
        data=json.dumps(body).encode(),
        method="POST",
        headers={
            "Authorization": "Bearer " + KEY,
            "X-Printer-Id": PRINTER_ID,
            "Content-Type": "application/json",
            "User-Agent": "pharmacenter-print-agent/" + VERSION,
        },
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        raw = r.read()
        return json.loads(raw) if raw else {}


def run(cmd, timeout=15):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def printer_status():
    try:
        out = run(["lpstat", "-p", CUPS]).stdout.strip()
        return out.splitlines()[0][:200] if out else "printer '%s' not found in CUPS" % CUPS
    except Exception as e:  # noqa: BLE001
        return "lpstat failed: %s" % e


def printer_disabled():
    return "disabled" in printer_status()


def pdf_to_zpl(pdf_path):
    """Render page 1 at 203 dpi, 1-bit (pdftoppm -mono -> PBM P4), as a ZPL ^GFA graphic."""
    out = pdf_path + "-r"
    r = run(["pdftoppm", "-mono", "-r", str(DPI), "-singlefile", "-f", "1", "-l", "1", pdf_path, out], timeout=60)
    if r.returncode != 0:
        raise RuntimeError("pdftoppm failed: " + (r.stderr or r.stdout).strip()[:200])
    with open(out + ".pbm", "rb") as f:
        data = f.read()
    os.unlink(out + ".pbm")
    # P4 header: "P4", optional comments, width, height, then packed rows (1 = black).
    tokens, pos = [], 0
    while len(tokens) < 3:
        while data[pos:pos + 1].isspace():
            pos += 1
        if data[pos:pos + 1] == b"#":
            pos = data.index(b"\n", pos) + 1
            continue
        end = pos
        while not data[end:end + 1].isspace():
            end += 1
        tokens.append(data[pos:end])
        pos = end
    pos += 1
    if tokens[0] != b"P4":
        raise RuntimeError("unexpected image format")
    w, h = int(tokens[1]), int(tokens[2])
    src_row = (w + 7) // 8
    rows = [data[pos + i * src_row: pos + (i + 1) * src_row] for i in range(h)]
    # Fit to 4x6: crop anything wider/taller, pad narrower/shorter with white.
    dst_row = (WIDTH_DOTS + 7) // 8
    rows = [(row[:dst_row]).ljust(dst_row, b"\x00") for row in rows[:HEIGHT_DOTS]]
    body = b"".join(rows)
    total = len(body)
    return ("^XA^MD%d^PW%d^LL%d^LH0,0^FO0,%d^GFA,%d,%d,%d,%s^FS^XZ" % (
        DARKNESS, WIDTH_DOTS, STOCK_LENGTH_DOTS, TOP_OFFSET_DOTS, total, total, dst_row, body.hex().upper())).encode()


def print_pdf(pdf, title):
    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as f:
        f.write(pdf)
        path = f.name
    try:
        if printer_disabled():
            # A stopped queue (paper out, lid open) is re-enabled once; if the
            # printer still refuses, the job fails with CUPS's own words.
            run(["cupsenable", CUPS])
        if pdf[:5] == b"%PDF-":
            try:
                zpl = pdf_to_zpl(path)
            except Exception as e:  # noqa: BLE001
                return False, "could not render the label: %s" % e
        elif b"^XA" in pdf[:4096]:
            # FedEx ZPLII (thermal labels): sent as is, with our darkness
            # after the first ^XA. FedEx places it on the doc-tab stock.
            zpl = pdf.replace(b"^XA", b"^XA^MD%d" % DARKNESS, 1)
        else:
            return False, "not a PDF or ZPL label"
        zpl_path = path + ".zpl"
        with open(zpl_path, "wb") as f:
            f.write(zpl)
        r = run(["lp", "-d", CUPS, "-t", (title or "label")[:60], "-o", "raw", zpl_path], timeout=30)
        try:
            os.unlink(zpl_path)
        except OSError:
            pass
        if r.returncode != 0:
            return False, (r.stderr or r.stdout).strip()[:300] or "lp failed"
        m = re.search(r"request id is (\S+)", r.stdout)
        job = m.group(1) if m else None
        deadline = time.time() + PRINT_TIMEOUT
        while time.time() < deadline:
            pending = run(["lpstat", "-o", CUPS]).stdout
            if not job or job not in pending:
                return True, None
            if printer_disabled():
                return False, printer_status()
            time.sleep(1)
        return False, "still in the CUPS queue after %ds: %s" % (PRINT_TIMEOUT, printer_status())
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def main():
    if not KEY:
        log("AGENT_KEY is not set (see /etc/pharmacenter-print-agent.env)")
        sys.exit(2)
    log("print agent %s for %s -> CUPS '%s', polling %s every %ss" % (VERSION, PRINTER_ID, CUPS, APP, POLL))
    backoff = POLL
    while True:
        try:
            r = post("/api/shipping/print-agent/next", {"status": printer_status(), "version": VERSION})
            backoff = POLL
            job = r.get("job")
            if not job:
                time.sleep(POLL)
                continue
            log("job %s: %s" % (job["id"], job.get("title")))
            ok, err = print_pdf(base64.b64decode(r["pdf"]), job.get("title") or "")
            post("/api/shipping/print-agent/done", {"id": job["id"], "ok": ok, "error": err})
            log("job %s: %s" % (job["id"], "printed" if ok else "FAILED " + str(err)))
        except urllib.error.HTTPError as e:
            log("app said %s %s" % (e.code, e.reason))
            if e.code == 401:
                log("the agent key was refused -- make a new one on the shipping page (admins) and re-run install.sh")
                backoff = 60
            else:
                backoff = min(backoff * 2, 60)
            time.sleep(backoff)
        except Exception as e:  # noqa: BLE001  network down, app redeploying...
            log("error:", e)
            backoff = min(backoff * 2, 60)
            time.sleep(backoff)


if __name__ == "__main__":
    main()
