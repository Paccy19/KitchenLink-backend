const mongoose = require('mongoose');
const { DAY_MS } = require('../../utils/time');
const ApiError = require('../../utils/ApiError');
const { parseObjectId, parseOptionalText } = require('../../utils/vendorValidators');
const { sendSms } = require('../../utils/sms');
const { sendEmail, escapeHtml } = require('../../utils/email');
const config = require('../../config');
const { KitchenStaff, StaffShift, StaffAttendance, Vendor } = require('../../models');
const departmentService = require('./departmentService');
const alerts = require('./alertService');
const activity = require('./activityService');

const { ObjectId } = mongoose.Types;
const rules = require('./attendanceRules');

const parseDate = (raw, field) => {
  const d = new Date(raw);
  if (!raw || Number.isNaN(d.getTime())) throw ApiError.badRequest(`${field} is not a valid date and time.`, { [field]: 'expected a date and time' });
  return d;
};

const serializeShift = (s, names = new Map(), departments = new Map()) => ({
  id: String(s._id),
  staff_id: String(s.staff_id),
  staff_name: names.get(String(s.staff_id)) || '',
  department_id: s.department_id ? String(s.department_id) : null,
  department_name: s.department_id ? departments.get(String(s.department_id)) || '' : '',
  starts_at: s.starts_at,
  ends_at: s.ends_at,
  note: s.note || '',
});

const serializeAttendance = (a) => ({
  id: String(a._id),
  staff_id: String(a.staff_id),
  staff_name: a.staff_name,
  clock_in_at: a.clock_in_at,
  clock_out_at: a.clock_out_at,
  minutes: a.clock_out_at ? Math.round((new Date(a.clock_out_at) - new Date(a.clock_in_at)) / 60000) : null,
  expected_start: a.expected_start || null,
  expected_end: a.expected_end || null,
  schedule_source: a.schedule_source || null,
  in_status: a.in_status || (a.late_minutes ? 'late' : 'unscheduled'),
  in_status_label: rules.IN_LABELS[a.in_status || (a.late_minutes ? 'late' : 'unscheduled')],
  out_status: a.clock_out_at ? a.out_status || 'unscheduled' : null,
  out_status_label: a.clock_out_at ? rules.OUT_LABELS[a.out_status || 'unscheduled'] : null,
  late_minutes: a.late_minutes || 0,
  early_minutes: a.early_minutes || 0,
  left_early_minutes: a.left_early_minutes || 0,
  overtime_minutes: a.overtime_minutes || 0,
  clocked_in_by: a.clocked_in_by || '',
  clocked_out_by: a.clocked_out_by || '',
  note: a.note || '',
  edited_by: a.edited_by || '',
});

