# ThermoPro TP930 Cook Monitor

A local Bluetooth dashboard and SQLite logger for the **ThermoPro TP930**.
Follow four probes and the battery from a browser, explore temperature history
in 3D or 2D, and configure visual targets per channel. The browser assets, API, and
database run on your host.

![Cook Monitor dashboard showing four simulated probes and temperature history](docs/dashboard.png)

## Try the demo

Clone the repository and install with Python 3.11 or newer:

```sh
git clone https://github.com/tylerstraub/thermopro-tp930-cook-monitor.git
cd thermopro-tp930-cook-monitor
python3 -m venv .venv
source .venv/bin/activate
python -m pip install .
cook-monitor --demo
```

Open <http://127.0.0.1:8000>. The demo runs without Bluetooth and stores its
simulated samples in a temporary database. Stop the server with Ctrl+C.

## Explore thermal telemetry

Choose a 15-minute, 1-hour, 2-hour, or 8-hour window. Drag to orbit the 3D
chart or switch to 2D for a flat comparison. Use the zoom buttons to narrow
the time range. Select a sample on the chart or scrub the timeline to hold
the view and inspect the nearest recorded temperatures. Use the arrow keys
on the timeline to step between samples. Toggle **Follow latest** to hold the
current view or return to incoming readings. Select a probe in the readout
to show or hide its trace.

The turkey in the header stays still when the system preference is set to
reduce motion.

## Connect a thermometer

Activate the same environment and install Bluetooth support:

```sh
python -m pip install '.[bluetooth]'
cook-monitor --scan
```

Power on the thermometer near the host and fully close the ThermoPro phone
app before scanning. Allow Bluetooth access if macOS prompts. On Linux,
enable BlueZ and make sure the account running Cook Monitor can access
the Bluetooth adapter. Discovery prints a UUID on macOS and the Bluetooth
address on Linux. Substitute the identifier from your scan:

```sh
cook-monitor --address YOUR_DEVICE_ID
```

Open <http://127.0.0.1:8000> and compare each channel against the thermometer
display. **Hardware verification covers the TP930 on macOS.** Linux with BlueZ
is a deployment option that needs a hardware smoke test. ThermoPro models can
use different Bluetooth protocols. A scan match identifies a candidate and
does not establish compatibility.

## Customize and deploy

```sh
cook-monitor --address YOUR_DEVICE_ID \
  --labels "Breast left" "Breast right" "Thigh" "Oven air" \
  --targets 165 165 175 off \
  --database data/holiday-cook.sqlite3
```

Labels and Fahrenheit targets follow hardware channels 1–4. Use `off` to
disable any visual target. Run `cook-monitor --help` for all options.

The default database is `data/cook.sqlite3`. Use a separate file for another
cook or thermometer. Restarting with the same file keeps its history. The
browser chart shows up to eight hours and the database retains all samples.
The app retries Bluetooth and restarts a stalled collector process if it
exits. The dashboard keeps the last saved values visible during interruptions
and marks their state. It provides visual target indicators.

The default listener is loopback. See [deployment and storage](docs/deployment.md)
for LAN access, service supervision, and moving a database.

## Develop

```sh
python -m pip install -e '.[bluetooth]'
python -m unittest discover -s tests -v
python -m cook_monitor --demo
```

- [cook_monitor/server.py](cook_monitor/server.py) owns collection supervision,
  SQLite, and the HTTP API.
- [cook_monitor/tp930.py](cook_monitor/tp930.py) handles discovery and the TP930
  Bluetooth protocol. See [protocol notes and hardware evidence](docs/protocol.md)
  before adapting it for another model.
- [cook_monitor/web/](cook_monitor/web/) contains the browser UI. Edit these
  files and refresh the page. The UI uses plain HTML, CSS, and JavaScript.

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
