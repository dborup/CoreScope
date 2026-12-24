/* === CoreScope — account-passkeys.js (#1170 M1) === */
'use strict';

// Passkeys (WebAuthn) as a login method, set up while signed in. Two parts:
//   - renderSignIn: "Sign in with passkey" at the top of the sign-in card
//     (discoverable credential, no username), then straight to the account;
//   - render: "Login methods" on the account page: the on-air code per
//     companion, a slot for the companion signature (M2), and the passkeys
//     with add and remove.
// Both show only when the operator switched passkeys on (GET
// /api/account/config → passkeys: true) and the browser has WebAuthn.
//
// Server contract (cmd/server, #1170 M1):
//   GET    /api/account                          → passkeys: [{id, name, createdAt, lastUsedAt}], limits.maxPasskeys
//   POST   /api/account/passkeys/register/options {}  → {challengeId, publicKey} (creation options, base64url)
//   POST   /api/account/passkeys/register {challengeId, name, credential} → 202 {requestId}
//          (then GET /api/account/requests/{id}) · 401 · 409 at the cap · 429 · 503
//   DELETE /api/account/passkeys/credentials/{id} → 202 {requestId}: every session ends, this one at once
//   POST   /api/account/passkeys/login/options {} → {challengeId, publicKey} (request options, base64url)
//   POST   /api/account/passkeys/login {challengeId, credential} → {identityPrefix, identityName, expiresAt}
//          and the session cookie · 401 this passkey cannot sign in · 429 · 503 · 404 off
// Every binary field travels as unpadded base64url.
//
// Every server string reaches the page through textContent or a non-URL
// attribute only. The pure helpers have no DOM or network access and are
// tested in Node (test-1170-passkeys.js).