/** Invitations, shift schedules and attendance for a kitchen's team. */
class TeamService {
  /**
   * "Invite employees": sends the employee their sign-in details by SMS
   * and/or email, with a fresh password (the old one stops working).
   */
  async invite(kitchen, staffId) {
    kitchen.assert('staff.invite');
    const staff = await KitchenStaff.findOne({ _id: parseObjectId(staffId, 'staff_id'), vendor_id: kitchen.vendorId, deleted_at: null }).lean();
    if (!staff) throw ApiError.notFound('Employee not found.', 'STAFF_NOT_FOUND');
    if (!staff.phone && !staff.email) throw ApiError.conflict('Add a phone number or email for this employee first.', 'STAFF_NO_CONTACT');
    const vendor = await Vendor.findById(kitchen.vendorId).select('name').lean();
    // A fresh password (and a username if there is none), only its hash kept.
    const crypto = require('crypto');
    const { hashPassword } = require('../../utils/password');
    const { revokeAllSessions } = require('../../utils/sessions');
    const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const password = Array.from({ length: 10 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
    let username = staff.username;
    if (!username) {
      const base = staff.name.toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.|\.$/g, '').slice(0, 24) || 'staff';
      username = `${base}.${String(staff._id).slice(-4)}`;
      if (await KitchenStaff.exists({ username, is_current: true })) username = `${base}.${crypto.randomBytes(3).toString('hex')}`;
    }
    await KitchenStaff.updateOne({ _id: staff._id }, { $set: { username, password_hash: await hashPassword(password), password_set_at: new Date() } });
    await revokeAllSessions(KitchenStaff, staff._id);
    const link = `${config.frontendUrl}/login`;
    const text = `${vendor.name} added you to its team on KitchenLink. Sign in at ${link} (Kitchen team member) with username ${username} and password ${password}. Change your password after signing in.`;
    const sent = [];
    if (staff.phone) {
      const result = await sendSms(staff.phone, text).catch(() => ({ status: 'failed' }));
      if (result?.status !== 'failed') sent.push('sms');
    }
    if (staff.email) {
      const result = await sendEmail({
        to: staff.email,
        sensitive: true,
        subject: `Your ${vendor.name} sign-in on KitchenLink`,
        text,
        html: `<p>${escapeHtml(vendor.name)} added you to its team on KitchenLink.</p><p>Sign in at <a href="${escapeHtml(link)}">${escapeHtml(link)}</a> (choose <b>Kitchen team member</b>):</p><p>Username: <b>${escapeHtml(username)}</b><br>Password: <b>${escapeHtml(password)}</b></p><p>Change your password after signing in.</p>`,
      }).catch(() => ({ status: 'failed' }));
      if (result?.status !== 'failed') sent.push('email');
    }
    await activity.record(kitchen, { action: 'staff.invited', target_type: 'staff', target_id: staff._id, summary: `Sent sign-in details to ${staff.name} (${sent.join(' and ') || 'not delivered'})` });
    // The administrator also sees them once, in case the message doesn't arrive.
    return { sent_by: sent, credentials: { username, password } };
  }

  // ------------------------------------------------------------ schedules

  async #names(kitchen) {
    const [staff, departments] = await Promise.all([
      KitchenStaff.find({ vendor_id: kitchen.vendorId }).select('name').lean(),
      departmentService.listForVendor(kitchen.vendorId),
    ]);
    return { names: new Map(staff.map((s) => [String(s._id), s.name])), departments: new Map(departments.map((d) => [String(d._id), d.name])) };
  }

