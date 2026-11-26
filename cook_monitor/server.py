#!/usr/bin/env python3
"""Serve the local Cook Monitor and record TP930 readings."""
import argparse
import asyncio
import json
import logging
import math
import signal
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .tp930 import scan

WEB = Path(__file__).resolve().with_name("web")
STALE_SECONDS = 12
PROBE_NAMES = ("Breast 1", "Breast 2", "Thigh", "Oven")
SENTINELS = {-999: "Unplugged", -100: "Probe error", 666: "Over range"}
ASSETS = {
    "/": ("index.html", "text/html"),
    "/app.js": ("app.js", "text/javascript"),
    "/style.css": ("style.css", "text/css"),
}


def normalize(payload):
    """Translate CLI sentinels and temperatures into display readings."""
    if not isinstance(payload, dict) or payload.get("connected") is not True:
        return None
    if payload.get("unit") not in ("C", "F"):
        return None
    values = payload.get("temperatures")
    if not isinstance(values, list) or len(values) != len(PROBE_NAMES):
        return None

    temperatures = []
    statuses = []
    for value in values:
        if type(value) not in (float, int) or not -999 <= value <= 666:
            temperatures.append(None)
            statuses.append("Invalid reading")
        elif value in SENTINELS:
            temperatures.append(None)
            statuses.append(SENTINELS[value])
        else:
            fahrenheit = value if payload["unit"] == "F" else value * 1.8 + 32
            temperatures.append(round(fahrenheit, 1))
            statuses.append("Reading")

    battery = payload.get("battery")
    reading = {
        "temperatures": temperatures,
        "statuses": statuses,
        "battery": battery if type(battery) is int and 0 <= battery <= 100 else None,
    }
    if isinstance(payload.get("device"), dict):
        reading["device"] = payload["device"]
        reading["display_unit_code"] = payload.get("display_unit_code")
        reading["channel_flags"] = payload.get("channel_flags")
    return reading


class History:
    def __init__(self, path, address=None):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self.connect()) as db, db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE IF NOT EXISTS samples (time REAL PRIMARY KEY, reading TEXT)")
            if address:
                db.execute("CREATE TABLE IF NOT EXISTS device (id INTEGER PRIMARY KEY CHECK(id = 1), address TEXT)")
                db.execute("INSERT OR IGNORE INTO device VALUES (1, ?)", (address,))
                saved_address = db.execute("SELECT address FROM device WHERE id = 1").fetchone()[0]
                if saved_address.casefold() != address.casefold():
                    raise ValueError("This database belongs to a different Bluetooth device. Use --database for a new file.")

    def connect(self):
        return sqlite3.connect(self.path, timeout=1)

    def record(self, db, timestamp, reading):
        with db:
            row = db.execute("INSERT OR IGNORE INTO samples VALUES (?, ?)", (timestamp, json.dumps(reading)))
        return row.rowcount == 1

    def latest(self):
        with closing(self.connect()) as db:
            row = db.execute("SELECT time, reading FROM samples ORDER BY time DESC LIMIT 1").fetchone()
        return {"time": row[0], **json.loads(row[1])} if row else None

    def recent(self, start, end, after=None):
        with closing(self.connect()) as db:
            rows = db.execute(
                "SELECT time, reading FROM samples WHERE time >= ? AND time > ? AND time <= ? ORDER BY time",
                (start, after if after is not None else -1, end),
            ).fetchall()
        points = []
        previous = after
        for timestamp, reading in rows:
            if previous is not None and timestamp - previous > STALE_SECONDS:
                gap = previous + STALE_SECONDS
                if gap >= start:
                    points.append([gap, *([None] * len(PROBE_NAMES))])
            points.append([timestamp, *json.loads(reading)["temperatures"]])
            previous = timestamp
        return points


def demo_reading(elapsed):
    return {
        "temperatures": [
            round(48 + 119 * (1 - math.exp(-elapsed / 3150)) + 0.3 * math.sin(elapsed / 135), 1),
            round(50 + 117 * (1 - math.exp(-elapsed / 3600)), 1),
            round(45 + 140 * (1 - math.exp(-elapsed / 3900)), 1),
            round(325 + 12 * math.sin(elapsed / 150) - 38 * math.exp(-((elapsed - 2450) / 100) ** 2), 1),
        ],
        "statuses": ["Reading"] * len(PROBE_NAMES),
        "battery": 86,
    }


