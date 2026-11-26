import json
import signal
import subprocess
import sys
import time
import unittest
from urllib.request import urlopen


class InstalledDashboardTest(unittest.TestCase):
    def test_demo_serves_assets_config_and_history(self):
        command = [
            sys.executable, "-m", "cook_monitor", "--demo", "--port", "0",
            "--labels", "Left", "Right", "Center", "Ambient",
            "--targets", "155", "off", "175", "off",
        ]
        with subprocess.Popen(command, stdout=subprocess.PIPE, text=True) as demo:
            try:
                startup = demo.stdout.readline()
                self.assertTrue(startup.startswith("Cook Monitor serving at "), startup)
                base = startup.strip().split()[-1]

                def fetch(path):
                    with urlopen(base + path, timeout=3) as response:
                        return response.read()

                self.assertIn(b"LET HIM COOK", fetch("/"))
                self.assertIn(b".probe", fetch("/style.css"))
                self.assertIn(b"/api/latest", fetch("/app.js"))
                for _ in range(30):
                    latest = json.loads(fetch("/api/latest"))
                    if latest["status"] == "live":
                        break
                    time.sleep(0.1)
                self.assertEqual(latest["status"], "live")
                self.assertTrue(latest["demo"])
                self.assertEqual(latest["probes"], ["Left", "Right", "Center", "Ambient"])
                self.assertEqual(latest["targets"], [155, None, 175, None])
                points = json.loads(fetch("/api/history?seconds=3600"))["points"]
                self.assertGreater(len(points), 400)
                self.assertEqual(len(points[-1]), 5)
            finally:
                if demo.poll() is None:
                    demo.send_signal(signal.SIGTERM)
                    demo.wait(timeout=5)
