/**
 * Work nobody waits for (notifications, SMS, announcements) must never fail
 * a request, but its failures must not vanish either: they are logged with a
 * label saying what failed.
 */

/**
 * A `.catch` handler that logs the failure under `label` and resolves to
 * `fallback`, for promises whose value is still used.
 * @param {string} label what was being done, e.g. "orderService: notifyAdmin"
 * @param {*} [fallback=null] the value to resolve to after a failure
 */
const logFailure = (label, fallback = null) => (error) => {
  console.error(`[background] ${label} failed:`, error?.message || error);
  return fallback;
};

// Tests only (NODE_ENV=test): background work still running, so a test can
// wait for it with drain() instead of sleeping. Nothing is kept outside tests.
const inFlight = new Set();

/**
 * Lets already-started work finish in the background: nothing waits for it,
 * and a failure is logged under `label` instead of being lost.
 * @param {string} label
 * @param {Promise<*>} promise the work, already started
 */
function runInBackground(label, promise) {
  const settled = Promise.resolve(promise).catch(logFailure(label));
  if (process.env.NODE_ENV !== 'test') return;
  inFlight.add(settled);
  // settled never rejects (the catch above), so neither does this.
  void settled.finally(() => inFlight.delete(settled));
}

/**
 * Tests only: resolves once every piece of runInBackground work has
 * finished, including work started while it waits. Outside tests nothing is
 * tracked, so it resolves at once.
 */
async function drain() {
  while (inFlight.size) await Promise.all([...inFlight]);
}

module.exports = { runInBackground, logFailure, drain };
