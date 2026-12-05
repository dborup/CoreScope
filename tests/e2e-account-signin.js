'use strict';
/* The companion-signature sign-in (#1170 M2) for the real-stack E2E suites
 * (tests/e2e-real-stack.js): a signature no longer creates an account, so a
 * suite seeds the account first (seedAccount, after the ingestor has
 * created the tables) and then signs in through the API (signInSigned).
 *
 * The server contract: POST /api/account/login/challenge (no pubkey) →
 * {challengeId, challenge (ASCII), expiresAt}; POST /api/account/login/signed
 * {challengeId, pubkey, signature} → 200 {identityPrefix, identityName,
 * expiresAt} with the session cookie set, or one 401 for every refusal.
 * The servers' config needs accounts.companionSignIn.enabled (COMPANION_SIGNIN)
 * and branding.publicBaseUrl set to the base the page opens (#1172: without
 * a configured public host both signature routes answer 404).
 */
const assert = require('assert');
const crypto = require('crypto');

const COMPANION_SIGNIN = { enabled: true };

// seedAccount gives the companion pk an account of its own, with pk as its
// only companion (the rows signInAccount in cmd/ingestor/accounts.go
// writes). sql(s) runs one statement on the shared database.
function seedAccount(sql, pk) {
  const now = Date.now();
  const aid = crypto.randomBytes(16).toString('hex');
  const iid = crypto.randomBytes(16).toString('hex');
  sql(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES ('${aid}', ${now}, ${now})`);
  sql(`INSERT INTO account_identities (identity_id, account_id, pubkey, added_at) VALUES ('${iid}', '${aid}', '${pk}', ${now})`);
  return aid;
}

// signInSigned signs in as me ({pk, privateKey}) through api(method, path,
// body) → {status, body}, run in the page so the cookie lands there.
async function signInSigned(api, me) {
  const ch = await api('POST', '/account/login/challenge', {});
  assert.strictEqual(ch.status, 200, JSON.stringify(ch));
  const sig = crypto.sign(null, Buffer.from(ch.body.challenge, 'ascii'), me.privateKey).toString('hex');
  const signed = await api('POST', '/account/login/signed', { challengeId: ch.body.challengeId, pubkey: me.pk, signature: sig });
  assert.strictEqual(signed.status, 200, JSON.stringify(signed));
  return signed.body;
}

module.exports = { COMPANION_SIGNIN, seedAccount, signInSigned };
