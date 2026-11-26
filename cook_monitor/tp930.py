"""Discover TP930 devices and stream validated Bluetooth notifications."""
import argparse
import asyncio
import json
import logging
import time
import re

SERVICE_UUID = "1086fff0-3343-4817-8bb2-b32206336ce8"
WRITE_UUID = "1086fff1-3343-4817-8bb2-b32206336ce8"
NOTIFY_UUID = "1086fff2-3343-4817-8bb2-b32206336ce8"
# Handshake bytes documented by thermopro-cli, used with permission under MIT.
HANDSHAKE = bytes.fromhex("01 09 8A 7A 13 B7 3E D6 8B 67 C2 A0")
SENTINELS = {b"\xff\xff": -999, b"\xdd\xdd": -100, b"\xee\xee": 666}
DISPLAY_UNITS = {0x0C: "C", 0x0F: "F"}
ALARM_MODES = {0x00: "Off", 0x0A: "Target", 0x82: "Range"}
REQUESTS = ((0x41,), (0x26,), *((0x24, channel) for channel in range(1, 5)))


def unpack_frame(packet):
    """Ignore bytes after the protocol checksum, including CoreBluetooth padding."""
    if len(packet) < 3:
        return None
    end = 2 + packet[1]
    if end >= len(packet) or sum(packet[:end]) & 0xFF != packet[end]:
        return None
    return packet[0], bytes(packet[2:end])


def decode_probe(raw):
    if raw in SENTINELS:
        return SENTINELS[raw]
    high, low = raw
    if (high & 0x0F) > 9 or (low >> 4) > 9 or (low & 0x0F) > 9:
        return None
    magnitude = ((high >> 4) & 7) * 1000 + (high & 15) * 100 + (low >> 4) * 10 + (low & 15)
    return (-magnitude if high & 128 else magnitude) / 10


def read_temperatures(payload):
    # The live TP930 reports a 15-byte payload with four probe slots and two spares.
    if len(payload) != 15 or payload[0] > 100:
        return None
    return {
        "connected": True,
        "battery": payload[0],
        # The TP930 transmitted Celsius BCD values with its display in Fahrenheit.
        "unit": "C",
        "temperatures": [decode_probe(payload[i:i + 2]) for i in range(3, 11, 2)],
        "display_unit_code": payload[1],
        "channel_flags": payload[2],
    }


def record_metadata(metadata, command, payload):
    if command == 0x01 and len(payload) >= 2:
        metadata["model_code"] = f"0x{payload[1]:02X}"
    elif command == 0x41 and len(payload) == 3:
        packed, patch, build = payload
        metadata["firmware"] = f"{packed >> 4}.{packed & 0x0F}.{patch:02X}.{build:02X}"
    elif command == 0x26 and len(payload) >= 3:
        metadata["display_unit"] = DISPLAY_UNITS.get(payload[0])
        metadata["beeper_enabled"] = {0x0C: True, 0x0F: False}.get(payload[1])
    elif command == 0x24 and len(payload) == 6 and 1 <= payload[0] <= 4:
        metadata["alarm_modes"][payload[0] - 1] = ALARM_MODES.get(payload[1], "Unknown")


async def scan():
    from bleak import BleakScanner

    devices = await BleakScanner.discover(timeout=6, return_adv=True)
    matches = []
    for device, advertisement in devices.values():
        name = advertisement.local_name or device.name or ""
        if (SERVICE_UUID in advertisement.service_uuids
                or "thermopro" in name.casefold() or re.match(r"^TP\d", name, re.I)):
            matches.append((name or "ThermoPro service", device.address, advertisement.rssi))
    return sorted(matches, key=lambda match: match[2], reverse=True)


async def stream_connection(address):
    from bleak import BleakClient

    updates = asyncio.Queue()
    metadata = {"alarm_modes": [None] * 4}
    samples = 0

    def notify(_sender, packet):
        frame = unpack_frame(packet)
        if frame is None:
            logging.debug("Ignored invalid Bluetooth frame")
            return
        command, payload = frame
        if command == 0x30:
            reading = read_temperatures(payload)
            if reading is not None:
                updates.put_nowait((time.time(), reading))
        else:
            record_metadata(metadata, command, payload)

    async with BleakClient(address) as client:
        await client.start_notify(NOTIFY_UUID, notify)
        await asyncio.sleep(0.5)
        await client.write_gatt_char(WRITE_UUID, HANDSHAKE, response=True)
        # First verify the handshake produced a temperature frame.
        sample = await asyncio.wait_for(updates.get(), 10)
        while True:
            timestamp, reading = sample
            reading["device"] = metadata
            reading["timestamp"] = timestamp
            print(json.dumps(reading, separators=(",", ":")), flush=True)
            samples += 1
            if samples <= len(REQUESTS):
                command, *value = REQUESTS[samples - 1]
                packet = bytes((command, len(value), *value))
                try:
                    await asyncio.wait_for(client.write_gatt_char(
                        WRITE_UUID, packet + bytes((sum(packet) & 0xFF,)), response=True,
                    ), 3)
                except Exception as error:
                    logging.warning("Device readback 0x%02X unavailable: %s", command, error)
            sample = await asyncio.wait_for(updates.get(), 10)


async def monitor(address):
    from bleak.exc import BleakError

    delay = 2
    while True:
        connected_at = time.monotonic()
        try:
            await stream_connection(address)
        except (BleakError, OSError, asyncio.TimeoutError) as error:
            if time.monotonic() - connected_at >= 30:
                delay = 2
            logging.warning("Bluetooth stream interrupted (%s); retrying in %ds",
                            str(error) or "no temperature frames", delay)
            await asyncio.sleep(delay)
            delay = min(delay * 2, 15)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--address", required=True)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
    try:
        asyncio.run(monitor(args.address))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
