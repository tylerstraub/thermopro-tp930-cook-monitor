import asyncio
from contextlib import closing
import json
import time
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from cook_monitor.server import History, Recorder, normalize
from cook_monitor.tp930 import decode_probe, monitor, read_temperatures, record_metadata, unpack_frame

# Captured from the live device with the display in Fahrenheit.
TEMPERATURE = bytes.fromhex("30 0F 64 0F 00 02 15 02 15 02 17 02 23 FF FF FF FF 1A 01 40")
MODEL = bytes.fromhex("01 02 0A 04 11 B7 3E D6")
FIRMWARE = bytes.fromhex("41 03 28 11 04 81 91 7D")
STATUS = bytes.fromhex("26 05 0F 0C 64 03 0F BC 00")
PROFILE = bytes.fromhex("24 06 01 00 25 00 05 00 55 00")


class ProtocolTest(unittest.TestCase):
    def test_rejects_malformed_frames_and_ignores_padding(self):
        self.assertEqual(unpack_frame(TEMPERATURE), (0x30, TEMPERATURE[2:17]))
        self.assertIsNone(unpack_frame(TEMPERATURE[:17]))
        self.assertIsNone(unpack_frame(TEMPERATURE[:17] + b"\x00" + TEMPERATURE[18:]))
        self.assertIsNone(unpack_frame(b"\x30"))

    def test_actual_celsius_payload_with_fahrenheit_display(self):
        _, payload = unpack_frame(TEMPERATURE)
        frame = read_temperatures(payload)
        self.assertEqual(frame["unit"], "C")
        self.assertEqual(frame["display_unit_code"], 0x0F)
        self.assertEqual(normalize(frame)["temperatures"], [70.7, 70.7, 71.1, 72.1])
        self.assertIsNone(read_temperatures(payload[:10]))
        self.assertEqual(decode_probe(bytes.fromhex("81 23")), -12.3)

        frame = read_temperatures(payload[:3] + b"\xff\xff\xdd\xdd\xee\xee\x0a\x11" + payload[11:])
        self.assertEqual(normalize(frame)["statuses"], ["Unplugged", "Probe error", "Over range", "Invalid reading"])

    def test_control_packets_only_populate_metadata(self):
        metadata = {"alarm_modes": [None] * 4}
        for packet in (MODEL, FIRMWARE, STATUS, PROFILE):
            record_metadata(metadata, *unpack_frame(packet))
        self.assertEqual(metadata, {
            "alarm_modes": ["Off", None, None, None], "model_code": "0x04",
            "firmware": "2.8.11.04", "display_unit": "F", "beeper_enabled": True,
        })


class HistoryTest(unittest.TestCase):
    def test_history_binds_once_to_a_device(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "cook.sqlite3"
            History(path)
            History(path, "source")
            History(path, "SOURCE")
            with self.assertRaisesRegex(ValueError, "different Bluetooth device"):
                History(path, "different")

    def test_resume_older_database_and_emit_gaps_in_incremental_history(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "cook.sqlite3"
            history = History(path)
            reading = {"temperatures": [70, 71, None, 73]}
            with closing(history.connect()) as db, db:
                db.execute("INSERT INTO samples VALUES (?, ?)", (100, json.dumps(reading)))
                history.record(db, 102, reading)
                history.record(db, 122, reading)
                history.record(db, 122, {"temperatures": [100] * 4})

            history = History(path)
            self.assertEqual(history.latest(), {"time": 122, **reading})
            self.assertEqual(history.recent(99, 122, after=102), [
                [114, None, None, None, None], [122, 70, 71, None, 73],
            ])
            self.assertEqual(history.recent(118, 125, after=102), [[122, 70, 71, None, 73]])
            self.assertEqual(history.recent(99, 121)[-1], [102, 70, 71, None, 73])


class RecorderTest(unittest.TestCase):
    def test_storage_lock_preserves_last_sample_and_recovery_requires_new_write(self):
        with TemporaryDirectory() as directory:
            history = History(Path(directory) / "cook.sqlite3")
            recorder = Recorder(history)
            first = {"temperatures": [70, 71, 72, 73]}
            second = {"temperatures": [71, 72, 73, 74]}
            now = time.time()
            with closing(history.connect()) as db, closing(history.connect()) as blocker:
                self.assertTrue(recorder.record(db, now, first))
                self.assertEqual(recorder.latest(), ("live", {"time": now, **first}))
                blocker.execute("BEGIN IMMEDIATE")
                try:
                    with self.assertLogs(level="ERROR"):
                        self.assertFalse(recorder.record(db, now + 0.1, second))
                    self.assertEqual(recorder.latest(), ("recording_error", {"time": now, **first}))
                finally:
                    blocker.rollback()
                self.assertTrue(recorder.record(db, time.time(), second))
                self.assertEqual(recorder.latest()[0], "live")
                self.assertEqual(history.latest()["temperatures"], second["temperatures"])

    def test_old_and_future_timestamps_never_look_live(self):
        with TemporaryDirectory() as directory:
            history = History(Path(directory) / "cook.sqlite3")
            recorder = Recorder(history)
            now = time.time()
            first = {"temperatures": [70, 71, 72, 73]}
            with closing(history.connect()) as db:
                self.assertTrue(recorder.record(db, now, first))
                with patch("cook_monitor.server.time.time", return_value=now - 120):
                    self.assertEqual(recorder.latest()[0], "stale")
                    self.assertTrue(recorder.record(db, now - 120, first))
                    self.assertEqual(recorder.latest()[0], "live")
                recorder.set_collector_error()
                self.assertEqual(recorder.latest()[0], "collector_error")
                self.assertFalse(recorder.record(db, now, first))
                self.assertEqual(recorder.latest()[0], "collector_error")
            self.assertEqual(Recorder(history).latest()[0], "stale")


class ReconnectTest(unittest.IsolatedAsyncioTestCase):
    async def test_stream_timeout_reconnects(self):
        attempts = 0

        async def stream(_address):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise asyncio.TimeoutError
            raise asyncio.CancelledError

        with patch("cook_monitor.tp930.stream_connection", side_effect=stream), patch("cook_monitor.tp930.asyncio.sleep") as sleep:
            with self.assertLogs(level="WARNING"), self.assertRaises(asyncio.CancelledError):
                await monitor("test")
            sleep.assert_awaited_once_with(2)
        self.assertEqual(attempts, 2)


if __name__ == "__main__":
    unittest.main()
