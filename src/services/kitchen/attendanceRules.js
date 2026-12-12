/**
 * When an employee was expected, and how their clocking compares. All in
 * Rwanda time (UTC+2, no daylight saving).
 *
 *  - Clock in more than LATE_GRACE minutes after the start: late. More than
 *    EARLY_ARRIVAL minutes before: early. Otherwise on time.
 *  - Clock out more than LEFT_EARLY_GRACE minutes before the end: left early.
 *    More than OVERTIME_AFTER minutes after: overtime. Otherwise on time.
 *  - No shift and no regular hours that day: unscheduled.
 */
const { DAY_MS, HOUR_MS, KIGALI_OFFSET_HOURS } = require('../../utils/time');

const OFFSET_MS = KIGALI_OFFSET_HOURS * HOUR_MS;
const LATE_GRACE = 10;
const EARLY_ARRIVAL = 30;
const LEFT_EARLY_GRACE = 5;
const OVERTIME_AFTER = 15;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

const IN_LABELS = { on_time: 'On time', late: 'Late', early: 'Early', unscheduled: 'Not scheduled' };
const OUT_LABELS = { on_time: 'On time', left_early: 'Left early', overtime: 'Overtime', unscheduled: 'Not scheduled' };

/** "2026-11-30" and weekday (0 = Sunday) of a moment, in Rwanda. */
function localDay(at) {
  const local = new Date(new Date(at).getTime() + OFFSET_MS);
  return { ymd: local.toISOString().slice(0, 10), day: local.getUTCDay() };
}

/** The moment "HH:MM" on a Rwanda date. */
function atTime(ymd, hhmm) {
  return new Date(Date.parse(`${ymd}T${hhmm}:00Z`) - OFFSET_MS);
}

const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const minutes = (ms) => Math.round(ms / 60000);

/** Regular hours on a Rwanda date: { start, end } (end the next day when it is before the start), or null. */
function hoursOn(workHours = [], ymd) {
  const day = new Date(`${ymd}T00:00:00Z`).getUTCDay();
  const row = workHours.find((h) => h.day === day);
  if (!row) return null;
  const start = atTime(ymd, row.start);
  let end = atTime(ymd, row.end);
  if (end <= start) end = new Date(end.getTime() + DAY_MS);
  return { start, end };
}

/**
 * What was expected of someone clocking at `at`: their dated shift if they
 * have one then, else their regular hours (today's, or last night's running
 * past midnight). { start, end, source } or null.
 */
function expectedAt({ shift = null, workHours = [] }, at = new Date()) {
  if (shift) return { start: new Date(shift.starts_at), end: new Date(shift.ends_at), source: 'shift' };
  const { ymd } = localDay(at);
  const yesterday = hoursOn(workHours, addDays(ymd, -1));
  if (yesterday && yesterday.end > at) return { ...yesterday, source: 'work_hours' };
  const today = hoursOn(workHours, ymd);
  return today ? { ...today, source: 'work_hours' } : null;
}

/** How a clock-in compares with what was expected. */
function inStatus(clockIn, expected) {
  if (!expected) return { in_status: 'unscheduled', late_minutes: 0, early_minutes: 0 };
  const diff = minutes(new Date(clockIn) - expected.start);
  if (diff > LATE_GRACE) return { in_status: 'late', late_minutes: diff, early_minutes: 0 };
  if (diff < -EARLY_ARRIVAL) return { in_status: 'early', late_minutes: 0, early_minutes: -diff };
  return { in_status: 'on_time', late_minutes: 0, early_minutes: 0 };
}

/** How a clock-out compares with what was expected. */
function outStatus(clockOut, expectedEnd) {
  if (!clockOut) return { out_status: null, left_early_minutes: 0, overtime_minutes: 0 };
  if (!expectedEnd) return { out_status: 'unscheduled', left_early_minutes: 0, overtime_minutes: 0 };
  const diff = minutes(new Date(clockOut) - new Date(expectedEnd));
  if (diff < -LEFT_EARLY_GRACE) return { out_status: 'left_early', left_early_minutes: -diff, overtime_minutes: 0 };
  if (diff > OVERTIME_AFTER) return { out_status: 'overtime', left_early_minutes: 0, overtime_minutes: diff };
  return { out_status: 'on_time', left_early_minutes: 0, overtime_minutes: 0 };
}

/** Checks and tidies regular hours: [{ day: 0-6, start: "HH:MM", end: "HH:MM" }], one row per day. */
function parseWorkHours(raw) {
  if (!Array.isArray(raw)) return { error: 'expected a list of { day, start, end }' };
  const seen = new Set();
  const rows = [];
  for (const row of raw) {
    const day = Number(row?.day);
    const start = String(row?.start || '');
    const end = String(row?.end || '');
    if (!Number.isInteger(day) || day < 0 || day > 6) return { error: 'day is 0 (Sunday) to 6 (Saturday)' };
    if (!TIME.test(start) || !TIME.test(end)) return { error: `times on ${DAYS[day]} are HH:MM (e.g. 07:00)` };
    if (start === end) return { error: `${DAYS[day]} starts and ends at the same time` };
    if (seen.has(day)) return { error: `${DAYS[day]} is listed twice` };
    seen.add(day);
    rows.push({ day, start, end });
  }
  return { rows: rows.sort((a, b) => a.day - b.day) };
}

module.exports = {
  LATE_GRACE,
  EARLY_ARRIVAL,
  LEFT_EARLY_GRACE,
  OVERTIME_AFTER,
  DAYS,
  IN_LABELS,
  OUT_LABELS,
  localDay,
  atTime,
  addDays,
  hoursOn,
  expectedAt,
  inStatus,
  outStatus,
  parseWorkHours,
};
