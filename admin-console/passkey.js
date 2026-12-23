/* passkey.js — the admin console's own passkey, whose PRF result the key
 * store works the admin keys out from (docs/specs/gateway-downlink.md §10).
 *
 * The passkey belongs to the console's own host name (rp.id), which the main
 * app cannot ask for: a script there can never get its PRF result. It is
 * discoverable, since a new device has nothing stored to name it by, and is
 * always asked with one fixed salt (PRF_SALT, SHA-256 of PRF_LABEL), so the
 * same passkey gives the same 32 bytes on every device it syncs to. Nothing
 * is stored and nothing is sent: there is no server side, so the challenge
 * is random and no attestation is asked for.
 *
 * - register(label) makes a user-verified, discoverable passkey on the
 *   console's host name, named "MeshView admin console · label", and gives
 *   { prf }. Where create gives no PRF bytes, one get for that passkey
 *   follows at once; if the user cancels it, it gives { prf: null }, and
 *   unlock() finishes from a new tap. A passkey that gives no PRF result is
 *   reported unknown to the browser (forget) and refused as no_prf. Only the
 *   actual result counts, never prf.enabled.
 * - unlock() asks for any passkey of the console's host name (the browser
 *   lets the user pick one) and gives its PRF bytes.
 * - unavailable() says why passkeys cannot work here, before any prompt:
 *   no WebAuthn, not a secure context, or an IP address (WebAuthn needs a
 *   host name).
 *
 * Call register and unlock first thing in a click handler: some browsers
 * show the prompt only with the user's gesture still fresh, so nothing here
 * awaits before the prompt.
 *
 * Everything is injected (create(deps)), so the tests run on a fake
 * navigator.credentials. IIFE attaching window.MVPasskey; module.exports
 * under Node.
 */