  /** "Manage employee schedules" (everyone sees their own shifts). */
  async shifts(kitchen, query = {}) {
    const from = query.from ? parseDate(query.from, 'from') : new Date(Date.now() - DAY_MS);
    const to = query.to ? parseDate(query.to, 'to') : new Date(from.getTime() + 14 * DAY_MS);
    const filter = { vendor_id: kitchen.vendorId, starts_at: { $lt: to }, ends_at: { $gt: from } };
    if (!kitchen.can('staff.schedules')) {
      if (!kitchen.staff) kitchen.assert('staff.schedules');
      filter.staff_id = kitchen.staff._id;
    } else if (query.staff_id && mongoose.isValidObjectId(query.staff_id)) filter.staff_id = new ObjectId(query.staff_id);
    const [rows, ctx] = await Promise.all([StaffShift.find(filter).sort({ starts_at: 1 }).limit(500).lean(), this.#names(kitchen)]);
    return { shifts: rows.map((s) => serializeShift(s, ctx.names, ctx.departments)) };
  }

  async #parseShift(kitchen, body, current = null) {
    const staffId = body.staff_id !== undefined ? parseObjectId(body.staff_id, 'staff_id') : current?.staff_id;
    const staff = await KitchenStaff.findOne({ _id: staffId, vendor_id: kitchen.vendorId, deleted_at: null }).lean();
    if (!staff) throw ApiError.badRequest('That employee is not part of this kitchen.', { staff_id: 'unknown employee' });
    const startsAt = body.starts_at !== undefined ? parseDate(body.starts_at, 'starts_at') : current.starts_at;
    const endsAt = body.ends_at !== undefined ? parseDate(body.ends_at, 'ends_at') : current.ends_at;
    if (endsAt <= startsAt || endsAt - startsAt > 16 * 3600000) throw ApiError.badRequest('A shift ends after it starts and lasts at most 16 hours.', { ends_at: 'out of range' });
    const clash = await StaffShift.findOne({ staff_id: staff._id, starts_at: { $lt: endsAt }, ends_at: { $gt: startsAt }, ...(current ? { _id: { $ne: current._id } } : {}) }).lean();
    if (clash) throw ApiError.conflict(`${staff.name} already has a shift at that time.`, 'SHIFT_OVERLAP');
    return {
      staff_id: staff._id,
      starts_at: startsAt,
      ends_at: endsAt,
      department_id: body.department_id !== undefined ? await departmentService.resolveId(kitchen.vendorId, body.department_id) : current?.department_id || null,
      note: body.note !== undefined ? parseOptionalText(body.note, { field: 'note', max: 140 }) || '' : current?.note || '',
      staff,
    };
  }

  async createShift(kitchen, body = {}) {
    kitchen.assert('staff.schedules');
    const { staff, ...shift } = await this.#parseShift(kitchen, body);
    const saved = await StaffShift.create({ ...shift, vendor_id: kitchen.vendorId, created_by: kitchen.actor.name });
    await alerts.toStaff(kitchen.vendorId, staff._id, { title: 'New shift', body: `${saved.starts_at.toLocaleString('en-GB', { timeZone: 'Africa/Kigali' })}`, link: '/vendor-dashboard/staff', type: 'employee_alerts' });
    await activity.record(kitchen, { action: 'staff.shift_created', target_type: 'staff', target_id: staff._id, summary: `Shift for ${staff.name}` });
    const ctx = await this.#names(kitchen);
    return serializeShift(saved.toObject(), ctx.names, ctx.departments);
  }

  async updateShift(kitchen, shiftId, body = {}) {
    kitchen.assert('staff.schedules');
    const current = await StaffShift.findOne({ _id: parseObjectId(shiftId, 'shift_id'), vendor_id: kitchen.vendorId }).lean();
    if (!current) throw ApiError.notFound('Shift not found.', 'SHIFT_NOT_FOUND');
    const { staff, ...shift } = await this.#parseShift(kitchen, body, current);
    const saved = await StaffShift.findOneAndUpdate({ _id: current._id }, { $set: shift }, { returnDocument: 'after' }).lean();
    await activity.record(kitchen, { action: 'staff.shift_updated', target_type: 'staff', target_id: staff._id, summary: `Changed a shift of ${staff.name}` });
    const ctx = await this.#names(kitchen);
    return serializeShift(saved, ctx.names, ctx.departments);
  }

  async deleteShift(kitchen, shiftId) {
    kitchen.assert('staff.schedules');
    const current = await StaffShift.findOneAndDelete({ _id: parseObjectId(shiftId, 'shift_id'), vendor_id: kitchen.vendorId }).lean();
    if (!current) throw ApiError.notFound('Shift not found.', 'SHIFT_NOT_FOUND');
    return { deleted: true, id: String(current._id) };
  }

  // ------------------------------------------------------------ regular hours

  /** Everyone's regular hours, for the schedule table. */
  async workHours(kitchen) {
    kitchen.assert('staff.schedules');
    const staff = await KitchenStaff.find({ vendor_id: kitchen.vendorId, deleted_at: null, is_current: { $ne: false } }).select('name job_title is_active work_hours').sort({ name: 1 }).lean();
    return {
      days: rules.DAYS,
      staff: staff.map((m) => ({ staff_id: String(m._id), name: m.name, job_title: m.job_title || '', is_active: m.is_active !== false, work_hours: m.work_hours || [] })),
    };
  }

  /** Sets someone's regular hours (the whole week at once; an empty list clears them). */
  async setWorkHours(kitchen, staffId, body = {}) {
    kitchen.assert('staff.schedules');
    const { rows, error } = rules.parseWorkHours(body.work_hours);
    if (error) throw ApiError.badRequest(`Regular hours: ${error}.`, { work_hours: error });
    const saved = await KitchenStaff.findOneAndUpdate(
      { _id: parseObjectId(staffId, 'staff_id'), vendor_id: kitchen.vendorId, deleted_at: null },
      { $set: { work_hours: rows } },
      { returnDocument: 'after' }
    ).lean();
    if (!saved) throw ApiError.notFound('Employee not found.', 'STAFF_NOT_FOUND');
    await activity.record(kitchen, { action: 'staff.work_hours', target_type: 'staff', target_id: saved._id, summary: rows.length ? `Set ${saved.name}'s hours (${rows.map((r) => `${rules.DAYS[r.day].slice(0, 3)} ${r.start}-${r.end}`).join(', ')})` : `Cleared ${saved.name}'s hours` });
    return { staff_id: String(saved._id), name: saved.name, work_hours: saved.work_hours || [] };
  }

  // ------------------------------------------------------------ attendance

  async #employee(kitchen, staffId) {
    const staff = await KitchenStaff.findOne({ _id: parseObjectId(staffId, 'staff_id'), vendor_id: kitchen.vendorId, deleted_at: null }).select('name work_hours is_active').lean();
    if (!staff) throw ApiError.notFound('Employee not found.', 'STAFF_NOT_FOUND');
    return staff;
  }