(function (root) {
  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  var NAME_MAX = 32;

  // ── Pure helpers ──────────────────────────────────────────────────────

  // toBytes views an ArrayBuffer or any ArrayBufferView as bytes. Works
  // across realms (no instanceof).
  function toBytes(buf) {
    if (buf == null) return new Uint8Array(0);
    if (buf.buffer && typeof buf.byteLength === 'number') return new Uint8Array(buf.buffer, buf.byteOffset || 0, buf.byteLength);
    return new Uint8Array(buf);
  }

  // bytesToB64url is unpadded base64url (RFC 4648 §5).
  function bytesToB64url(buf) {
    var b = toBytes(buf);
    var out = '';
    var i = 0, n;
    for (; i + 2 < b.length; i += 3) {
      n = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2];
      out += B64.charAt((n >> 18) & 63) + B64.charAt((n >> 12) & 63) + B64.charAt((n >> 6) & 63) + B64.charAt(n & 63);
    }
    if (b.length - i === 1) {
      n = b[i] << 16;
      out += B64.charAt((n >> 18) & 63) + B64.charAt((n >> 12) & 63);
    } else if (b.length - i === 2) {
      n = (b[i] << 16) | (b[i + 1] << 8);
      out += B64.charAt((n >> 18) & 63) + B64.charAt((n >> 12) & 63) + B64.charAt((n >> 6) & 63);
    }
    return out;
  }

  // b64urlToBytes reads base64url, padded or not (plain base64's + and /
  // are accepted too). Throws on anything else.
  function b64urlToBytes(s) {
    s = String(s == null ? '' : s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    if (/[^A-Za-z0-9_-]/.test(s) || s.length % 4 === 1) throw new Error('invalid base64url');
    var out = new Uint8Array(Math.floor(s.length * 3 / 4));
    var val = 0, bits = 0, j = 0;
    for (var i = 0; i < s.length; i++) {
      val = (val << 6) | B64.indexOf(s.charAt(i));
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out[j++] = (val >> bits) & 255;
        val &= (1 << bits) - 1;
      }
    }
    return out;
  }

  function copy(o) {
    var out = {};
    for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) out[k] = o[k];
    return out;
  }
  function credsFromJSON(list) {
    return list.map(function (c) { var d = copy(c); d.id = b64urlToBytes(c.id); return d; });
  }

  // creationOptionsFromJSON turns the server's JSON creation options into
  // what navigator.credentials.create takes: challenge, user.id and
  // excludeCredentials[].id become bytes; the rest is kept.
  function creationOptionsFromJSON(json) {
    var o = copy(json || {});
    o.challenge = b64urlToBytes(o.challenge);
    if (o.user) { o.user = copy(o.user); o.user.id = b64urlToBytes(o.user.id); }
    if (Array.isArray(o.excludeCredentials)) o.excludeCredentials = credsFromJSON(o.excludeCredentials);
    return o;
  }

  // requestOptionsFromJSON is the same for navigator.credentials.get.
  function requestOptionsFromJSON(json) {
    var o = copy(json || {});
    o.challenge = b64urlToBytes(o.challenge);
    if (Array.isArray(o.allowCredentials)) o.allowCredentials = credsFromJSON(o.allowCredentials);
    return o;
  }

  // credentialToJSON is the server's JSON form of a PublicKeyCredential:
  // a registration (attestationObject) or a sign-in (authenticatorData,
  // signature, userHandle, null when the authenticator gave none).
  function credentialToJSON(cred) {
    var r = cred.response || {};
    var out = {
      id: cred.id,
      rawId: bytesToB64url(cred.rawId),
      type: cred.type || 'public-key',
      response: { clientDataJSON: bytesToB64url(r.clientDataJSON) },
      clientExtensionResults: {}
    };
    if (r.attestationObject) {
      out.response.attestationObject = bytesToB64url(r.attestationObject);
      if (typeof r.getTransports === 'function') {
        try { out.response.transports = r.getTransports().slice(); } catch (e) { /* optional */ }
      }
    } else {
      out.response.authenticatorData = bytesToB64url(r.authenticatorData);
      out.response.signature = bytesToB64url(r.signature);
      out.response.userHandle = r.userHandle ? bytesToB64url(r.userHandle) : null;
    }
    if (typeof cred.authenticatorAttachment === 'string' && cred.authenticatorAttachment) out.authenticatorAttachment = cred.authenticatorAttachment;
    return out;
  }

  // supported: this browser can create and use passkeys.
  function supported(win) {
    return !!(win && win.PublicKeyCredential && win.navigator && win.navigator.credentials && win.navigator.credentials.create);
  }

  // isCancel: the owner closed the browser's prompt, or it timed out.
  function isCancel(err) {
    return !!err && (err.name === 'NotAllowedError' || err.name === 'AbortError');
  }

  function serverText(err) {
    var m = String((err && err.message) || '').trim();
    if (!m || /^HTTP \d+$/.test(m)) return '';
    m = m.charAt(0).toUpperCase() + m.slice(1);
    return /[.!?]$/.test(m) ? m : m + '.';
  }

  // errorText is the line for a failed step. ctx: 'register', 'signin' or
  // 'remove'. The browser's errors first, then the server's (its own text
  // for 401/409/429 when it sent one).
  function errorText(err, ctx) {
    if (isCancel(err)) return 'Cancelled or timed out. Try again.';
    var name = err && err.name;
    if (name === 'InvalidStateError') return 'This device or password manager already holds a passkey for your account.';
    if (name === 'SecurityError') return 'This browser does not allow a passkey for this site address.';
    if (name === 'NotSupportedError') return 'This browser or device cannot use this kind of passkey.';
    var st = err && err.status;
    if (st === 401 || st === 409 || st === 429) {
      var t = serverText(err);
      if (t) return t;
    }
    if (st === 401) return ctx === 'signin' ? 'This passkey cannot sign in here.' : 'Your session has ended. Sign in again.';
    if (st === 409) return 'Your account has the maximum number of passkeys. Remove one first.';
    if (st === 429) return 'Too many attempts right now. Try again in a few minutes.';
    if (st === 503) return 'Passkeys are not available right now. Try again in a few minutes.';
    if (st === 404) return ctx === 'remove' ? 'This passkey is not on your account any more.' : 'Passkeys are switched off on this site.';
    if (st === 400 && ctx === 'register') return 'Use 1-32 printable characters for the name.';
    if (ctx === 'signin') return 'The sign-in with a passkey did not work. Try again.';
    if (ctx === 'remove') return 'The passkey could not be removed. Try again.';
    return 'The passkey could not be added. Try again.';
  }

  // defaultName is the prefilled name for a new passkey, from the platform.
  function defaultName(ua) {
    ua = String(ua || '');
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua)) return 'iPad';
    if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
    if (/CrOS/.test(ua)) return 'Chromebook';
    if (/Macintosh|Mac OS X/.test(ua)) return 'Mac';
    if (/Windows/.test(ua)) return 'Windows PC';
    if (/Linux/.test(ua)) return 'Linux PC';
    return 'This device';
  }

  // nameValid: 1-32 characters after trimming, none of them a control
  // character.
  function nameValid(name) {
    var s = String(name == null ? '' : name).trim();
    return s.length >= 1 && s.length <= NAME_MAX && !/[\u0000-\u001f\u007f-\u009f]/.test(s);
  }

  // The account pages' one date format (account.js, #1170 I2).
  function dateText(ms) { return root.Account.dateText(ms); }
  function addedText(ms) {
    return ms > 0 ? 'Added ' + dateText(ms) : '';
  }
  function lastUsedText(ms) {
    return ms > 0 ? 'Last used ' + dateText(ms) : 'Not used yet';
  }

  function atCap(list, max) {
    return !!max && (list || []).length >= max;
  }

  // ── DOM ───────────────────────────────────────────────────────────────

  function el(tag, cls, text, attrs) {
    var e = root.document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    if (attrs) for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) e.setAttribute(k, attrs[k]);
    return e;
  }
  function setLine(line, text, kind) {
    line.textContent = text;
    line.setAttribute('data-kind', kind || 'info');
  }

  // renderSignIn fills host with the passkey sign-in. deps (account.js):
  //   call, get(options) → navigator.credentials.get, onSignedIn(who) →
  //   Promise<boolean> (true once the account is drawn).
  function renderSignIn(host, deps) {
    host.textContent = '';
    var box = el('div', 'acct-passkey-signin', null, { 'data-testid': 'account-passkey-block' });
    var b = el('button', 'btn btn-primary acct-passkey-btn', 'Sign in with passkey', { type: 'button', 'data-testid': 'account-passkey-signin' });
    var status = el('p', 'acct-status', null, { 'aria-live': 'polite', 'data-testid': 'account-passkey-status' });
    box.appendChild(b);
    box.appendChild(status);
    box.appendChild(el('p', 'acct-note', 'Use a passkey you added on your account page. New here? Sign in with your companion below first.'));
    host.appendChild(box);
    b.addEventListener('click', function () {
      b.disabled = true;
      setLine(status, 'Preparing the sign-in…', 'info');
      var challengeId = null;
      deps.call('POST', '/account/passkeys/login/options', {}).then(function (res) {
        challengeId = res.challengeId;
        setLine(status, 'Confirm with your passkey in the browser’s prompt…', 'info');
        return deps.get({ publicKey: requestOptionsFromJSON(res.publicKey) });
      }).then(function (cred) {
        setLine(status, 'Checking the passkey…', 'info');
        return deps.call('POST', '/account/passkeys/login', { challengeId: challengeId, credential: credentialToJSON(cred) });
      }).then(function (who) {
        setLine(status, 'Signed in. Opening your account…', 'success');
        return deps.onSignedIn(who);
      }).then(function (ok) {
        if (ok) return;
        b.disabled = false;
        setLine(status, 'The sign-in could not be completed. Try again.', 'error');
      }, function (err) {
        b.disabled = false;
        setLine(status, errorText(err, 'signin'), isCancel(err) ? 'info' : 'error');
      });
    });
  }

  // render fills host with "Login methods". deps (account.js):
  //   account, call, flash, supported, defaultName, title(identity),
  //   create(options) → navigator.credentials.create, waitApplied(id, onDone),
  //   refresh(flash), confirmRemove(passkey, opener).
  function render(host, deps) {
    host.textContent = '';
    var acc = deps.account || {};
    var ids = Array.isArray(acc.identities) ? acc.identities : [];
    var keys = Array.isArray(acc.passkeys) ? acc.passkeys : [];
    var max = (acc.limits && acc.limits.maxPasskeys) || 0;
    var title = deps.title || function (id) { return (id && (id.label || id.name)) || 'Companion'; };

    // #1617: the account page's shared section heading, rows and spacing.
    var sec = el('section', 'acct-methods acct-section', null, { 'data-testid': 'account-login-methods', 'aria-labelledby': 'acctMethodsTitle' });
    var head = el('div', 'acct-section-head');
    head.appendChild(el('h2', 'acct-h2', 'Login methods', { id: 'acctMethodsTitle' }));
    sec.appendChild(head);
    sec.appendChild(el('p', 'acct-note', 'Ways to sign in to this account. None of them needs an e-mail address, a phone number or other personal data.'));

    // The code in the name: one line per companion.
    var air = el('div', 'acct-method', null, { 'data-testid': 'account-method-code' });
    air.appendChild(el('h3', 'acct-h3', 'Code in the name (on air)'));
    var airList = el('ul', 'acct-method-list acct-rows');
    ids.forEach(function (id) {
      var li = el('li', 'acct-method-item acct-row-item');
      li.appendChild(el('strong', null, title(id)));
      li.appendChild(el('span', 'acct-muted mono', ' ' + String(id.prefix || '') + '…'));
      airList.appendChild(li);
    });
    air.appendChild(airList);
    air.appendChild(el('p', 'acct-note', 'Always available. Also how you recover if you lose a passkey.'));
    air.appendChild(el('p', 'acct-note', 'No third party is involved. The code is visible on the public mesh while the proof runs.'));
    sec.appendChild(air);

    // #1170 M2 fills this slot with "Companion signature over Bluetooth/USB".
    sec.appendChild(el('div', 'acct-method-slot', null, { 'data-slot': 'login-methods-companion', 'data-testid': 'account-methods-companion-slot' }));

    // Passkeys.
    var pk = el('div', 'acct-method', null, { 'data-testid': 'account-method-passkeys' });
    var h = el('h3', 'acct-h3', 'Passkeys ');
    h.appendChild(el('span', 'acct-muted', keys.length + (max ? ' / ' + max : ''), { 'data-testid': 'account-passkey-count' }));
    pk.appendChild(h);
    pk.appendChild(el('p', 'acct-note', 'Sign in with Face ID, a fingerprint or your device PIN.'));
    if (keys.length) {
      var list = el('ul', 'acct-pk-list acct-rows', null, { 'data-testid': 'account-passkey-list' });
      keys.forEach(function (k) { list.appendChild(item(k, deps)); });
      pk.appendChild(list);
      pk.appendChild(el('p', 'acct-muted acct-pk-small', '“Last used” is updated at most once a day.'));
    } else {
      pk.appendChild(el('p', 'acct-muted', 'No passkeys yet.', { 'data-testid': 'account-passkey-empty' }));
    }
    var status = el('p', 'acct-status', null, { 'aria-live': 'polite', 'data-testid': 'account-passkey-add-status' });
    if (deps.flash) setLine(status, deps.flash.text, deps.flash.kind);

    if (!deps.supported) {
      pk.appendChild(el('p', 'acct-note', 'This browser cannot create passkeys.', { 'data-testid': 'account-passkey-unsupported' }));
      pk.appendChild(status);
    } else if (atCap(keys, max)) {
      pk.appendChild(el('p', 'acct-muted', 'Your account has the maximum of ' + max + ' passkeys. Remove one first.', { 'data-testid': 'account-passkey-cap' }));
      pk.appendChild(status);
    } else {
      pk.appendChild(addForm(status, deps));
    }
    pk.appendChild(el('p', 'acct-note', 'Your passkey’s provider (for example iCloud Keychain or Google Password Manager) learns that you have an account on this site. ' +
      'It cannot read it or sign in with it. To avoid that, keep the passkey in an independent password manager or on a hardware security key. ' +
      'The provider labels the passkey with this site’s name and the day it was added, never with your display name or your companion.',
      { 'data-testid': 'account-passkey-privacy' }));
    pk.appendChild(el('p', 'acct-note', 'Sign out everywhere does not remove passkeys. Remove any passkey you do not recognise.'));
    sec.appendChild(pk);
    host.appendChild(sec);
  }

  function item(k, deps) {
    var name = String(k.name || 'Passkey');
    var li = el('li', 'acct-pk acct-row-item', null, { 'data-testid': 'account-passkey', 'data-id': String(k.id || '') });
    li.appendChild(el('strong', 'acct-pk-name', name));
    var meta = [addedText(k.createdAt), lastUsedText(k.lastUsedAt)].filter(Boolean).join(' · ');
    li.appendChild(el('p', 'acct-muted acct-pk-meta', meta, { title: 'Last used is updated at most once a day.' }));
    var actions = el('div', 'acct-actions');
    var rm = el('button', 'btn btn-secondary acct-btn-danger', 'Remove', { type: 'button', 'data-testid': 'account-passkey-remove', 'aria-label': 'Remove passkey ' + name });
    rm.addEventListener('click', function () { deps.confirmRemove(k, rm); });
    actions.appendChild(rm);
    li.appendChild(actions);
    return li;
  }

  function addForm(status, deps) {
    var wrap = el('div', 'acct-pk-add');
    var form = el('form', 'acct-pk-form');
    form.appendChild(el('label', 'acct-label', 'Name for a new passkey', { for: 'acctPasskeyName' }));
    var row = el('div', 'acct-row acct-pk-row');
    var input = el('input', 'input acct-input', null, { id: 'acctPasskeyName', type: 'text', maxlength: String(NAME_MAX), autocomplete: 'off',
      spellcheck: 'false', 'data-testid': 'account-passkey-name' });
    input.value = deps.defaultName || 'This device';
    var add = el('button', 'btn btn-primary', 'Add passkey', { type: 'submit', 'data-testid': 'account-passkey-add' });
    row.appendChild(input);
    row.appendChild(add);
    form.appendChild(row);
    wrap.appendChild(form);
    wrap.appendChild(status);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var name = input.value.trim();
      if (!nameValid(name)) { setLine(status, 'Use 1-32 printable characters for the name.', 'error'); return; }
      add.disabled = input.disabled = true;
      function fail(err) {
        add.disabled = input.disabled = false;
        setLine(status, errorText(err, 'register'), isCancel(err) ? 'info' : 'error');
      }
      setLine(status, 'Preparing…', 'info');
      var challengeId = null;
      deps.call('POST', '/account/passkeys/register/options', {}).then(function (res) {
        challengeId = res.challengeId;
        setLine(status, 'Follow the browser’s prompt to create the passkey…', 'info');
        return deps.create({ publicKey: creationOptionsFromJSON(res.publicKey) });
      }).then(function (cred) {
        setLine(status, 'Saving the passkey…', 'info');
        return deps.call('POST', '/account/passkeys/register', { challengeId: challengeId, name: name, credential: credentialToJSON(cred) });
      }).then(function (res) {
        deps.waitApplied(res && res.requestId, function (st) {
          if (st && st.status === 'done') { deps.refresh({ text: 'Passkey added. You can now sign in with it.', kind: 'success' }); return; }
          add.disabled = input.disabled = false;
          if (st && st.status === 'timeout') setLine(status, 'Not confirmed yet. Reload this page in a minute to see the passkey.', 'warn');
          else setLine(status, 'The passkey was not saved' + (st && st.error ? ' (' + st.error + ')' : '') + '. Try again.', 'error');
        });
      }, fail);
    });
    return wrap;
  }

  root.AccountPasskeys = {
    render: render,
    renderSignIn: renderSignIn,
    b64urlToBytes: b64urlToBytes,
    bytesToB64url: bytesToB64url,
    creationOptionsFromJSON: creationOptionsFromJSON,
    requestOptionsFromJSON: requestOptionsFromJSON,
    credentialToJSON: credentialToJSON,
    supported: supported,
    isCancel: isCancel,
    errorText: errorText,
    defaultName: defaultName,
    nameValid: nameValid,
    addedText: addedText,
    lastUsedText: lastUsedText,
    atCap: atCap
  };
})(typeof window !== 'undefined' ? window : this);
