// /observer facts that confused new observers (2026-12-10):
// - mqtt.owner is the OWNER's public key (optional; links the observer to its owner in broker
//   dashboards), not the observer's own key, and the observer connects without it.
// - set mqtt1.preset custom must come before server/audience/topic; on another preset the
//   firmware rejects the topic ("topic template only applies to custom preset slots").
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, 'observer.html'), 'utf8');
const text = html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
assert(!/observerens egen offentlige nøgle/.test(text) && !/ikke din companion-enheds nøgle/.test(text), 'DIT_PUB_KEY is not described as the observer\'s own key');
assert(/Ejerens public key \(valgfri\)/.test(text), 'owner key is labelled optional');
assert(/din egen offentlige nøgle, fx fra din companion/.test(text), 'owner key is the owner\'s own public key');
assert(/kommer på uden den/.test(text), 'the observer connects without mqtt.owner');
assert(/aldrig en privat nøgle/.test(text), 'private key warning kept');
assert(/mqtt1\.preset custom skal stå før/.test(text) && /topic template only applies to custom preset slots/.test(text), 'preset custom order and its error are explained');
const block = html.match(/<pre><code>set wifi\.ssid[\s\S]*?<\/code><\/pre>/)[0].replace(/<[^>]+>/g, '');
const order = ['set mqtt1.preset custom', 'set mqtt1.server', 'set mqtt1.audience', 'set mqtt1.topic'].map(c => block.indexOf(c));
assert(order.every(i => i >= 0) && order.every((v, i) => i === 0 || v > order[i - 1]), 'preset custom comes before server, audience and topic');
console.log('PASS: observer owner key is the owner\'s optional key; preset custom order explained');
