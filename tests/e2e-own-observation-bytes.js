'use strict';
/* Gives each observation of a packet its own raw bytes in an E2E page.
 *
 * Observations stored since #881 carry their own raw_hex, whose path is the
 * path that observation reported (path_json). For one stored without, the
 * server sends the transmission's raw_hex, whose path can be another
 * observation's, and the detail pane's byte table then shows those bytes'
 * hops with a note (#1876). Most of the E2E fixture's observations predate
 * #881. A step about an observation's own bytes (#882, #598) gets them here,
 * built from each observation's path_json, through a route on
 * /api/packets/<hash>. Shared by test-e2e-playwright.js (#1870) and
 * test-issue-598-hop-path-inference-e2e.js (#1877).
 */

// rawWithPath returns raw (a flood/direct frame: path length at byte 1) with
// its path replaced by hops, each one hash wide, payload unchanged.
function rawWithPath(raw, hops) {
  const pl = parseInt(raw.slice(2, 4), 16);
  const size = (pl >> 6) + 1;
  if (!hops.every((h) => h.length === size * 2)) {
    throw new Error(`hops ${hops} are not ${size} byte(s) wide`);
  }
  const payload = raw.slice((2 + size * (pl & 0x3f)) * 2);
  const len = (((size - 1) << 6) | hops.length).toString(16).padStart(2, '0');
  return raw.slice(0, 2) + len + hops.join('') + payload;
}

// Answers /api/packets/<hash> in page with each observation's raw_hex
// carrying its own path_json; the same bytes for an observation whose
// raw_hex already matches. Returns the function that removes the route.
async function ownObservationBytes(page, hash) {
  const match = (u) => u.pathname === '/api/packets/' + hash;
  await page.route(match, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.observations = (body.observations || []).map((o) =>
      Object.assign({}, o, { raw_hex: rawWithPath(o.raw_hex || body.packet.raw_hex, JSON.parse(o.path_json || '[]')) }));
    await route.fulfill({ response: res, json: body });
  });
  return () => page.unroute(match);
}

module.exports = { rawWithPath, ownObservationBytes };
