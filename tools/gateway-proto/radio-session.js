/* === CoreScope — tools/gateway-proto/radio-session.js === */
'use strict';

// The radio side shared by the step-3 and step-4 tools: open the KISS modem,
// put it on the mesh's radio settings, log every packet heard, hand the
// target's answers to whoever waits for them, and send packets one at a
// time, each confirmed by the modem's TxDone. TX power stays at the build
// default: SetRadio does not change it.

const kiss = require('./kiss');
const packet = require('./packet');
const { openModem, hardwareRequest, waitForModem } = require('./serial');
const { describe, radioText, wantedRadio, sameRadio } = require('./listen');

// opts: {
//   port, radio: { freq, bw, sf, cr },
//   read(pkt)   → Promise of the target's answer to us, or null,
//   targetHex   the target's public key, to spot it relaying,
//   log(text)
// }
async function openRadioSession(opts) {
  const log = opts.log;
  const modem = openModem(opts.port);
  try {
    await waitForModem(modem);
    const version = await hardwareRequest(modem, kiss.HW.GET_VERSION);
    log('modem answers: KISS firmware version ' + version[0]);
    let radio = kiss.decodeRadio(await hardwareRequest(modem, kiss.HW.GET_RADIO));
    const want = wantedRadio(opts.radio);
    if (!sameRadio(radio, want)) {
      await hardwareRequest(modem, kiss.HW.SET_RADIO, kiss.encodeRadio(want), { expect: kiss.HW_RESP.OK });
      radio = kiss.decodeRadio(await hardwareRequest(modem, kiss.HW.GET_RADIO));
    }
    log('radio: ' + radioText(radio) + '; tx power: the build default');
  } catch (e) {
    modem.close();
    throw e;
  }

  // Everything heard is logged; the target's answers go to the waiters.
  const waiters = [];
  const stats = { relayedByTargetHash: 0 };
  const heard = async function (raw, meta) {
    const pkt = packet.parsePacket(raw);
    const reply = pkt ? await opts.read(pkt) : null;
    log((reply ? '>> ' : '   ') + (pkt ? describe(pkt, meta, null, false) : 'unparseable ' + raw.length + ' bytes'));
    const tx = pkt && packet.lastTransmitter(pkt);
    if (tx && tx.kind === 'hop' && opts.targetHex.startsWith(tx.hash)) stats.relayedByTargetHash++;
    if (reply) waiters.slice().forEach(function (w) { w(reply); });
  };
  let pending = null;   // a Data frame waiting for its RxMeta
  const flush = function (meta) {
    if (!pending) return;
    const raw = pending;
    pending = null;
    heard(raw, meta).catch(function (e) { log('could not read a packet: ' + e.message); });
  };
  modem.onFrame(function (frame) {
    if (frame.type === kiss.CMD_DATA) {
      flush(null);
      pending = frame.data;
    } else if (frame.type === kiss.CMD_SET_HARDWARE && frame.data[0] === kiss.HW_RESP.RX_META) {
      flush(kiss.decodeRxMeta(frame.data.subarray(1)));
    }
  });

  // Resolves with the first truthy pick(reply), or null after `seconds`.
  // Start waiting before sending, so an early answer is not missed.
  const waitFor = function (pick, seconds) {
    return new Promise(function (resolve) {
      let timer = null;
      const w = function (reply) {
        const v = pick(reply);
        if (!v) return;
        clearTimeout(timer);
        waiters.splice(waiters.indexOf(w), 1);
        resolve(v);
      };
      timer = setTimeout(function () { waiters.splice(waiters.indexOf(w), 1); resolve(null); }, seconds * 1000);
      waiters.push(w);
    });
  };

  // Sends one packet; resolves when the modem reports it sent. sendOpts.hideBytes
  // logs only the length (for a login that carries a password, even encrypted).
  const send = function (raw, what, sendOpts) {
    const hide = sendOpts && sendOpts.hideBytes;
    return new Promise(function (resolve, reject) {
      let off = null;
      const timer = setTimeout(function () { off(); reject(new Error('the modem did not report the ' + what + ' as sent')); }, 15000);
      off = modem.onFrame(function (frame) {
        if (frame.type !== kiss.CMD_SET_HARDWARE || frame.data.length < 1) return;
        if (frame.data[0] === kiss.HW_RESP.TX_DONE) {
          clearTimeout(timer); off();
          if (frame.data[1] === 1) resolve(); else reject(new Error('the modem could not send the ' + what));
        } else if (frame.data[0] === kiss.HW_RESP.ERROR) {
          clearTimeout(timer); off();
          reject(new Error('modem error 0x' + (frame.data[1] || 0).toString(16) + ' sending the ' + what));
        }
      });
      log('<< ' + what + ', ' + raw.length + ' bytes' + (hide ? '' : ': ' + Buffer.from(raw).toString('hex')));
      modem.write(kiss.encodeFrame(kiss.CMD_DATA, raw));
    });
  };

  return { waitFor: waitFor, send: send, stats: stats, close: function () { modem.close(); } };
}

module.exports = { openRadioSession };
