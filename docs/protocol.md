# TP930 protocol notes

These observations come from a four-probe TP930 on macOS. It advertises as
`Thermopro` and reported model code `0x04` and firmware `2.8.11.04`.

- The collector subscribes to the temperature notification characteristic,
  then sends the documented handshake. Notifications have a command, payload
  length, payload, and an additive checksum. The parser ignores padding after
  the checksum.
- Temperature command `0x30` carries the battery, display unit code, flags,
  four probe values, and two spare slots. The tested TP930 transmitted Celsius
  BCD values even when the LCD was set to Fahrenheit.
- The app queries firmware (`0x41`), status (`0x26`), and four alarm profiles
  (`0x24`) when the Bluetooth connection opens. Device settings are a snapshot
  at connection time. Dashboard targets are local visual indicators.
- In a controlled test, a target of 18.0°C was applied while Probe 3 read
  20.7°C. The profile read back as `03 0A 01 80 00 00`. The temperature
  flags changed from `0x00` to `0x04`, then cleared after restoration of
  `03 00 FF FF FF FF`. That establishes bit 2 for a Probe 3 target alarm.
- A physical power cycle produced a 66-second sample gap including the
  powered-off time. The dashboard and collector stayed up and resumed all
  four channels. A separate abrupt collector termination recovered in about
  eight seconds after the dashboard reported the restart state.

For another ThermoPro model, start with its service UUIDs and notification
format. Capture fixtures with real readings and compare the decoded values
against the device display. Current decoding expects the 15-byte TP930
temperature payload. See [third-party notices](../THIRD_PARTY_NOTICES.md)
for protocol provenance.
