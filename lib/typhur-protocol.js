'use strict';

// Typhur Sync Bluetooth protocol, see docs/SPEC-TYPHUR.md. Based on typhur-ble
// (MIT, see THIRD-PARTY-NOTICES.md). No Homey code here.

const crypto = require('crypto');
const zlib   = require('zlib');

const SERVICE_UUID = 'ffff';
const WRITE_UUID   = 'ff01';
const NOTIFY_UUID  = 'ff02';

const FRAME_CUSTOM_DATA = 0x4D;
const FLAG_ENCRYPTED    = 0x01;
const FLAG_CHECKSUM     = 0x02;
const FLAG_FRAGMENT     = 0x10;

const MAX_MESSAGE = 16384;  // decompressed JSON
const MAX_WAITING = 32768;  // bytes waiting for the rest of a message
const MAGIC       = Buffer.from([0xAA, 0xAA]);

const WT03_TYPE = 1;        // device type number in the advertisement
const PROBE_COLORS = { dark: 1, probe1: 1, bright: 2, probe2: 2 };

// CRC-16/XMODEM
function crc16(buf) {
  let crc = 0;
  for (const byte of buf) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xFFFF;
  }
  return crc;
}

function u16(n) {
  return Buffer.from([n & 0xFF, (n >> 8) & 0xFF]);
}

function hasZstd() {
  return typeof zlib.zstdDecompressSync === 'function';
}

// A valid zstd frame with one uncompressed block, so sending needs no compressor.
function zstdStore(raw) {
  if (raw.length > MAX_MESSAGE) throw new Error(`Message too large: ${raw.length}`);
  const size  = raw.length < 256 ? [0x20, raw.length] : [0x60, ...u16(raw.length - 256)];
  const block = (raw.length << 3) | 1;  // last block, type raw
  return Buffer.concat([
    Buffer.from([0x28, 0xB5, 0x2F, 0xFD, ...size]),
    Buffer.from([block & 0xFF, (block >> 8) & 0xFF, (block >> 16) & 0xFF]), raw,
  ]);
}

function packEnvelope(json) {
  const raw  = Buffer.from(JSON.stringify(json));
  const data = zstdStore(raw);
  const body = Buffer.concat([u16(data.length), u16(raw.length), data]);
  return Buffer.concat([MAGIC, body, u16(crc16(body)), u16(crc16(raw))]);
}

function unpackEnvelope(buf) {
  if (buf.length < 10 || !buf.subarray(0, 2).equals(MAGIC)) throw new Error('Not a Typhur message');
  const zlen   = buf.readUInt16LE(2);
  const rawlen = buf.readUInt16LE(4);
  if (buf.length !== zlen + 10) throw new Error(`Wrong length: ${buf.length}, expected ${zlen + 10}`);
  if (rawlen > MAX_MESSAGE) throw new Error(`Message too large: ${rawlen}`);
  if (crc16(buf.subarray(2, 6 + zlen)) !== buf.readUInt16LE(6 + zlen)) throw new Error('Wrong outer checksum');
  const raw = zlib.zstdDecompressSync(buf.subarray(6, 6 + zlen), { maxOutputLength: MAX_MESSAGE });
  if (raw.length !== rawlen) throw new Error(`Unpacked ${raw.length} bytes, expected ${rawlen}`);
  if (crc16(raw) !== buf.readUInt16LE(8 + zlen)) throw new Error('Wrong inner checksum');
  const message = JSON.parse(raw.toString('utf8'));
  if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Message is not an object');
  return message;
}

// Split a payload into frames of at most maxFrame bytes.
function buildFrames(payload, firstSequence, maxFrame) {
  const chunk = Math.min(maxFrame, 259) - 6;
  if (chunk < 1) throw new Error('Frame size too small');
  const frames = [];
  let rest = payload;
  let seq  = firstSequence;
  while (rest.length > chunk + 2) {
    frames.push(Buffer.concat([
      Buffer.from([FRAME_CUSTOM_DATA, FLAG_FRAGMENT, seq++ & 0xFF, chunk + 2]), u16(rest.length), rest.subarray(0, chunk),
    ]));
    rest = rest.subarray(chunk);
  }
  frames.push(Buffer.concat([Buffer.from([FRAME_CUSTOM_DATA, 0, seq & 0xFF, rest.length]), rest]));
  return frames;
}