class Recorder:
    def __init__(self, history):
        self.history = history
        self.reading = history.latest()
        self.saved_at = None
        self.recording_error = False
        self.collector_error = False
        self.lock = threading.Lock()

    def record(self, db, timestamp, reading):
        try:
            inserted = self.history.record(db, timestamp, reading)
        except sqlite3.Error:
            with self.lock:
                if not self.recording_error:
                    logging.exception("Could not save a temperature sample")
                self.recording_error = True
            return False
        if not inserted:
            return False
        with self.lock:
            if self.recording_error:
                logging.info("Temperature logging resumed")
            self.recording_error = False
            self.collector_error = False
            self.reading = {"time": timestamp, **reading}
            self.saved_at = time.monotonic()
        return True

    def set_collector_error(self):
        with self.lock:
            self.collector_error = True

    def latest(self):
        with self.lock:
            status = "waiting"
            if self.recording_error:
                status = "recording_error"
            elif self.collector_error:
                status = "collector_error"
            elif self.reading is not None:
                recent_save = self.saved_at is not None and time.monotonic() - self.saved_at <= STALE_SECONDS
                recent_packet = -2 <= time.time() - self.reading["time"] <= STALE_SECONDS
                status = "live" if recent_save and recent_packet else "stale"
            return status, self.reading


def run_demo(recorder, stop):
    now = time.time()
    start = now - 4500
    with closing(recorder.history.connect()) as db:
        with db:
            db.executemany(
                "INSERT INTO samples VALUES (?, ?)",
                ((start + elapsed, json.dumps(demo_reading(elapsed))) for elapsed in range(0, 4500, 8)),
            )
        while not stop.is_set():
            timestamp = time.time()
            recorder.record(db, timestamp, demo_reading(timestamp - start))
            stop.wait(2)


class Collector:
    """Own one BLE subprocess at a time, including restarts and shutdown."""

    def __init__(self, recorder, command, stop):
        self.recorder = recorder
        self.command = command
        self.stop = stop
        self.lock = threading.Lock()
        self.child = None

    def run(self):
        delay = 2
        while not self.stop.is_set():
            saved = False
            try:
                with self.lock:
                    if self.stop.is_set():
                        break
                    self.child = subprocess.Popen(
                        self.command, stdout=subprocess.PIPE, text=True, encoding="utf-8", start_new_session=True,
                    )
                    child = self.child
                with closing(child.stdout), closing(self.recorder.history.connect()) as db:
                    for line in child.stdout:
                        if self.stop.is_set():
                            break
                        try:
                            payload = json.loads(line)
                        except ValueError:
                            logging.warning("Ignoring a non-JSON line from the Bluetooth collector")
                            continue
                        reading = normalize(payload)
                        if reading is None:
                            continue
                        timestamp = payload.get("timestamp")
                        if type(timestamp) not in (float, int) or not math.isfinite(timestamp):
                            timestamp = time.time()
                        saved = self.recorder.record(db, timestamp, reading) or saved
            except (OSError, sqlite3.Error):
                logging.exception("Bluetooth collector could not run")
            finally:
                self.stop_child()
            if self.stop.is_set():
                break
            self.recorder.set_collector_error()
            if saved:
                delay = 2
            logging.warning("Bluetooth collector exited; restarting in %ds", delay)
            self.stop.wait(delay)
            delay = min(delay * 2, 15)

    def stop_child(self):
        with self.lock:
            child = self.child
            if child is not None:
                if child.poll() is None:
                    child.send_signal(signal.SIGINT)
                    try:
                        child.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait()
                self.child = None


