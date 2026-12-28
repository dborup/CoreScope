'use strict';

/** Use the real disclosure before interacting with details on a narrow Overview. */
async function openMyMeshCard(card) {
  const toggle = card.locator('.mm-compact-toggle');
  // Wait for the card: visibility checks don't wait for an async summary.
  await card.waitFor();
  if (await toggle.isVisible() && await toggle.getAttribute('aria-expanded') === 'false') {
    await toggle.scrollIntoViewIfNeeded();
    if (await card.page().evaluate(() => matchMedia('(pointer: coarse)').matches)) await toggle.tap();
    else await toggle.click();
  }
}

async function openMyMeshCards(page) {
  const list = page.locator('#myNodesGrid .my-node-card');
  await list.first().waitFor();
  for (const card of await list.all()) await openMyMeshCard(card);
}

module.exports = { openMyMeshCard, openMyMeshCards };
