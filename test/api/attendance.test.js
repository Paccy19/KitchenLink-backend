// Time management end to end: regular hours, clocking in and out (by the
// employee or a manager from the table), on time / late / early / left early /
// overtime, the day's board, manual entries and corrections, and the report
// (with hours worked) as a PDF.
const fs = require('fs');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, api, createKitchen, baseUrl } = require('../helpers/testServer');
const { signToken } = require('../../src/utils/jwt');
const { StaffAttendance } = require('../../src/models');
const rules = require('../../src/services/kitchen/attendanceRules');

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const code = (res) => res.body?.error?.code;

let K;
let owner;
const staff = {};

/** Regular hours for the weekday of `startAt`, from `startAt` (Rwanda time) for `hoursLong` hours. */
const hoursFrom = (startAt, hoursLong) => {
  const local = (d) => new Date(d.getTime() + 2 * 3600000).toISOString().slice(11, 16);
  return [{ day: rules.localDay(startAt).day, start: local(startAt), end: local(new Date(startAt.getTime() + hoursLong * 3600000)) }];
};

before(async () => {
  await start();
  K = await createKitchen({ name: 'Clock Kitchen' });
  owner = signToken({ sub: String(K.vendor._id), role: 'vendor' });
  const { roles } = ok(await api('GET', '/vendor/roles', { token: owner }));
  const role = (key) => roles.find((r) => r.template_key === key).id;
  let phone = 788630000;
  for (const [name, key] of [['Amina', 'server'], ['Bosco', 'server'], ['Claire', 'cashier']]) {
    phone += 1;
    const person = ok(await api('POST', '/vendor/staff', { token: owner, body: { name, phone: `0${phone}`, role_ids: [role(key)] } }), 201);
    staff[name] = { id: person.id, token: signToken({ sub: String(K.vendor._id), role: 'vendor', staff_id: person.id }) };
  }
});
after(stop);

test('regular hours: set, checked, cleared', async () => {
  const bad = await api('PUT', `/vendor/staff/${staff.Amina.id}/work-hours`, { token: owner, body: { work_hours: [{ day: 1, start: '7am', end: '15:00' }] } });
  assert.equal(bad.status, 400);
  assert.equal(code(await api('PUT', `/vendor/staff/${staff.Amina.id}/work-hours`, { token: owner, body: { work_hours: [{ day: 1, start: '07:00', end: '15:00' }, { day: 1, start: '08:00', end: '16:00' }] } })), 'VALIDATION_ERROR');
  assert.equal((await api('PUT', `/vendor/staff/${staff.Amina.id}/work-hours`, { token: staff.Bosco.token, body: { work_hours: [] } })).status, 403, 'a server sets nobody\'s hours');
  const set = ok(await api('PUT', `/vendor/staff/${staff.Amina.id}/work-hours`, { token: owner, body: { work_hours: [{ day: 6, start: '07:00', end: '15:00' }, { day: 1, start: '22:00', end: '06:00' }] } }));
  assert.deepEqual(set.work_hours.map((h) => h.day), [1, 6], 'sorted by day');
  const list = ok(await api('GET', '/vendor/work-hours', { token: owner }));
  assert.equal(list.days[0], 'Sunday');
  assert.equal(list.staff.find((m) => m.staff_id === staff.Amina.id).work_hours.length, 2);
});

test('an overnight shift counts for the night it started', () => {
  const hours = [{ day: 1, start: '22:00', end: '06:00' }];
  const mondayNight = rules.atTime('2026-11-30', '23:00'); // a Monday
  const tuesdayMorning = rules.atTime('2026-12-01', '05:30');
  assert.equal(rules.expectedAt({ workHours: hours }, mondayNight).start.toISOString(), rules.atTime('2026-11-30', '22:00').toISOString());
  assert.equal(rules.expectedAt({ workHours: hours }, tuesdayMorning).end.toISOString(), rules.atTime('2026-12-01', '06:00').toISOString());
  assert.equal(rules.expectedAt({ workHours: hours }, rules.atTime('2026-12-01', '12:00')), null, 'nothing on Tuesday afternoon');
  assert.equal(rules.inStatus(rules.atTime('2026-11-30', '22:08'), { start: rules.atTime('2026-11-30', '22:00') }).in_status, 'on_time', '10 minutes grace');
  assert.equal(rules.outStatus(rules.atTime('2026-12-01', '06:40'), rules.atTime('2026-12-01', '06:00')).out_status, 'overtime');
});