  /** What was expected of `staff` at `at`: a dated shift then (or starting within 2 hours), else their regular hours. */
  async #expected(staff, at) {
    const shift = await StaffShift.findOne({ staff_id: staff._id, starts_at: { $lte: new Date(at.getTime() + 2 * 3600000) }, ends_at: { $gt: at } }).sort({ starts_at: 1 }).lean();
    return { shift, expected: rules.expectedAt({ shift, workHours: staff.work_hours || [] }, at) };
  }

  async #clockIn(kitchen, staff, { by, note = '' }) {
    const now = new Date();
    const { shift, expected } = await this.#expected(staff, now);
    const status = rules.inStatus(now, expected);
    try {
      const entry = await StaffAttendance.create({
        vendor_id: kitchen.vendorId,
        staff_id: staff._id,
        staff_name: staff.name,
        shift_id: shift?._id || null,
        clock_in_at: now,
        expected_start: expected?.start || null,
        expected_end: expected?.end || null,
        schedule_source: expected?.source || null,
        ...status,
        clocked_in_by: by,
        note,
      });
      if (status.in_status === 'late') {
        await alerts.emit(kitchen.vendorId, 'employee_alerts', { title: `${staff.name} clocked in ${status.late_minutes} min late`, link: '/vendor-dashboard/staff', permission: 'staff.attendance' });
      }
      await activity.record(kitchen, { action: 'staff.clock_in', target_type: 'staff', target_id: staff._id, summary: `${staff.name} clocked in (${rules.IN_LABELS[status.in_status].toLowerCase()}${status.late_minutes ? `, ${status.late_minutes} min` : ''})${by !== staff.name ? ` by ${by}` : ''}` });
      return serializeAttendance(entry.toObject());
    } catch (error) {
      if (error?.code === 11000) throw ApiError.conflict(`${by === staff.name ? 'You are' : `${staff.name} is`} already clocked in.`, 'ALREADY_CLOCKED_IN');
      throw error;
    }
  }

  async #clockOut(kitchen, staff, { by }) {
    const open = await StaffAttendance.findOne({ staff_id: staff._id, clock_out_at: null }).lean();
    if (!open) throw ApiError.conflict(`${by === staff.name ? 'You are' : `${staff.name} is`} not clocked in.`, 'NOT_CLOCKED_IN');
    const now = new Date();
    const status = rules.outStatus(now, open.expected_end);
    const saved = await StaffAttendance.findOneAndUpdate({ _id: open._id, clock_out_at: null }, { $set: { clock_out_at: now, ...status, clocked_out_by: by } }, { returnDocument: 'after' }).lean();
    if (!saved) throw ApiError.conflict('Already clocked out.', 'NOT_CLOCKED_IN');
    if (status.out_status === 'left_early') {
      await alerts.emit(kitchen.vendorId, 'employee_alerts', { title: `${staff.name} left ${status.left_early_minutes} min early`, link: '/vendor-dashboard/staff', permission: 'staff.attendance' });
    }
    await activity.record(kitchen, { action: 'staff.clock_out', target_type: 'staff', target_id: staff._id, summary: `${staff.name} clocked out (${rules.OUT_LABELS[saved.out_status].toLowerCase()})${by !== staff.name ? ` by ${by}` : ''}` });
    return serializeAttendance(saved);
  }

  /** An employee clocks themselves in: on time, late or early against their shift or regular hours. */
  async clockIn(kitchen, body = {}) {
    if (!kitchen.staff) throw ApiError.badRequest('Only employees clock in.', { staff: 'kitchen account' });
    const staff = await this.#employee(kitchen, kitchen.staff._id);
    return this.#clockIn(kitchen, staff, { by: staff.name, note: parseOptionalText(body.note, { field: 'note', max: 140 }) || '' });
  }

  async clockOut(kitchen) {
    if (!kitchen.staff) throw ApiError.badRequest('Only employees clock out.', { staff: 'kitchen account' });
    const staff = await this.#employee(kitchen, kitchen.staff._id);
    return this.#clockOut(kitchen, staff, { by: staff.name });
  }

  /** A manager clocks someone in or out from the attendance table (staff without a phone). */
  async clockInFor(kitchen, staffId, body = {}) {
    kitchen.assert('staff.attendance');
    const staff = await this.#employee(kitchen, staffId);
    if (staff.is_active === false) throw ApiError.conflict(`${staff.name} is switched off. Switch them on first.`, 'STAFF_INACTIVE');
    return this.#clockIn(kitchen, staff, { by: kitchen.actor.name, note: parseOptionalText(body.note, { field: 'note', max: 140 }) || '' });
  }

  async clockOutFor(kitchen, staffId) {
    kitchen.assert('staff.attendance');
    return this.#clockOut(kitchen, await this.#employee(kitchen, staffId), { by: kitchen.actor.name });
  }

  async myStatus(kitchen) {
    if (!kitchen.staff) return { clocked_in: false, entry: null, next_shift: null, expected: null };
    const staff = await this.#employee(kitchen, kitchen.staff._id);
    const now = new Date();
    const [open, next, { expected }] = await Promise.all([
      StaffAttendance.findOne({ staff_id: staff._id, clock_out_at: null }).lean(),
      StaffShift.findOne({ staff_id: staff._id, ends_at: { $gt: now } }).sort({ starts_at: 1 }).lean(),
      this.#expected(staff, now),
    ]);
    return {
      clocked_in: Boolean(open),
      entry: open ? serializeAttendance(open) : null,
      next_shift: next ? serializeShift(next) : null,
      expected: expected ? { start: expected.start, end: expected.end, source: expected.source } : null,
    };
  }

  /**
   * The day's attendance board: every employee with when they were expected,
   * their clockings and where they are (working, done, due, not in yet,
   * absent, off), and whether a manager can clock them in or out now.
   */
  async board(kitchen, query = {}) {
    kitchen.assert('staff.attendance');
    const today = rules.localDay(new Date()).ymd;
    const ymd = /^\d{4}-\d{2}-\d{2}$/.test(String(query.date || '')) ? String(query.date) : today;
    const dayStart = rules.atTime(ymd, '00:00');
    const dayEnd = new Date(dayStart.getTime() + DAY_MS);
    const now = new Date();
    const [staff, shifts, entries, roles] = await Promise.all([
      KitchenStaff.find({ vendor_id: kitchen.vendorId, deleted_at: null, is_current: { $ne: false } }).select('name job_title is_active work_hours role_ids').sort({ name: 1 }).lean(),
      StaffShift.find({ vendor_id: kitchen.vendorId, starts_at: { $gte: dayStart, $lt: dayEnd } }).sort({ starts_at: 1 }).lean(),
      StaffAttendance.find({ vendor_id: kitchen.vendorId, $or: [{ clock_in_at: { $gte: dayStart, $lt: dayEnd } }, { clock_out_at: null }] }).sort({ clock_in_at: 1 }).lean(),
      mongoose.model('KitchenRole').find({ vendor_id: kitchen.vendorId, deleted_at: null }).select('name').lean(),
    ]);
    const roleNames = new Map(roles.map((r) => [String(r._id), r.name]));
    const counts = { scheduled: 0, working: 0, late: 0, absent: 0, done: 0 };
    const rows = staff
      .filter((m) => m.is_active !== false || entries.some((e) => String(e.staff_id) === String(m._id)))
      .map((m) => {
        const shift = shifts.find((s) => String(s.staff_id) === String(m._id));
        const expected = shift ? { start: shift.starts_at, end: shift.ends_at, source: 'shift' } : (() => {
          const hours = rules.hoursOn(m.work_hours || [], ymd);
          return hours ? { ...hours, source: 'work_hours' } : null;
        })();
        const mine = entries.filter((e) => String(e.staff_id) === String(m._id));
        const open = mine.find((e) => !e.clock_out_at);
        let status;
        let label;
        if (open) {
          status = 'working';
          label = open.in_status === 'late' ? `Working · came ${open.late_minutes} min late` : 'Working';
        } else if (mine.length) {
          status = 'done';
          label = 'Done for the day';
        } else if (!expected) {
          status = 'off';
          label = 'Not scheduled';
        } else if (now < new Date(expected.start)) {
          status = 'due';
          label = 'Not started yet';
        } else if (now < new Date(expected.end) && ymd === today) {
          const late = Math.round((now - new Date(expected.start)) / 60000);
          status = late > rules.LATE_GRACE ? 'missing' : 'due';
          label = late > rules.LATE_GRACE ? `Not in yet (${late} min late)` : 'Due now';
        } else {
          status = 'absent';
          label = 'Absent';
        }
        if (expected) counts.scheduled += 1;
        if (status === 'working') counts.working += 1;
        if (status === 'done') counts.done += 1;
        if (status === 'absent' || status === 'missing') counts.absent += 1;
        if (mine.some((e) => e.in_status === 'late' || e.late_minutes)) counts.late += 1;
        return {
          staff_id: String(m._id),
          name: m.name,
          job_title: m.job_title || '',
          roles: (m.role_ids || []).map((id) => roleNames.get(String(id))).filter(Boolean),
          expected: expected ? { start: expected.start, end: expected.end, source: expected.source } : null,
          entries: mine.map(serializeAttendance),
          status,
          status_label: label,
          worked_minutes: mine.reduce((sum, e) => sum + Math.round(((e.clock_out_at ? new Date(e.clock_out_at) : now) - new Date(e.clock_in_at)) / 60000), 0),
          can_clock_in: ymd === today && !open && m.is_active !== false,
          can_clock_out: Boolean(open),
        };
      });
    return { date: ymd, today: ymd === today, counts, staff: rows };
  }

  /** "Manage employee attendance": the register (filtered), with totals per employee. */
  async attendance(kitchen, query = {}) {
    kitchen.assert('staff.attendance');
    const from = query.from ? parseDate(query.from, 'from') : new Date(Date.now() - 7 * DAY_MS);
    const to = query.to ? parseDate(query.to, 'to') : new Date();
    const filter = { vendor_id: kitchen.vendorId, clock_in_at: { $gte: from, $lte: to } };
    if (query.staff_id && mongoose.isValidObjectId(query.staff_id)) filter.staff_id = new ObjectId(query.staff_id);
    if (['late', 'early', 'on_time', 'unscheduled'].includes(query.status)) filter.in_status = query.status;
    if (['left_early', 'overtime'].includes(query.status)) filter.out_status = query.status;
    const rows = await StaffAttendance.find(filter).sort({ clock_in_at: -1 }).limit(500).lean();
    const totals = new Map();
    for (const a of rows) {
      const t = totals.get(String(a.staff_id)) || { staff_id: String(a.staff_id), staff_name: a.staff_name, minutes: 0, days: 0, late: 0, left_early: 0, overtime_minutes: 0 };
      if (a.clock_out_at) t.minutes += Math.round((new Date(a.clock_out_at) - new Date(a.clock_in_at)) / 60000);
      t.days += 1;
      if (a.in_status === 'late' || a.late_minutes) t.late += 1;
      if (a.out_status === 'left_early') t.left_early += 1;
      t.overtime_minutes += a.overtime_minutes || 0;
      totals.set(String(a.staff_id), t);
    }
    return { entries: rows.map(serializeAttendance), totals: [...totals.values()] };
  }

  /** The statuses of an entry against what was expected at its clock-in. */
  async #rated(staff, clockIn, clockOut, current = null) {
    let expected = null;
    if (current && current.clock_in_at && Math.abs(new Date(current.clock_in_at) - clockIn) < 60000 && current.schedule_source) {
      expected = { start: current.expected_start, end: current.expected_end, source: current.schedule_source };
    } else {
      expected = (await this.#expected(staff, clockIn)).expected;
    }
    return {
      expected_start: expected?.start || null,
      expected_end: expected?.end || null,
      schedule_source: expected?.source || null,
      ...rules.inStatus(clockIn, expected),
      ...rules.outStatus(clockOut, expected?.end || null),
    };
  }

  /** Adds a clocking someone forgot (the times a manager enters). */
  async createAttendance(kitchen, body = {}) {
    kitchen.assert('staff.attendance');
    const staff = await this.#employee(kitchen, body.staff_id);
    const clockIn = parseDate(body.clock_in_at, 'clock_in_at');
    const clockOut = body.clock_out_at ? parseDate(body.clock_out_at, 'clock_out_at') : null;
    if (clockIn > new Date()) throw ApiError.badRequest('Clock-in can\'t be in the future.', { clock_in_at: 'in the future' });
    if (clockOut && (clockOut <= clockIn || clockOut > new Date())) throw ApiError.badRequest('Clock-out is after clock-in and not in the future.', { clock_out_at: 'out of range' });
    const clash = await StaffAttendance.exists({ staff_id: staff._id, clock_in_at: { $lt: clockOut || new Date() }, $or: [{ clock_out_at: null }, { clock_out_at: { $gt: clockIn } }] });
    if (clash) throw ApiError.conflict(`${staff.name} already has a clocking at that time.`, 'ATTENDANCE_OVERLAP');
    try {
      const entry = await StaffAttendance.create({
        vendor_id: kitchen.vendorId,
        staff_id: staff._id,
        staff_name: staff.name,
        clock_in_at: clockIn,
        clock_out_at: clockOut,
        ...(await this.#rated(staff, clockIn, clockOut)),
        clocked_in_by: kitchen.actor.name,
        clocked_out_by: clockOut ? kitchen.actor.name : '',
        note: parseOptionalText(body.note, { field: 'note', max: 140 }) || '',
        edited_by: kitchen.actor.name,
      });
      await activity.record(kitchen, { action: 'staff.attendance_added', target_type: 'staff', target_id: staff._id, summary: `Added a clocking for ${staff.name}` });
      return serializeAttendance(entry.toObject());
    } catch (error) {
      if (error?.code === 11000) throw ApiError.conflict(`${staff.name} is already clocked in.`, 'ALREADY_CLOCKED_IN');
      throw error;
    }
  }

  /** Corrects a clocking; on time / late / overtime follow the new times. */
  async editAttendance(kitchen, entryId, body = {}) {
    kitchen.assert('staff.attendance');
    const current = await StaffAttendance.findOne({ _id: parseObjectId(entryId, 'entry_id'), vendor_id: kitchen.vendorId }).lean();
    if (!current) throw ApiError.notFound('Entry not found.', 'ATTENDANCE_NOT_FOUND');
    const clockIn = body.clock_in_at !== undefined ? parseDate(body.clock_in_at, 'clock_in_at') : new Date(current.clock_in_at);
    const clockOut = body.clock_out_at !== undefined ? (body.clock_out_at ? parseDate(body.clock_out_at, 'clock_out_at') : null) : current.clock_out_at ? new Date(current.clock_out_at) : null;
    if (clockOut && clockOut <= clockIn) throw ApiError.badRequest('Clock-out is after clock-in.', { clock_out_at: 'before clock-in' });
    if (clockIn > new Date() || (clockOut && clockOut > new Date())) throw ApiError.badRequest('Times can\'t be in the future.', { clock_in_at: 'in the future' });
    const staff = await this.#employee(kitchen, current.staff_id);
    const set = { clock_in_at: clockIn, clock_out_at: clockOut, ...(await this.#rated(staff, clockIn, clockOut, current)), edited_by: kitchen.actor.name };
    if (body.note !== undefined) set.note = parseOptionalText(body.note, { field: 'note', max: 140 }) || '';
    if (clockOut && !current.clock_out_at) set.clocked_out_by = kitchen.actor.name;
    try {
      const saved = await StaffAttendance.findOneAndUpdate({ _id: current._id }, { $set: set }, { returnDocument: 'after' }).lean();
      await activity.record(kitchen, { action: 'staff.attendance_edited', target_type: 'staff', target_id: saved.staff_id, summary: `Corrected attendance of ${saved.staff_name}` });
      return serializeAttendance(saved);
    } catch (error) {
      if (error?.code === 11000) throw ApiError.conflict(`${staff.name} is already clocked in elsewhere.`, 'ALREADY_CLOCKED_IN');
      throw error;
    }
  }

  async deleteAttendance(kitchen, entryId) {
    kitchen.assert('staff.attendance');
    const removed = await StaffAttendance.findOneAndDelete({ _id: parseObjectId(entryId, 'entry_id'), vendor_id: kitchen.vendorId }).lean();
    if (!removed) throw ApiError.notFound('Entry not found.', 'ATTENDANCE_NOT_FOUND');
    await activity.record(kitchen, { action: 'staff.attendance_deleted', target_type: 'staff', target_id: removed.staff_id, summary: `Deleted a clocking of ${removed.staff_name} (${new Date(removed.clock_in_at).toISOString().slice(0, 16).replace('T', ' ')} UTC)` });
    return { deleted: true, id: String(removed._id) };
  }
}

module.exports = new TeamService();
