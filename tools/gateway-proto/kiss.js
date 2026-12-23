/* === CoreScope — tools/gateway-proto/kiss.js === */
'use strict';

// KISS framing for the MeshCore KISS modem firmware (examples/kiss_modem,
// firmware/docs/kiss_modem_protocol.md). Pure: no serial port, no globals.
// The modem is a plain radio: a Data frame carries one raw MeshCore packet,
// SetHardware frames carry the MeshCore extensions.

const FEND = 0xC0;
const FESC = 0xDB;
const TFEND = 0xDC;
const TFESC = 0xDD;

// Maximum unescaped frame size, type byte included (protocol doc).
const MAX_FRAME = 512;

const CMD_DATA = 0x00;
const CMD_SET_HARDWARE = 0x06;

// SetHardware request sub-commands. A response is `request | 0x80`.
const HW = {
  GET_IDENTITY: 0x01,
  KEY_EXCHANGE: 0x07,
  ENCRYPT_DATA: 0x05,
  DECRYPT_DATA: 0x06,
  SET_RADIO: 0x09,
  GET_RADIO: 0x0B,
  GET_TX_POWER: 0x0C,
  GET_VERSION: 0x11,
  GET_DEVICE_NAME: 0x16,
  PING: 0x17,
};

// Generic and unsolicited SetHardware responses.
const HW_RESP = {
  OK: 0xF0,
  ERROR: 0xF1,
  TX_DONE: 0xF8,
  RX_META: 0xF9,
};

function escapeInto(out, byte) {
  if (byte === FEND) out.push(FESC, TFEND);
  else if (byte === FESC) out.push(FESC, TFESC);
  else out.push(byte);
}

// One KISS frame: FEND, type byte, escaped data, FEND.
function encodeFrame(type, data) {
  const body = data || [];
  if (body.length + 1 > MAX_FRAME) throw new Error('KISS frame too long: ' + (body.length + 1));
  const out = [FEND];
  escapeInto(out, type & 0xFF);
  for (let i = 0; i < body.length; i++) escapeInto(out, body[i]);
  out.push(FEND);
  return Buffer.from(out);
}

function encodeHardware(sub, data) {
  const body = data || [];
  return encodeFrame(CMD_SET_HARDWARE, Buffer.concat([Buffer.from([sub & 0xFF]), Buffer.from(body)]));
}

// Streaming decoder. push(chunk) returns the frames completed by that chunk,
// each { type, data }. Bytes outside a frame, empty frames and frames over
// MAX_FRAME are dropped.
class Decoder {
  constructor() {
    this._buf = [];
    this._inFrame = false;
    this._escaped = false;
    this._overflow = false;
  }

  push(chunk) {
    const frames = [];
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i];
      if (b === FEND) {
        if (this._inFrame && this._buf.length > 0 && !this._overflow && !this._escaped) {
          frames.push({ type: this._buf[0], data: Buffer.from(this._buf.slice(1)) });
        }
        this._buf = [];
        this._inFrame = true;
        this._escaped = false;
        this._overflow = false;
        continue;
      }
      if (!this._inFrame) continue;
      let value = b;
      if (this._escaped) {
        this._escaped = false;
        if (b === TFEND) value = FEND;
        else if (b === TFESC) value = FESC;
        else { this._overflow = true; continue; }   // invalid escape: drop the frame
      } else if (b === FESC) {
        this._escaped = true;
        continue;
      }
      if (this._buf.length >= MAX_FRAME) { this._overflow = true; continue; }
      this._buf.push(value);
    }
    return frames;
  }
}

// Radio parameters as SetRadio sends and the Radio response returns them:
// frequency (Hz, u32 LE), bandwidth (Hz, u32 LE), SF (u8), CR (u8).
function encodeRadio(radio) {
  const b = Buffer.alloc(10);
  b.writeUInt32LE(radio.freqHz >>> 0, 0);
  b.writeUInt32LE(radio.bwHz >>> 0, 4);
  b.writeUInt8(radio.sf, 8);
  b.writeUInt8(radio.cr, 9);
  return b;
}

function decodeRadio(data) {
  if (!data || data.length < 10) return null;
  return {
    freqHz: data.readUInt32LE(0),
    bwHz: data.readUInt32LE(4),
    sf: data.readUInt8(8),
    cr: data.readUInt8(9),
  };
}

// RxMeta follows each received Data frame: SNR (int8, dB x4), RSSI (int8, dBm).
function decodeRxMeta(data) {
  if (!data || data.length < 2) return null;
  return { snr: data.readInt8(0) / 4, rssi: data.readInt8(1) };
}

module.exports = {
  FEND, FESC, TFEND, TFESC, MAX_FRAME,
  CMD_DATA, CMD_SET_HARDWARE, HW, HW_RESP,
  encodeFrame, encodeHardware, Decoder,
  encodeRadio, decodeRadio, decodeRxMeta,
};
