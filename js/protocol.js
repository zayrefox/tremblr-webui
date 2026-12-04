/*
 * F-Machine BLE protocol (Tremblr BT-R "FM-T", Gigolo BT-R "FM-G", Alpha "FM-A").
 * Reference: https://buttplug.io/stpihkal/protocols/f-machine/f-machine-ble/
 *
 * The device is controlled by emulating its physical buttons: every command is a
 * "button held" or "button released" event. There is no absolute speed command and
 * no level feedback, so higher layers must estimate levels from hold durations.
 */
(function (TB) {
  'use strict';

  const SERVICE_UUID = 0xfff0;      // primary service
  const WRITE_CHAR_UUID = 0xfff1;   // read/write: commands
  const NOTIFY_CHAR_UUID = 0xfff4;  // notify/read: button state reports
  const PACKET_LENGTH = 18;
  const PASSWORD = [0x31, 0x32, 0x33, 0x34]; // "1234" placeholder, not enforced by firmware

  const Cmd = Object.freeze({
    POWER_HOLD: 0x01,
    POWER_RELEASE: 0x02,
    SPEED_RELEASE: 0x03,
    SPEED_UP: 0x05,
    SPEED_DOWN: 0x06,
    AUX_UP: 0x07,       // secondary function (Tremblr: suction)
    AUX_DOWN: 0x08,
    AUX_RELEASE: 0x09,
  });

  const CMD_NAMES = Object.freeze({
    0x01: 'Power hold', 0x02: 'Power release', 0x03: 'Speed release',
    0x05: 'Speed up hold', 0x06: 'Speed down hold',
    0x07: 'Aux up hold', 0x08: 'Aux down hold', 0x09: 'Aux release',
  });

  // Bitmask in byte 3 of notifications. When several buttons are held,
  // the device reports only the highest set bit.
  const Mask = Object.freeze({
    POWER: 0x01, SPEED_UP: 0x02, SPEED_DOWN: 0x04, AUX_UP: 0x08, AUX_DOWN: 0x10,
  });

  function popcount8(b) {
    let c = 0;
    for (let i = 0; i < 8; i++) if ((b & (1 << i)) !== 0) c++;
    return c;
  }

  /** The F-Machine "CRC-8": a linear transform of the bit count of bytes 0..16. */
  function crc8(bytes) {
    let bits = 0;
    for (let i = 0; i < 17; i++) bits += popcount8(bytes[i] || 0);
    const r = bits % 3;
    let crc;
    if (r === 0) crc = 222 - bits;
    else if (r === 1) crc = Math.floor(bits / 2) + 111;
    else crc = Math.floor(bits / 3) + 177;
    return crc & 0xff;
  }

  const VALID_CMDS = new Set(Object.values(Cmd));

  function buildCommand(cmd) {
    if (!VALID_CMDS.has(cmd)) throw new RangeError('Unknown F-Machine command 0x' + Number(cmd).toString(16));
    const p = new Uint8Array(PACKET_LENGTH);
    p[0] = cmd;
    p[1] = 0x64;
    p.set(PASSWORD, 6);
    p[17] = crc8(p);
    return p;
  }

  function buildNotification(cmd, mask) {
    const p = new Uint8Array(PACKET_LENGTH);
    p[0] = cmd & 0xff;
    p[1] = 0x64;
    p[3] = mask & 0xff;
    p[17] = crc8(p);
    return p;
  }

  function toBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof DataView) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    return Uint8Array.from(input || []);
  }

  function parseNotification(input) {
    const bytes = toBytes(input);
    if (bytes.length < 4) return null;
    return {
      cmd: bytes[0],
      mask: bytes[3] & 0x1f,
      crcOk: bytes.length >= PACKET_LENGTH ? crc8(bytes) === bytes[17] : false,
      raw: Array.from(bytes),
    };
  }

  function toHex(bytes) {
    return Array.from(toBytes(bytes), b => b.toString(16).padStart(2, '0')).join(' ');
  }

  /** Highest set bit of a mask (0 if none). */
  function highestBit(mask) {
    let h = 0;
    for (let b = 1; b <= 0x10; b <<= 1) if (mask & b) h = b;
    return h;
  }

  const PROFILES = [
    { prefix: 'FM-T', model: 'Tremblr BT-R', aux: 'Suction' },
    { prefix: 'FM-G', model: 'Gigolo BT-R', aux: null },
    { prefix: 'FM-A', model: 'Alpha', aux: 'Thrust depth' },
  ];

  function profileForName(name) {
    const n = String(name || '').toUpperCase();
    return PROFILES.find(p => n.startsWith(p.prefix)) || { prefix: 'FM-', model: 'F-Machine', aux: 'Secondary' };
  }

  TB.protocol = Object.freeze({
    SERVICE_UUID, WRITE_CHAR_UUID, NOTIFY_CHAR_UUID, PACKET_LENGTH,
    Cmd, CMD_NAMES, Mask, PROFILES,
    crc8, buildCommand, buildNotification, parseNotification, toHex, highestBit, profileForName,
  });
})(window.TB = window.TB || {});
