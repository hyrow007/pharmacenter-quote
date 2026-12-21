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

VERSION = "1.4"
APP = os.environ.get("APP_URL", "https://ship.pharmacenter.app").rstrip("/")
KEY = os.environ.get("AGENT_KEY", "")
PRINTER_ID = os.environ.get("PRINTER_ID", "zebra-1")
CUPS = os.environ.get("CUPS_PRINTER", "zebra")
POLL = float(os.environ.get("POLL_SECONDS", "3"))
# Optional second printer on the same Pi: the DYMO LabelWriter 4XL for sample-
# bottle labels (DYMO 30334, 2.25 x 1.25 in). Its PDFs go through the CUPS
# DYMO driver as they are (no ZPL). Set by install.sh when a DYMO is on USB.
DYMO_PRINTER_ID = os.environ.get("DYMO_PRINTER_ID", "")
DYMO_CUPS = os.environ.get("DYMO_CUPS_PRINTER", "dymo")
DYMO_MEDIA = os.environ.get("DYMO_MEDIA", "w162h90")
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


def post(path, body, printer_id=None):
    req = urllib.request.Request(
        APP + path,
        data=json.dumps(body).encode(),
        method="POST",
        headers={
            "Authorization": "Bearer " + KEY,
            "X-Printer-Id": printer_id or PRINTER_ID,
            "Content-Type": "application/json",
            "User-Agent": "pharmacenter-print-agent/" + VERSION,
        },
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        raw = r.read()
        return json.loads(raw) if raw else {}


def run(cmd, timeout=15):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def printer_status(cups=None):
    cups = cups or CUPS
    try:
        out = run(["lpstat", "-p", cups]).stdout.strip()
        return out.splitlines()[0][:200] if out else "printer '%s' not found in CUPS" % cups
    except Exception as e:  # noqa: BLE001
        return "lpstat failed: %s" % e


def printer_disabled(cups=None):
    return "disabled" in printer_status(cups)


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


def print_pdf(pdf, title, cups=None, kind="zebra"):
    cups = cups or CUPS
    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as f:
        f.write(pdf)
        path = f.name
    try:
        if printer_disabled(cups):
            # A stopped queue (paper out, lid open) is re-enabled once; if the
            # printer still refuses, the job fails with CUPS's own words.
            run(["cupsenable", cups])
        if kind == "cups":
            # DYMO: the PDF is already the label's size; the CUPS driver prints it.
            if pdf[:5] != b"%PDF-":
                return False, "not a PDF label"
            cmd = ["lp", "-d", cups, "-t", (title or "label")[:60], "-o", "PageSize=" + DYMO_MEDIA, path]
            zpl = None
        elif pdf[:5] == b"%PDF-":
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
        if zpl is not None:
            zpl_path = path + ".zpl"
            with open(zpl_path, "wb") as f:
                f.write(zpl)
            cmd = ["lp", "-d", cups, "-t", (title or "label")[:60], "-o", "raw", zpl_path]
        r = run(cmd, timeout=30)
        if zpl is not None:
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
            pending = run(["lpstat", "-o", cups]).stdout
            if not job or job not in pending:
                return True, None
            if printer_disabled(cups):
                return False, printer_status(cups)
            time.sleep(1)
        return False, "still in the CUPS queue after %ds: %s" % (PRINT_TIMEOUT, printer_status(cups))
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def printers():
    """(printer id, CUPS queue, kind) for each printer this Pi serves."""
    out = [(PRINTER_ID, CUPS, "zebra")]
    if DYMO_PRINTER_ID and "not found" not in printer_status(DYMO_CUPS):
        out.append((DYMO_PRINTER_ID, DYMO_CUPS, "cups"))
    return out


def poll_once(pid, cups, kind):
    """Ask for one job for this printer and print it. True if there was one."""
    r = post("/api/shipping/print-agent/next", {"status": printer_status(cups), "version": VERSION}, pid)
    job = r.get("job")
    if not job:
        return False
    log("%s job %s: %s" % (pid, job["id"], job.get("title")))
    ok, err = print_pdf(base64.b64decode(r["pdf"]), job.get("title") or "", cups, kind)
    post("/api/shipping/print-agent/done", {"id": job["id"], "ok": ok, "error": err}, pid)
    log("%s job %s: %s" % (pid, job["id"], "printed" if ok else "FAILED " + str(err)))
    return True


def main():
    if not KEY:
        log("AGENT_KEY is not set (see /etc/pharmacenter-print-agent.env)")
        sys.exit(2)
    log("print agent %s polling %s every %ss for %s" % (
        VERSION, APP, POLL, ", ".join("%s -> CUPS '%s'" % (p, c) for p, c, _ in printers())))
    backoff = POLL
    while True:
        busy = False
        try:
            for pid, cups, kind in printers():
                busy = poll_once(pid, cups, kind) or busy
            backoff = POLL
            if not busy:
                time.sleep(POLL)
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