(function () {
  'use strict';

  var RP_NAME = 'MeshView admin console';
  var PRF_LABEL = 'MeshView admin console PRF v1';
  var PRF_SALT = '85d3602d6b024d920f143f1cd5ec58b5b667c4838d1912296978dac9f7c6e96e'; // SHA-256(PRF_LABEL)
  var TIMEOUT_MS = 120000;
  var PRF_BYTES = 32;
  var MAX_LABEL = 64; // code points

  function passkeyError(code, message) {
    var e = new Error(message || code);
    e.code = code;
    return e;
  }

  // The browser's error as a code the screen can explain calmly.
  function fromBrowser(e) {
    var name = (e && e.name) || 'Error';
    var code = 'failed';
    if (name === 'NotAllowedError' || name === 'AbortError') code = 'cancelled';
    else if (name === 'SecurityError') code = 'insecure_origin';
    else if (name === 'NotSupportedError') code = 'unsupported';
    return passkeyError(code, 'the passkey prompt failed: ' + name);
  }

  function byteView(x) {
    if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    if (Object.prototype.toString.call(x) === '[object ArrayBuffer]') return new Uint8Array(x);
    return null;
  }

  // An IPv4 address, or an IPv6 one (location.hostname brackets it; a host
  // name never has a colon).
  function isIpHost(h) {
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.indexOf(':') >= 0;
  }

  // The name the password manager shows: the console's name, then the
  // user's label for it.
  function passkeyName(label) {
    var s = typeof label === 'string' ? label.trim() : '';
    return Array.from(s ? RP_NAME + ' · ' + s : RP_NAME).slice(0, MAX_LABEL).join('');
  }

  // The 32 PRF bytes of an answer, as a view on the browser's own buffer
  // (the key store wipes it), or null.
  function prfOf(cred) {
    var ext;
    try { ext = cred.getClientExtensionResults(); } catch (e) { return { known: false, bytes: null }; }
    var prf = ext && ext.prf;
    var v = byteView(prf && prf.results && prf.results.first);
    return { known: !!prf, bytes: v && v.length === PRF_BYTES ? v : null };
  }

  function sameBytes(a, b) {
    if (a.length !== b.length) return false;
    var d = 0;
    for (var i = 0; i < a.length; i++) d |= a[i] ^ b[i];
    return d === 0;
  }

  function create(deps) {
    var MC = deps.meshCrypto;

    function random(n) { return deps.crypto.getRandomValues(new Uint8Array(n)); }
    function rpId() { return String(deps.location.hostname); }
    function prfInput() { return { eval: { first: MC.fromHex(PRF_SALT) } }; }

    function unavailable() {
      var c = deps.credentials;
      if (!c || typeof c.create !== 'function' || typeof c.get !== 'function' || !deps.PublicKeyCredential) return 'no_webauthn';
      if (!deps.isSecureContext) return 'insecure';
      if (isIpHost(String(deps.location && deps.location.hostname || ''))) return 'ip_origin';
      return null;
    }

    function ready() {
      var why = unavailable();
      if (why) throw passkeyError(why, 'passkeys cannot work here: ' + why);
    }

    // One get: for the passkey just made (allow), else for any of the
    // console's. Its PRF bytes, or why not.
    async function prfFrom(allow) {
      var options = { challenge: random(32), rpId: rpId(), userVerification: 'required', timeout: TIMEOUT_MS,
        extensions: { prf: prfInput() } };
      if (allow) options.allowCredentials = [{ type: 'public-key', id: allow.rawId }];
      var cred;
      try {
        cred = await deps.credentials.get({ publicKey: options });
      } catch (e) {
        throw fromBrowser(e);
      }
      if (!cred) throw passkeyError('failed', 'the browser gave no passkey');
      if (allow && cred.id !== allow.id) throw passkeyError('wrong_passkey', 'another passkey answered');
      var bytes = prfOf(cred).bytes;
      if (!bytes) throw passkeyError('no_prf', 'this passkey gives no PRF result');
      return bytes;
    }

    // Best effort: tells the browser's password manager the passkey is not
    // in use here (the WebAuthn Signal API), so it can drop it.
    async function forget(id) {
      var P = deps.PublicKeyCredential;
      if (!P || typeof P.signalUnknownCredential !== 'function') return false;
      try {
        await P.signalUnknownCredential({ rpId: rpId(), credentialId: id });
        return true;
      } catch (e) {
        return false;
      }
    }

    // register makes the admin passkey: { prf } with its PRF bytes, or
    // { prf: null } when it was made but its get was cancelled (unlock from
    // a tap finishes it). confirm (a move, which removes the old
    // key): the passkey is always asked for again, and must give the same
    // bytes as at create, so a passkey that cannot be used again is never
    // relied on.
    async function register(label, confirm) {
      ready();
      var name = passkeyName(label);
      var cred;
      try {
        // A fresh user handle each time: a synced password manager would
        // replace another passkey that had the same one.
        cred = await deps.credentials.create({ publicKey: {
          rp: { id: rpId(), name: RP_NAME },
          user: { id: random(16), name: name, displayName: name },
          challenge: random(32),
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
          authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
          attestation: 'none',
          timeout: TIMEOUT_MS,
          extensions: { prf: prfInput() },
        } });
      } catch (e) {
        throw fromBrowser(e);
      }
      if (!cred) throw passkeyError('failed', 'the browser made no passkey');
      var id = cred.id;
      try {
        var got = prfOf(cred);
        if (got.bytes && !confirm) return { prf: got.bytes };
        // From here the bytes from create are only compared, never kept:
        // zeroed whatever happens, as the key store zeroes those it gets.
        try {
          if (!got.bytes && !got.known) throw passkeyError('no_prf', 'this browser gives no PRF result');
          var again;
          try {
            again = await prfFrom({ id: id, rawId: byteView(cred.rawId) });
          } catch (e) {
            if (e.code === 'cancelled') return { prf: null };
            throw e;
          }
          if (got.bytes && !sameBytes(got.bytes, again)) {
            again.fill(0);
            throw passkeyError('prf_mismatch', 'the passkey gave other PRF bytes when asked again');
          }
          return { prf: again };
        } finally {
          if (got.bytes) got.bytes.fill(0);
        }
      } catch (e) {
        await forget(id);
        throw e;
      }
    }

    async function unlock() {
      ready();
      return prfFrom(null);
    }

    return { unavailable: unavailable, register: register, unlock: unlock, forget: forget };
  }

  var api = { RP_NAME: RP_NAME, PRF_LABEL: PRF_LABEL, PRF_SALT: PRF_SALT, create: create };

  if (typeof window !== 'undefined') {
    window.MVPasskey = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