test('Amina clocks in 30 minutes late; leaving before the end is "left early"', async () => {
  ok(await api('PUT', `/vendor/staff/${staff.Amina.id}/work-hours`, { token: owner, body: { work_hours: hoursFrom(new Date(Date.now() - 30 * 60000), 4) } }));
  const me = ok(await api('GET', '/vendor/attendance/me', { token: staff.Amina.token }));
  assert.ok(me.expected, 'she sees when she is expected');
  const entry = ok(await api('POST', '/vendor/attendance/clock-in', { token: staff.Amina.token, body: {} }), 201);
  assert.equal(entry.in_status, 'late');
  assert.equal(entry.in_status_label, 'Late');
  assert.ok(entry.late_minutes >= 29 && entry.late_minutes <= 31, String(entry.late_minutes));
  assert.equal(entry.schedule_source, 'work_hours');
  assert.equal(code(await api('POST', '/vendor/attendance/clock-in', { token: staff.Amina.token, body: {} })), 'ALREADY_CLOCKED_IN');
  const inbox = ok(await api('GET', '/vendor/inbox', { token: owner })).items.map((n) => n.title);
  await new Promise((r) => setTimeout(r, 150));
  assert.ok((ok(await api('GET', '/vendor/inbox', { token: owner })).items.map((n) => n.title).concat(inbox)).some((t) => /Amina clocked in \d+ min late/.test(t)));

  const out = ok(await api('POST', '/vendor/attendance/clock-out', { token: staff.Amina.token }));
  assert.equal(out.out_status, 'left_early');
  assert.ok(out.left_early_minutes > 200);
});

test("the day's board; a manager clocks Bosco in (early) and out from the table", async () => {
  ok(await api('PUT', `/vendor/staff/${staff.Bosco.id}/work-hours`, { token: owner, body: { work_hours: hoursFrom(new Date(Date.now() + 60 * 60000), 3) } }));
  // Only people who manage attendance see the board or clock others.
  assert.equal((await api('GET', '/vendor/attendance/board', { token: staff.Bosco.token })).status, 403);
  assert.equal((await api('POST', `/vendor/attendance/staff/${staff.Amina.id}/clock-in`, { token: staff.Bosco.token, body: {} })).status, 403);

  let board = ok(await api('GET', '/vendor/attendance/board', { token: owner }));
  const row = (name) => board.staff.find((m) => m.name === name);
  assert.equal(board.today, true);
  assert.equal(row('Bosco').status, 'due');
  assert.equal(row('Bosco').can_clock_in, true);
  assert.equal(row('Amina').status, 'done');
  assert.equal(row('Claire').status, 'off', 'no hours: not scheduled');
  assert.deepEqual(row('Amina').roles, ['Server / Waiter']);

  const early = ok(await api('POST', `/vendor/attendance/staff/${staff.Bosco.id}/clock-in`, { token: owner, body: {} }), 201);
  assert.equal(early.in_status, 'early');
  assert.equal(early.clocked_in_by, 'Clock Kitchen');
  board = ok(await api('GET', '/vendor/attendance/board', { token: owner }));
  assert.equal(row('Bosco').status, 'working');
  assert.equal(row('Bosco').can_clock_out, true);
  assert.equal(board.counts.working, 1);
  const out = ok(await api('POST', `/vendor/attendance/staff/${staff.Bosco.id}/clock-out`, { token: owner }));
  assert.equal(out.out_status, 'left_early');
  assert.equal(code(await api('POST', `/vendor/attendance/staff/${staff.Bosco.id}/clock-out`, { token: owner })), 'NOT_CLOCKED_IN');
});

