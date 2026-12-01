/**
 * The companion-link.js (#1018 M1b, PR #1070) that the M2b tests load:
 * public/companion-link.js once M1b is on this branch; until then
 * tests/fixtures/companion-link-m1b.js, a verbatim copy of #1070's file at
 * 2aaa5014. The M2b tests run against the module's real namespace and its
 * real links, so the two cannot drift apart unseen. When M1b is merged,
 * delete the stand-in: test-1018-m2b-oneclick.js fails while both exist.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const REAL = path.join(__dirname, '..', 'public', 'companion-link.js');
const STAND_IN = path.join(__dirname, 'fixtures', 'companion-link-m1b.js');

function file() { return fs.existsSync(REAL) ? REAL : STAND_IN; }

module.exports = {
  REAL,
  STAND_IN,
  file,
  source: () => fs.readFileSync(file(), 'utf8'),
};
