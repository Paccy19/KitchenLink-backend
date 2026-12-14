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

/**
 * Lets already-started work finish in the background: nothing waits for it,
 * and a failure is logged under `label` instead of being lost.
 * @param {string} label
 * @param {Promise<*>} promise the work, already started
 */
function runInBackground(label, promise) {
  Promise.resolve(promise).catch(logFailure(label));
}

module.exports = { runInBackground, logFailure };