class Dashboard(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        if url.path in ASSETS:
            filename, content_type = ASSETS[url.path]
            self.send_body((WEB / filename).read_bytes(), content_type + "; charset=utf-8")
        elif url.path == "/api/latest":
            status, reading = self.server.recorder.latest()
            self.send_json({
                "status": status, "reading": reading, "demo": self.server.demo,
                "probes": self.server.labels, "targets": self.server.targets, "session": self.server.session,
            })
        elif url.path == "/api/history":
            query = parse_qs(url.query)
            now = time.time()
            try:
                seconds = int(query.get("seconds", ["7200"])[0])
                after = float(query["after"][0]) if "after" in query else None
                if not 1 <= seconds <= 28800 or (after is not None and not 0 <= after <= now):
                    raise ValueError
            except ValueError:
                self.send_error(400, "Invalid history window or cursor")
                return
            try:
                points = self.server.history.recent(now - seconds, now, after)
            except (sqlite3.Error, ValueError):
                self.send_error(503, "Temperature history is unavailable")
                return
            self.send_json({"points": points, "time": now})
        else:
            self.send_error(404)

    def send_json(self, value):
        self.send_body(json.dumps(value, separators=(",", ":")).encode(), "application/json")

    def send_body(self, body, content_type):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        logging.debug(fmt, *args)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--demo", action="store_true", help="Use simulated readings in a temporary database")
    mode.add_argument("--scan", action="store_true", help="List nearby ThermoPro Bluetooth candidates")
    mode.add_argument("--address", help="TP930 identifier from the scan (UUID on macOS)")
    parser.add_argument("--cli", help=argparse.SUPPRESS)
    parser.add_argument("--labels", nargs=4, default=PROBE_NAMES, metavar="LABEL",
                        help="Name each probe in hardware channel order")
    parser.add_argument("--database", type=Path, default=Path("data/cook.sqlite3"))
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--meat-target", type=float, default=165, help="Chart target in °F for the three meat probes")
    parser.add_argument(
        "--targets", nargs=4, metavar=("P1", "P2", "P3", "P4"),
        help="Per-probe Fahrenheit targets. Use 'off' to disable a target.",
    )
    args = parser.parse_args()
    if not args.demo:
        try:
            from bleak.exc import BleakError
        except ImportError:
            parser.exit(1, "Bluetooth support requires installing the [bluetooth] extra. See the README.\n")
    if args.scan:
        try:
            matches = asyncio.run(scan())
        except (BleakError, OSError) as error:
            parser.exit(1, f"Bluetooth scan failed: {error}\n")
        for name, address, strength in matches:
            print(f"{name}  {address}  ({strength} dBm)")
        if not matches:
            parser.exit(1, "No ThermoPro candidates found. Check Bluetooth, power, proximity, and the phone app.\n")
        return
    if any(not label.strip() or len(label) > 32 for label in args.labels):
        parser.error("Probe labels must have 1 to 32 characters.")
    try:
        args.targets = (
            [None if value.lower() == "off" else float(value) for value in args.targets]
            if args.targets else [args.meat_target] * 3 + [None]
        )
        if any(value is not None and not 14 <= value <= 572 for value in args.targets):
            raise ValueError
    except ValueError:
        parser.error("Targets must be between 14°F and 572°F, or 'off' with --targets.")

    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")

    def stop_on_term(_signum, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop_on_term)
    if args.demo:
        from tempfile import TemporaryDirectory

        with TemporaryDirectory(prefix="cook-monitor-") as directory:
            serve(args, Path(directory) / "demo.sqlite3")
    else:
        try:
            serve(args, args.database)
        except (OSError, ValueError, sqlite3.Error) as error:
            parser.exit(1, f"Cook Monitor could not start: {error}\n")


def serve(args, database):
    stop = threading.Event()
    collector = None
    with ThreadingHTTPServer((args.bind, args.port), Dashboard) as server:
        server.history = History(database, args.address)
        server.labels = args.labels
        server.recorder = Recorder(server.history)
        server.demo = args.demo
        server.targets = args.targets
        server.session = uuid.uuid4().hex
        if args.demo:
            worker = threading.Thread(target=run_demo, args=(server.recorder, stop))
        else:
            command = [
                sys.executable, "-u", str(Path(__file__).resolve().with_name("tp930.py")),
                "--address", args.address,
            ]
            collector = Collector(server.recorder, command, stop)
            worker = threading.Thread(target=collector.run)
        worker.start()
        host, port = server.server_address
        print(f"Cook Monitor serving at http://{host}:{port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            stop.set()
            if collector is not None:
                collector.stop_child()
            worker.join()


if __name__ == "__main__":
    main()
