# Deployment and storage

## Local network

Cook Monitor listens on loopback by default. To share it on a trusted home LAN,
bind to the host's LAN IP and open that IP on port 8000 from another device:

```sh
cook-monitor --address YOUR_DEVICE_ID --bind YOUR_LAN_IP --port 8000
```

The built-in HTTP server has no authentication or TLS. For access beyond a
trusted LAN, keep it on loopback and put a VPN or an authenticated TLS reverse
proxy in front of it. Device state and readings are available to clients that
can reach the listener.

## Long-running host

Run the monitor as a regular user with Bluetooth access. Keep a manual run in a
persistent terminal session, or run it under the host's service manager. Use an
absolute executable path and database path for service launches. For example,
on a Linux host with systemd, adapt this user unit to the actual installation:

```ini
[Unit]
Description=Cook Monitor

[Service]
ExecStart=%h/cook-monitor/.venv/bin/cook-monitor --address YOUR_DEVICE_ID --database %h/cook-monitor/data/cook.sqlite3
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Verify the service account can run a scan and connect before relying on the
unit. The systemd example has not been tested with a TP930 on Linux. Logging
pauses while the host is asleep. A foreground run needs to be started again
after a reboot.

## Upgrade an existing installation

Install the new version in a separate virtual environment first and verify it
with `cook-monitor --demo --port 0`. Keep the previous environment available
for rollback. Save the current launch arguments, service configuration, and
absolute database path.

After the cook, make a SQLite backup and stop the old monitor. Point the
launcher or service at the new executable and reuse the existing arguments
and database path. Verify the dashboard shows a fresh reading and that
pre-upgrade history is still visible. Run one collector per thermometer.

To roll back, stop the new monitor and point the launcher back at the previous
executable with the same configuration and database path.

## Move or back up a cook

Stop the monitor before copying its SQLite database and any companion
`-wal` or `-shm` files. SQLite's backup command can also make a consistent
copy while running:

```sh
sqlite3 data/cook.sqlite3 '.backup cook-backup.sqlite3'
```

A database records its source ThermoPro identifier. macOS identifiers are
specific to the host, so use a new database for live collection on a different
host. Keep backups private if they contain temperature history or device IDs.

## Read-only HTTP API

| Endpoint | Result |
| --- | --- |
| `GET /api/latest` | Current status, last saved reading, probe labels, targets, and device details when available |
| `GET /api/history?seconds=3600` | Time-ordered points and server time for the requested window, up to eight hours |
| `GET /api/history?seconds=3600&after=UNIX_SECONDS` | Points after a previous sample for incremental chart refresh |

Temperatures in the HTTP API are in Fahrenheit. Timestamps are Unix seconds.
A history point contains a timestamp followed by four probe values. Missing
values are `null`. A point with four null values can mark a telemetry gap.
For a CLI reference, run `cook-monitor --help`.
