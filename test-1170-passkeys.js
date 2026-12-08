/**
 * #1170 M1 — unit tests for the pure helpers of public/account-passkeys.js
 * (passkey sign-in and "Login methods"), loaded into a vm context.
 *
 *   1. base64url both ways: round trip, no padding, '-' and '_', padded
 *      and plain-base64 input accepted, junk refused;
 *   2. the server's JSON options become what navigator.credentials takes
 *      (bytes for challenge, user.id and the credential ids; the rest kept);
 *   3. a registration and a sign-in credential become the server's JSON
 *      (userHandle null when absent);
 *   4. WebAuthn support detection;
 *   5. the error lines: cancel is neutral, InvalidStateError, the server's
 *      own text for 401/409/429, fallbacks per step;
 *   6. the default name per platform, the name check, the date lines;
 *   7. no HTML string in the module, no hardcoded colour in its CSS, and
 *      the wiring in account.js, index.html and .eslintrc.json.
 *
 * Usage: node test-1170-passkeys.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

const ctx = { console, Date, JSON, Math, encodeURIComponent, isFinite };
ctx.window = ctx;
vm.createContext(ctx);
// account.js first, as on the page: the modules share its dateText (#1170 I2).
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8'), ctx, { filename: 'account.js' });
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'account-passkeys.js'), 'utf8'), ctx, { filename: 'account-passkeys.js' });
const P = ctx.AccountPasskeys;
const arr = (u8) => Array.from(u8);
const ab = (bytes) => new Uint8Array(bytes).buffer;

console.log('\n=== #1170 M1 passkeys (account-passkeys.js) ===\n');

test('base64url: known vectors, unpadded, url alphabet', () => {
  assert.strictEqual(P.bytesToB64url(ab([])), '');
  assert.strictEqual(P.bytesToB64url(ab([0x66])), 'Zg');
  assert.strictEqual(P.bytesToB64url(ab([0x66, 0x6f])), 'Zm8');
  assert.strictEqual(P.bytesToB64url(ab([0x66, 0x6f, 0x6f])), 'Zm9v');
  assert.strictEqual(P.bytesToB64url(ab([0xfb, 0xff, 0xbf])), '-_-_', "'+' and '/' become '-' and '_'");
  assert.deepStrictEqual(arr(P.b64urlToBytes('-_-_')), [0xfb, 0xff, 0xbf]);
  assert.deepStrictEqual(arr(P.b64urlToBytes('Zg==')), [0x66], 'padding accepted');
  assert.deepStrictEqual(arr(P.b64urlToBytes('+/+/')), [0xfb, 0xff, 0xbf], 'plain base64 accepted');
  assert.throws(() => P.b64urlToBytes('a*b'));
  assert.throws(() => P.b64urlToBytes('abcde'), 'a length of 4n+1 is never base64');
});

test('base64url: round trip of every length and byte value', () => {
  for (let n = 0; n < 70; n++) {
    const bytes = [];
    for (let i = 0; i < n; i++) bytes.push((i * 37 + n * 11) & 255);
    const s = P.bytesToB64url(ab(bytes));
    assert.ok(!/[=+/]/.test(s), s);
    assert.deepStrictEqual(arr(P.b64urlToBytes(s)), bytes, 'length ' + n);
  }
  const all = [];
  for (let i = 0; i < 256; i++) all.push(i);
  assert.deepStrictEqual(arr(P.b64urlToBytes(P.bytesToB64url(ab(all)))), all);
  assert.strictEqual(P.bytesToB64url(Buffer.from([1, 2, 3, 4]).subarray(1, 3)), P.bytesToB64url(ab([2, 3])), 'a view honours its offset');
});

test('creationOptionsFromJSON: bytes for challenge, user.id, excludeCredentials ids; the rest kept', () => {
  const json = {
    challenge: 'AQID', rp: { id: 'mesh.example', name: 'CoreScope' },
    user: { id: 'BAUG', name: 'a1b2c3d4', displayName: 'Anna' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: 60000,
    excludeCredentials: [{ type: 'public-key', id: 'BwgJ', transports: ['internal'] }],
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    attestation: 'none'
  };
  const o = P.creationOptionsFromJSON(json);
  assert.deepStrictEqual(arr(o.challenge), [1, 2, 3]);
  assert.deepStrictEqual(arr(o.user.id), [4, 5, 6]);
  assert.strictEqual(o.user.name, 'a1b2c3d4');
  assert.deepStrictEqual(arr(o.excludeCredentials[0].id), [7, 8, 9]);
  assert.strictEqual(o.excludeCredentials[0].transports[0], 'internal');
  assert.strictEqual(o.rp.id, 'mesh.example');
  assert.strictEqual(o.attestation, 'none');
  assert.strictEqual(o.authenticatorSelection.userVerification, 'required');
  assert.strictEqual(json.challenge, 'AQID', 'the input is not changed');
  assert.strictEqual(json.user.id, 'BAUG');
});

test('requestOptionsFromJSON: challenge and allowCredentials ids; empty or absent list kept', () => {
  const o = P.requestOptionsFromJSON({ challenge: 'AQID', rpId: 'mesh.example', timeout: 60000, userVerification: 'required', allowCredentials: [{ type: 'public-key', id: 'BAUG' }] });
  assert.deepStrictEqual(arr(o.challenge), [1, 2, 3]);
  assert.deepStrictEqual(arr(o.allowCredentials[0].id), [4, 5, 6]);
  assert.strictEqual(o.rpId, 'mesh.example');
  assert.strictEqual(o.userVerification, 'required');
  assert.strictEqual(P.requestOptionsFromJSON({ challenge: 'AQID', allowCredentials: [] }).allowCredentials.length, 0);
  assert.ok(!('allowCredentials' in P.requestOptionsFromJSON({ challenge: 'AQID' })));
});

test('credentialToJSON: a registration', () => {
  const cred = {
    id: 'AQID', rawId: ab([1, 2, 3]), type: 'public-key', authenticatorAttachment: 'platform',
    response: { clientDataJSON: ab([123, 125]), attestationObject: ab([0xa0]), getTransports: () => ['internal', 'hybrid'] },
    getClientExtensionResults: () => ({})
  };
  const j = JSON.parse(JSON.stringify(P.credentialToJSON(cred)));
  assert.deepStrictEqual(j, {
    id: 'AQID', rawId: 'AQID', type: 'public-key',
    response: { clientDataJSON: 'e30', attestationObject: 'oA', transports: ['internal', 'hybrid'] },
    clientExtensionResults: {}, authenticatorAttachment: 'platform'
  });
});

test('credentialToJSON: a sign-in, userHandle present or null', () => {
  const resp = { clientDataJSON: ab([123, 125]), authenticatorData: ab([9, 9]), signature: ab([0xfb, 0xff]), userHandle: ab([4, 5, 6]) };
  const j = JSON.parse(JSON.stringify(P.credentialToJSON({ id: 'AQID', rawId: ab([1, 2, 3]), type: 'public-key', response: resp })));
  assert.deepStrictEqual(j, {
    id: 'AQID', rawId: 'AQID', type: 'public-key',
    response: { clientDataJSON: 'e30', authenticatorData: 'CQk', signature: '-_8', userHandle: 'BAUG' },
    clientExtensionResults: {}
  });
  const n = P.credentialToJSON({ id: 'AQID', rawId: ab([1, 2, 3]), response: Object.assign({}, resp, { userHandle: null }) });
  assert.strictEqual(n.response.userHandle, null);
  assert.strictEqual(n.type, 'public-key');
  assert.ok(!('attestationObject' in n.response));
});

test('supported: needs PublicKeyCredential and navigator.credentials.create', () => {
  const create = () => {};
  assert.strictEqual(P.supported({ PublicKeyCredential: function () {}, navigator: { credentials: { create } } }), true);
  assert.strictEqual(P.supported({ navigator: { credentials: { create } } }), false);
  assert.strictEqual(P.supported({ PublicKeyCredential: function () {}, navigator: {} }), false);
  assert.strictEqual(P.supported({ PublicKeyCredential: function () {}, navigator: { credentials: {} } }), false);
  assert.strictEqual(P.supported(null), false);
});

test('errorText: cancel is neutral, the authenticator errors, the server text', () => {
  const cancel = P.errorText({ name: 'NotAllowedError', message: 'The operation either timed out or was not allowed.' }, 'signin');
  assert.strictEqual(cancel, 'Cancelled or timed out. Try again.');
  assert.ok(P.isCancel({ name: 'NotAllowedError' }) && P.isCancel({ name: 'AbortError' }) && !P.isCancel({ status: 401 }));
  assert.ok(/already holds a passkey/.test(P.errorText({ name: 'InvalidStateError' }, 'register')));
  assert.strictEqual(P.errorText({ status: 401, message: 'this passkey cannot sign in' }, 'signin'), 'This passkey cannot sign in.');
  assert.strictEqual(P.errorText({ status: 409, message: 'your account has the maximum of 10 passkeys' }, 'register'), 'Your account has the maximum of 10 passkeys.');
  assert.strictEqual(P.errorText({ status: 429, message: 'Too many sign-ins. Try again later.' }, 'signin'), 'Too many sign-ins. Try again later.');
  assert.ok(/cannot sign in/.test(P.errorText({ status: 401, message: 'HTTP 401' }, 'signin')), 'no server text: the fallback');
  assert.ok(/session has ended/.test(P.errorText({ status: 401, message: 'HTTP 401' }, 'register')));
  assert.ok(/maximum number of passkeys/.test(P.errorText({ status: 409, message: 'HTTP 409' }, 'register')));
  assert.ok(/Too many/.test(P.errorText({ status: 429, message: 'HTTP 429' }, 'signin')));
  assert.ok(/not available/.test(P.errorText({ status: 503, message: 'nope' }, 'register')), '503 never shows the server text');
  assert.ok(/switched off/.test(P.errorText({ status: 404 }, 'signin')));
  assert.ok(/not on your account/.test(P.errorText({ status: 404 }, 'remove')));
  assert.ok(/1-32 printable/.test(P.errorText({ status: 400 }, 'register')));
  assert.ok(/could not be added/.test(P.errorText(new Error('boom'), 'register')));
  assert.ok(/could not be removed/.test(P.errorText({ status: 500 }, 'remove')));
  assert.ok(/did not work/.test(P.errorText(null, 'signin')));
});

test('defaultName: from the platform', () => {
  const cases = {
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1': 'iPhone',
    'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148': 'iPad',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36': 'Android phone',
    'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 Chrome/126.0 Safari/537.36': 'Android tablet',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.5 Safari/605.1.15': 'Mac',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36': 'Windows PC',
    'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/126.0 Safari/537.36': 'Chromebook',
    'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0': 'Linux PC',
    '': 'This device'
  };
  for (const ua of Object.keys(cases)) assert.strictEqual(P.defaultName(ua), cases[ua], ua);
  assert.strictEqual(P.defaultName(undefined), 'This device');
  for (const ua of Object.keys(cases)) assert.ok(P.nameValid(P.defaultName(ua)), 'every default is a valid name');
});

test('nameValid: 1-32 characters after trimming, no control characters', () => {
  assert.ok(P.nameValid('Pixel'));
  assert.ok(P.nameValid('  Pixel  '));
  assert.ok(P.nameValid('x'.repeat(32)));
  assert.ok(!P.nameValid('x'.repeat(33)));
  assert.ok(!P.nameValid('   '));
  assert.ok(!P.nameValid(''));
  assert.ok(!P.nameValid(null));
  assert.ok(!P.nameValid('a\nb'));
  assert.ok(P.nameValid('Annas nøgle'));
});

test('lastUsedText, addedText and atCap', () => {
  assert.ok(/^Last used \S/.test(P.lastUsedText(Date.UTC(2026, 11, 1))));
  assert.strictEqual(P.lastUsedText(0), 'Not used yet');
  assert.strictEqual(P.lastUsedText(undefined), 'Not used yet');
  assert.ok(/^Added \S/.test(P.addedText(Date.UTC(2026, 11, 1))));
  assert.strictEqual(P.addedText(0), '');
  assert.strictEqual(P.atCap(new Array(10), 10), true);
  assert.strictEqual(P.atCap(new Array(9), 10), false);
  assert.strictEqual(P.atCap(new Array(11), 0), false, 'no limit known: never at the cap');
});

test('no HTML string in account-passkeys.js; no hardcoded colour in its CSS', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'account-passkeys.js'), 'utf8');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(src), 'account-passkeys.js builds HTML strings');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'account.css'), 'utf8');
  const block = css.slice(css.indexOf('/* #1170')).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(css.indexOf('/* #1170') >= 0 && block.length > 20, 'no #1170 CSS block');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(block), 'a hardcoded colour in the #1170 CSS');
});

test('wiring: account.js, index.html, .eslintrc.json', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8');
  assert.ok(/AP\.renderSignIn\(host/.test(src), 'the sign-in card offers the passkey');
  assert.ok(/AP\.render\(host/.test(src) && /acctMethodsHost/.test(src), 'the account page has Login methods');
  assert.ok(/state\.config\.passkeys/.test(src), 'only with passkeys switched on');
  assert.ok(/data-slot', 'companion-signin'/.test(src), 'the companion sign-in slot for M2');
  assert.ok(/REVOKE_TEXT\.removePasskey/.test(src) && /removePasskey: \{/.test(src));
  assert.ok(/'\/account\/passkeys\/credentials\/' \+ encodeURIComponent\(k\.id\)/.test(src), 'the id is encoded in the path');
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert.ok(html.indexOf('account-passkeys.js?v=__BUST__') > html.indexOf('account.js?v=__BUST__'), 'loaded after account.js');
  const eslint = JSON.parse(fs.readFileSync(path.join(__dirname, '.eslintrc.json'), 'utf8'));
  assert.strictEqual(eslint.globals.AccountPasskeys, 'readonly');
});

test('#1171 F6: the sign-in card and the Home entry are method-neutral; the companion stays the identity', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8');
  assert.ok(src.indexOf("'<h1>Sign in</h1>'") >= 0, 'the sign-in card heading is "Sign in"');
  assert.ok(!/Sign in with your companion/.test(src), 'a companion-only heading or Home entry is left');
  assert.ok(!/companion radio is your account:/.test(src), 'the lead still says the companion is the account');
  assert.ok(/Your companion radio is your account’s identity/.test(src), 'the lead names the companion as the identity');
  assert.ok(/'Sign in to keep My Mesh on every device<\/a>'/.test(src), 'the Home entry');
});

test('#1171 F3: the privacy note says the provider never gets the display name', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'account-passkeys.js'), 'utf8');
  assert.ok(/labels the passkey with this site’s name and the day it was added, never with your display name or your companion/.test(src));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
