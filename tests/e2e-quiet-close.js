'use strict';
/* closeDropsRoutes: a browser context whose close() first drops the route
 * handlers still running, quietly.
 *
 * A route handler that passes a request on (route.fetch) and then reads the
 * real answer (response.text) awaits twice. If a step ends and closes its
 * context in between, Playwright disposes the answer and the read throws
 * "Response has been disposed". The handler is no promise anyone awaits, so
 * the error is unhandled and the whole suite stops with exit 1 and no
 * pass/fail line, which reads like a real failure.
 *
 * Other suites call ctx.unrouteAll({ behavior: 'ignoreErrors' }) before each
 * close for this. This does the same once, where the context is made, so
 * every ctx.close() in a suite gets it. Errors in a handler while the
 * context is open still surface as before.
 */
function closeDropsRoutes(ctx) {
  const close = ctx.close.bind(ctx);
  ctx.close = async function closeQuietly(options) {
    await ctx.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    return close(options);
  };
  return ctx;
}

module.exports = { closeDropsRoutes };
