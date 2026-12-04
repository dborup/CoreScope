'use strict';
/* unlockSiteAdmin: the customizer's admin tabs for an E2E (#1033 E).
 *
 * Branding, Home and GeoFilter are shown only after window.SiteAdmin was
 * unlocked with the admin key, which GET /api/admin/check confirms. The CI
 * server runs without an apiKey (the check answers 403 there), so a suite
 * that edits those tabs answers the check itself, for this page only, and
 * unlocks the tab the way the Unlock button does. The admin flow itself
 * (form, refused key, Lock) is covered by test-issue-1033-e-e2e.js.
 *
 * Call it after the page has loaded (SiteAdmin lives in admin-key.js) and
 * again after a reload: the state is memory only.
 */
async function unlockSiteAdmin(page) {
  if (!page.__e2eSiteAdminRoute) {
    page.__e2eSiteAdminRoute = true;
    await page.route('**/api/admin/check', (route) => route.fulfill({
      status: 200, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: '{"ok":true}',
    }));
  }
  await page.waitForFunction(() => !!window.SiteAdmin, null, { timeout: 15000 });
  const ok = await page.evaluate(() => window.SiteAdmin.unlock('e2e-site-admin-key'));
  if (!ok) throw new Error('unlockSiteAdmin: SiteAdmin.unlock refused');
}

module.exports = { unlockSiteAdmin };