// Turns notifications into complete payloads.
class FrameAssembler {

  constructor() {
    this.reset();
  }

  reset() {
    this._buffer    = Buffer.alloc(0);
    this._fragments = [];
    this._size      = 0;
    this._last      = null;
  }

  feed(data) {
    this._buffer = Buffer.concat([this._buffer, data]);
    if (this._buffer.length + this._size > MAX_WAITING) this._fail('Too much data waiting');
    const done = [];
    while (this._buffer.length >= 4) {
      const [type, control, , length] = this._buffer;
      const total = 4 + length + (control & FLAG_CHECKSUM ? 2 : 0);
      if (this._buffer.length < total) break;
      const frame = this._buffer.subarray(0, total);
      const body  = frame.subarray(4, 4 + length);
      this._buffer = this._buffer.subarray(total);
      // Homey can deliver a notification twice. The sequence number tells a repeat apart.
      if (this._last && frame.equals(this._last)) continue;
      this._last = frame;
      if (control & FLAG_ENCRYPTED) this._fail('Encrypted frame');
      if (control & FLAG_FRAGMENT) {
        if (body.length < 2) this._fail('Fragment too short');
        this._fragments.push(body.subarray(2));
        this._size += body.length - 2;
        continue;
      }
      const payload = Buffer.concat([...this._fragments, body]);
      this._fragments = [];
      this._size = 0;
      if (type === FRAME_CUSTOM_DATA) done.push(payload);
    }
    return done;
  }

  _fail(text) {
    this.reset();
    throw new Error(text);
  }

}

function buildCommand(type, data, { seqNo, deviceId }) {
  const now = Date.now();
  return {
    cmdId:            crypto.randomUUID().replace(/-/g, ''),
    cmdSeqNo:         seqNo,
    cmdType:          type,
    serverTime:       now,
    serverTimeSecond: Math.floor(now / 1000),
    deviceId,
    deviceType:       'WT03',
    cmdData:          data,
    protocol:         'BT',
  };
}

function parseJson(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch (e) { return null; }
}

function object(value) {
  const v = parseJson(value);
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

function list(value) {
  const v = parseJson(value);
  return Array.isArray(v) ? v : [];
}

function number(value) {
  return Number.isFinite(value) ? value : null;
}

function text(value) {
  return typeof value === 'string' && value ? value : null;
}

// Fahrenheit x 10 → °C with one decimal
function toCelsius(value) {
  const n = number(value);
  return n === null ? null : Math.round((n / 10 - 32) * 50 / 9) / 10;
}

function parseReceipt(message) {
  const data = object(message.cmdData);
  return {
    cmdId:     text(data.cmdId) || text(message.cmdId),
    success:   data.executeResult === 'success',
    errorCode: number(data.cmdError),
    userId:    text(message.userId) || text(data.userId),
  };
}

function parseStatus(message) {
  const data   = object(message.cmdData);
  const probes = {};
  for (const raw of list(data.probes)) {
    const probe = object(raw);
    const n     = Object.hasOwn(PROBE_COLORS, probe.probeColor) ? PROBE_COLORS[probe.probeColor] : null;
    if (!n) continue;
    const left = number(probe.curRemainedSec);
    probes[n] = {
      state:    text(probe.cookingState),
      battery:  number(probe.batteryValue),
      food:     toCelsius(probe.curTemperature),
      ambient:  toCelsius(probe.curAmbientTemperature),
      target:   toCelsius(object(list(probe.setParams)[0]).setTemperature),
      timeLeft: left === null ? null : Math.ceil(left / 60),
    };
  }
  return { battery: number(data.batteryValue), probes };
}

// True for a Sync Dual base, by name or by the type number it advertises.
function isWt03(name, manufacturerData) {
  if (/WT03/i.test(name || '')) return true;
  return /^(Typhur|TM-)/i.test(name || '') && !/WT\d\d/i.test(name)
    && Buffer.isBuffer(manufacturerData) && manufacturerData.length > 0
    && (manufacturerData[0] & 0x7F) === WT03_TYPE;
}

module.exports = {
  SERVICE_UUID, WRITE_UUID, NOTIFY_UUID,
  crc16, hasZstd, packEnvelope, unpackEnvelope, buildFrames, FrameAssembler,
  buildCommand, parseReceipt, parseStatus, isWt03,
};