test('manual entries: add a forgotten clocking, correct it (statuses follow), delete it', async () => {
  // Claire works 08:00-16:00 every day; she forgot to clock yesterday.
  const everyDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: '08:00', end: '16:00' }));
  ok(await api('PUT', `/vendor/staff/${staff.Claire.id}/work-hours`, { token: owner, body: { work_hours: everyDay } }));
  const yesterday = rules.addDays(rules.localDay(new Date()).ymd, -1);
  const added = ok(await api('POST', '/vendor/attendance', { token: owner, body: { staff_id: staff.Claire.id, clock_in_at: rules.atTime(yesterday, '08:05'), clock_out_at: rules.atTime(yesterday, '17:00'), note: 'Forgot to clock' } }), 201);
  assert.equal(added.in_status, 'on_time');
  assert.equal(added.out_status, 'overtime');
  assert.equal(added.overtime_minutes, 60);
  assert.equal(code(await api('POST', '/vendor/attendance', { token: owner, body: { staff_id: staff.Claire.id, clock_in_at: rules.atTime(yesterday, '09:00'), clock_out_at: rules.atTime(yesterday, '10:00') } })), 'ATTENDANCE_OVERLAP');
  assert.equal((await api('POST', '/vendor/attendance', { token: owner, body: { staff_id: staff.Claire.id, clock_in_at: new Date(Date.now() + 3600000) } })).status, 400);

  const fixed = ok(await api('PATCH', `/vendor/attendance/${added.id}`, { token: owner, body: { clock_in_at: rules.atTime(yesterday, '08:45'), clock_out_at: rules.atTime(yesterday, '15:00') } }));
  assert.equal(fixed.in_status, 'late');
  assert.equal(fixed.late_minutes, 45);
  assert.equal(fixed.out_status, 'left_early');
  assert.equal(fixed.edited_by, 'Clock Kitchen');

  const register = ok(await api('GET', `/vendor/attendance?from=${rules.atTime(yesterday, '00:00').toISOString()}&status=late`, { token: owner }));
  assert.ok(register.entries.some((e) => e.id === added.id));
  assert.ok(register.totals.find((t) => t.staff_id === staff.Claire.id).late >= 1);
  const pastBoard = ok(await api('GET', `/vendor/attendance/board?date=${yesterday}`, { token: owner }));
  assert.equal(pastBoard.today, false);
  assert.equal(pastBoard.staff.find((m) => m.name === 'Claire').can_clock_in, false, 'no clocking into a past day');

  ok(await api('DELETE', `/vendor/attendance/${added.id}`, { token: owner }));
  assert.equal(await StaffAttendance.countDocuments({ _id: added.id }), 0);
  assert.equal((await api('DELETE', `/vendor/attendance/${added.id}`, { token: owner })).status, 404);
});

test('the report counts hours and lateness, and downloads as a PDF', async () => {
  const report = ok(await api('GET', '/vendor/reports?period=daily', { token: owner }));
  const amina = report.staff.find((m) => m.name === 'Amina');
  assert.equal(amina.shifts, 1);
  assert.equal(amina.late, 1);
  assert.equal(amina.left_early, 1);

  const res = await fetch(`${baseUrl()}/vendor/reports/pdf?period=daily`, { headers: { Authorization: `Bearer ${owner}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.match(res.headers.get('content-disposition'), /attachment; filename="kitchenlink-daily-.*\.pdf"/);
  const pdf = Buffer.from(await res.arrayBuffer());
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.length > 1500);
  if (process.env.SAVE_REPORT_PDF) fs.writeFileSync(process.env.SAVE_REPORT_PDF, pdf);
  // Someone without report export can't download it.
  assert.equal((await fetch(`${baseUrl()}/vendor/reports/pdf?period=daily`, { headers: { Authorization: `Bearer ${staff.Bosco.token}` } })).status, 403);
});
