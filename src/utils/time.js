/**
 * Time constants and day-boundary helpers. Rwanda runs on CAT (UTC+2)
 * year-round, so "today" is computed against a fixed offset without DST
 * complications.
 *
 * Some services use the fixed Kigali offset, others the configurable
 * config.vendor.timezoneOffsetHours (TZ_OFFSET_HOURS); each caller passes the
 * offset it has always used, so the two stay exactly as they were.
 */

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

/** Rwanda's offset from UTC, in hours (fixed). */
const KIGALI_OFFSET_HOURS = 2;

/**
 * The moment the local day containing `date` starts (local midnight).
 * @param {Date} date
 * @param {number} offsetHours hours ahead of UTC
 * @returns {Date}
 */
const startOfDay = (date, offsetHours) => {
  const shifted = new Date(date.getTime() + offsetHours * HOUR_MS);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() - offsetHours * HOUR_MS);
};

/**
 * Today's local day as a range.
 * @param {number} offsetHours hours ahead of UTC
 * @param {Date} [now]
 * @returns {{start:Date, end:Date}} end = start + 24 hours
 */
const todayRange = (offsetHours, now = new Date()) => {
  const start = startOfDay(now, offsetHours);
  const end = new Date(start.getTime() + DAY_MS);
  return { start, end };
};

/**
 * The local calendar day of a moment, as "YYYY-MM-DD".
 * @param {Date|string|number} date
 * @param {number} [offsetHours] hours ahead of UTC (default: Kigali, +2)
 * @returns {string}
 */
function localDateKey(date, offsetHours = KIGALI_OFFSET_HOURS) {
  return new Date(new Date(date).getTime() + offsetHours * HOUR_MS).toISOString().slice(0, 10);
}

/**
 * A date and time in Kigali for messages, e.g. "Sat 12 Dec, 14:00".
 * @param {Date|string|number} date
 * @returns {string}
 */
const formatKigaliDateTime = (date) =>
  new Date(date).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Kigali' });

module.exports = {
  MINUTE_MS,
  HOUR_MS,
  DAY_MS,
  WEEK_MS,
  KIGALI_OFFSET_HOURS,
  startOfDay,
  todayRange,
  localDateKey,
  formatKigaliDateTime,
};
