'use strict';

// RF Health's theme-refresh can replace the grid between Locator's handle
// lookup and evaluate. Find and measure the current tile in one browser
// task. Only a missing tile is retried; return bad geometry immediately so
// the caller's original assertions still detect actual layout regressions.
async function measureAirtimeTile(page, id, { testIds, width, timeout = 15000 } = {}) {
  const handle = await page.waitForFunction(({ id, testIds, width }) => {
    const cell = document.querySelector(`.rf-cell[data-observer="${CSS.escape(id)}"]`);
    if (!cell) return null;
    if (width !== undefined) {
      cell.style.width = width + 'px';
      cell.style.boxSizing = 'border-box';
    }
    const box = cell.getBoundingClientRect();
    const stats = testIds ? testIds.map(tid => {
      const el = cell.querySelector(`[data-testid="${CSS.escape(tid)}"]`);
      if (!el) throw new Error(`Missing ${tid} in RF Health tile`);
      return el;
    })
      : Array.from(cell.querySelectorAll('.rf-cell-stats > span'));
    return stats.map(el => {
      const r = el.getBoundingClientRect(), style = getComputedStyle(el);
      const rendered = box.width > 0 && box.height > 0 && r.width > 0 && r.height > 0;
      return { tid: el.getAttribute('data-testid') || el.textContent.trim(),
        nowrap: style.whiteSpace === 'nowrap',
        inside: rendered && r.right <= box.right + 1 && r.left >= box.left - 1,
        oneLine: rendered && r.height <= parseFloat(style.fontSize) * 1.8 };
    });
  }, { id, testIds, width }, { timeout });
  try { return await handle.jsonValue(); }
  finally { await handle.dispose(); }
}

module.exports = { measureAirtimeTile };
