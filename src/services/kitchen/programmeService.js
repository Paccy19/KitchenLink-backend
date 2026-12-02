const crypto = require('crypto');
const mongoose = require('mongoose');
const ApiError = require('../../utils/ApiError');
const parsePagination = require('../../utils/pagination');
const { normalizePhone } = require('../../utils/validators');
const { resolveImageUrl } = require('../../utils/uploads');
const { sendSms } = require('../../utils/sms');
const { Programme, Cohort, ProgrammeApplication, Participant, ParticipantAttendance, Vendor } = require('../../models');
const notificationService = require('../notificationService');
const activity = require('./activityService');
const { emit } = require('./alertService');
const moduleService = require('./moduleService');
const invoiceService = require('./invoiceService');

/**
 * Programmes & cohorts module (KITCHEN_MODULES.md §4): programmes, their
 * cohorts, applications, participants and attendance. Every kitchen-side
 * call is behind requireKitchenModule('programmes') and the route's
 * permission; public calls check the module themselves.
 */
const { ObjectId } = mongoose.Types;
const OFFSET = '+02:00'; // Rwanda
const COHORT_STATUSES = ['draft', 'published', 'applications_open', 'applications_closed', 'in_progress', 'completed', 'cancelled'];
const LIVE_COHORT = ['applications_open', 'in_progress'];
const SEATED = ['enrolled', 'in_progress', 'completed']; // participants holding a seat
const DECISIONS = {
  // from → allowed next statuses (staff)
  pending: ['under_review', 'approved', 'rejected', 'waitlisted'],
  under_review: ['approved', 'rejected', 'waitlisted'],
  waitlisted: ['under_review', 'approved', 'rejected'],
  approved: [],
  rejected: [],
  withdrawn: [],
};
const STATUS_LABEL = {
  pending: 'Pending', under_review: 'Under review', approved: 'Approved', rejected: 'Rejected', waitlisted: 'Waitlisted', withdrawn: 'Withdrawn',
  draft: 'Draft', published: 'Published', applications_open: 'Applications open', applications_closed: 'Applications closed',
  in_progress: 'In progress', completed: 'Completed', cancelled: 'Cancelled', archived: 'Archived',
  enrolled: 'Enrolled',
};

/* ------------------------------------------------------------ parsing */

const oid = (raw, field) => {
  if (!mongoose.isValidObjectId(String(raw || ''))) throw ApiError.badRequest(`${field} is not a valid id.`, { [field]: 'invalid id' });
  return new ObjectId(String(raw));
};
const text = (raw, field, { max = 200, required = false } = {}) => {
  if (raw === undefined || raw === null) {
    if (required) throw ApiError.badRequest(`${field} is required.`, { [field]: 'required' });
    return undefined;
  }
  if (typeof raw !== 'string') throw ApiError.badRequest(`${field} must be text.`, { [field]: 'expected text' });
  const value = raw.trim();
  if (required && !value) throw ApiError.badRequest(`${field} is required.`, { [field]: 'required' });
  if (value.length > max) throw ApiError.badRequest(`${field} is too long (at most ${max} characters).`, { [field]: `at most ${max} characters` });
  return value;
};
const money = (raw, field, { nullable = true } = {}) => {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') {
    if (nullable) return null;
    throw ApiError.badRequest(`${field} is required.`, { [field]: 'required' });
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 100000000) throw ApiError.badRequest(`${field} must be a whole number of RWF.`, { [field]: 'expected a whole number' });
  return n;
};
/** 'YYYY-MM-DD' (Rwanda) or a full ISO date → Date; null clears. */
const date = (raw, field) => {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const value = /^\d{4}-\d{2}-\d{2}$/.test(String(raw)) ? `${raw}T00:00:00${OFFSET}` : String(raw);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw ApiError.badRequest(`${field} is not a valid date.`, { [field]: 'expected YYYY-MM-DD' });
  return d;
};
const localDate = (d) => (d ? new Date(new Date(d).getTime() + 2 * 3600000).toISOString().slice(0, 10) : null);
const todayLocal = () => localDate(new Date());

function parseQuestions(raw) {
  if (raw === undefined) return undefined;
  // A form with a cover photo is sent as multipart, so the list arrives as JSON text.
  if (typeof raw === 'string') {
    try {
      raw = raw.trim() ? JSON.parse(raw) : [];
    } catch {
      throw ApiError.badRequest('questions must be a list of at most 20.', { questions: 'expected a list' });
    }
  }
  if (!Array.isArray(raw)) throw ApiError.badRequest('questions must be a list of at most 20.', { questions: 'expected a list' });
  // A question row left empty is simply not asked.
  raw = raw.filter((q) => typeof q?.label === 'string' && q.label.trim());
  if (raw.length > 20) throw ApiError.badRequest('Ask at most 20 extra questions.', { questions: 'at most 20' });
  return raw.map((q, i) => {
    const label = text(q.label, `questions[${i}].label`, { max: 200, required: true });
    const kind = ['text', 'long_text', 'choice', 'yes_no'].includes(q?.kind) ? q.kind : 'text';
    const options = kind === 'choice' ? (Array.isArray(q.options) ? q.options.map((o) => String(o).trim()).filter(Boolean).slice(0, 20) : []) : [];
    if (kind === 'choice' && options.length < 2) throw ApiError.badRequest(`"${label}" is a choice question: give at least two options, separated by commas.`, { [`questions[${i}].options`]: 'at least 2' });
    return { id: typeof q.id === 'string' && /^[a-z0-9_-]{1,40}$/i.test(q.id) ? q.id : `q${i + 1}_${crypto.randomBytes(3).toString('hex')}`, label, kind, options, required: q.required === true };
  });
}

/* ------------------------------------------------------------ serializers */

/** Places left; null when the cohort has no limit. */
const seatsLeft = (cohort) => (cohort.capacity == null ? null : Math.max(0, cohort.capacity - (cohort.enrolled_count || 0)));
const isFull = (cohort) => cohort.capacity != null && seatsLeft(cohort) <= 0;

/** Whether a cohort takes applications right now (its status and its window). */
function acceptingApplications(cohort, now = new Date()) {
  if (cohort.deleted_at) return false;
  if (cohort.status !== 'applications_open' && cohort.status !== 'published') return false;
  if (cohort.applications_open_at && cohort.applications_open_at > now) return false;
  if (cohort.applications_close_at && cohort.applications_close_at <= now) return false;
  // "Published" alone takes applications only inside a window the kitchen set.
  if (cohort.status === 'published' && !cohort.applications_open_at && !cohort.applications_close_at) return false;
  return true;
}

function serializeProgramme(p, { cohorts = [] } = {}) {
  return {
    id: String(p._id),
    title: p.title,
    description: p.description,
    type: p.type,
    cover_image_url: p.cover_image_url || '',
    duration_text: p.duration_text,
    price_rwf: p.price_rwf ?? null,
    application_fee_rwf: p.application_fee_rwf || 0,
    instructor: p.instructor,
    location: p.location,
    questions: p.questions || [],
    status: p.status,
    status_label: STATUS_LABEL[p.status] || p.status,
    cohort_count: cohorts.length,
    open_cohorts: cohorts.filter((c) => acceptingApplications(c)).length,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
}

function serializeCohort(c, { programme = null, counts = null } = {}) {
  return {
    id: String(c._id),
    programme_id: String(c.programme_id),
    programme_title: programme?.title || undefined,
    title: c.title,
    description: c.description,
    start_date: localDate(c.start_date),
    end_date: localDate(c.end_date),
    applications_open_at: c.applications_open_at,
    applications_close_at: c.applications_close_at,
    capacity: c.capacity,
    enrolled_count: c.enrolled_count || 0,
    seats_left: seatsLeft(c),
    fee_rwf: c.fee_rwf ?? programme?.price_rwf ?? null,
    instructor: c.instructor || programme?.instructor || '',
    location: c.location || programme?.location || '',
    status: c.status,
    status_label: STATUS_LABEL[c.status] || c.status,
    accepting_applications: acceptingApplications(c),
    ...(counts ? { applications: counts } : {}),
    created_at: c.created_at,
  };
}

function serializeApplication(a, { cohort = null, programme = null } = {}) {
  return {
    id: String(a._id),
    reference: a.reference,
    programme_id: String(a.programme_id),
    programme_title: programme?.title,
    cohort_id: String(a.cohort_id),
    cohort_title: cohort?.title,
    full_name: a.full_name,
    email: a.email,
    phone: a.phone,
    location: a.location,
    notes: a.notes,
    answers: a.answers || [],
    status: a.status,
    status_label: STATUS_LABEL[a.status],
    allowed_next_statuses: (DECISIONS[a.status] || []).map((s) => ({ id: s, label: STATUS_LABEL[s] })),
    staff_notes: a.staff_notes,
    fee_rwf: a.fee_rwf || 0,
    amount_paid_rwf: a.amount_paid_rwf || 0,
    balance_rwf: Math.max(0, (a.fee_rwf || 0) - (a.amount_paid_rwf || 0)),
    participant_id: a.participant_id ? String(a.participant_id) : null,
    history: (a.history || []).map((h) => ({ status: h.status, label: STATUS_LABEL[h.status], at: h.at, by: h.by?.name || '', note: h.note })),
    invoice_id: a.invoice_id ? String(a.invoice_id) : null,
    created_at: a.created_at,
  };
}

const paymentStatus = (doc) => {
  const fee = doc.fee_rwf || 0;
  const paid = (doc.amount_paid_rwf || 0) - (doc.refunded_rwf || 0);
  if (!fee) return 'not_required';
  if (doc.refunded_rwf && doc.refunded_rwf >= doc.amount_paid_rwf && doc.amount_paid_rwf > 0) return 'refunded';
  if (paid >= fee) return 'paid';
  if (paid > 0) return 'partially_paid';
  return 'unpaid';
};

function serializeParticipant(p, { cohort = null, programme = null } = {}) {
  return {
    id: String(p._id),
    programme_id: String(p.programme_id),
    programme_title: programme?.title,
    cohort_id: String(p.cohort_id),
    cohort_title: cohort?.title,
    application_id: p.application_id ? String(p.application_id) : null,
    full_name: p.full_name,
    email: p.email,
    phone: p.phone,
    location: p.location,
    enrolled_at: p.enrolled_at,
    status: p.status,
    status_label: STATUS_LABEL[p.status],
    progress_percent: p.progress_percent || 0,
    progress_note: p.progress_note || '',
    completed_at: p.completed_at,
    withdrawn_at: p.withdrawn_at,
    certificate: p.certificate?.issued ? { number: p.certificate.number, title: p.certificate.title, issued_at: p.certificate.issued_at } : null,
    fee_rwf: p.fee_rwf || 0,
    amount_paid_rwf: p.amount_paid_rwf || 0,
    refunded_rwf: p.refunded_rwf || 0,
    balance_rwf: Math.max(0, (p.fee_rwf || 0) - (p.amount_paid_rwf || 0)),
    payment_status: paymentStatus(p),
    history: (p.history || []).map((h) => ({ status: h.status, label: STATUS_LABEL[h.status] || h.status, at: h.at, by: h.by?.name || '', note: h.note })),
    invoice_id: p.invoice_id ? String(p.invoice_id) : null,
  };
}

/* ------------------------------------------------------------ notifications */

async function vendorName(vendorId) {
  return (await Vendor.findById(vendorId).select('name').lean())?.name || 'The kitchen';
}

/** Tells an applicant / participant: in-app when they have an account, and by SMS when there's a phone. */
async function tellPerson(person, { title, body, link = '/my-programmes' }) {
  try {
    if (person.customer_id) await notificationService.notifyCustomers([person.customer_id], { type: 'general', title, body, link });
    if (person.phone) await sendSms(person.phone, `${title}: ${body}`);
  } catch (error) {
    console.error('[programmes] could not notify', error.message);
  }
}

/* ------------------------------------------------------------ the service */

class ProgrammeService {
  /* ---------------- programmes ---------------- */

  async #programme(kitchen, id) {
    const p = await Programme.findOne({ _id: oid(id, 'programme_id'), vendor_id: kitchen.vendorId, deleted_at: null }).lean();
    if (!p) throw ApiError.notFound('Programme not found.', 'PROGRAMME_NOT_FOUND');
    return p;
  }

  async #parseProgramme(body, { partial }) {
    const out = {};
    const title = text(body.title, 'title', { max: 120 });
    if (title === '' || (!partial && !title)) throw ApiError.badRequest('Give the programme a title.', { title: 'required' });
    if (title !== undefined) out.title = title;
    for (const [field, max] of [['description', 4000], ['type', 60], ['duration_text', 80], ['instructor', 120], ['location', 200]]) {
      const v = text(body[field], field, { max });
      if (v !== undefined) out[field] = v;
    }
    const price = money(body.price_rwf, 'price_rwf');
    if (price !== undefined) out.price_rwf = price;
    const fee = money(body.application_fee_rwf, 'application_fee_rwf', { nullable: false });
    if (fee !== undefined) out.application_fee_rwf = fee;
    const questions = parseQuestions(body.questions);
    if (questions !== undefined) out.questions = questions;
    if (body.status !== undefined) {
      if (!['draft', 'published', 'archived'].includes(body.status)) throw ApiError.badRequest('status must be draft, published or archived.', { status: 'expected draft, published or archived' });
      out.status = body.status;
    }
    const image = await resolveImageUrl({ file: body.__file, image_url: body.cover_image_url, image_base64: body.image_base64 });
    if (image !== undefined) out.cover_image_url = image;
    if (body.cover_image_clear === true || body.cover_image_clear === 'true') out.cover_image_url = '';
    return out;
  }

  async listProgrammes(kitchen, query = {}) {
    const filter = { vendor_id: kitchen.vendorId, deleted_at: null };
    if (query.status) filter.status = String(query.status);
    else filter.status = { $ne: 'archived' };
    if (query.type) filter.type = String(query.type);
    if (query.search) filter.title = { $regex: String(query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 60), $options: 'i' };
    const programmes = await Programme.find(filter).sort({ created_at: -1 }).lean();
    const cohorts = await Cohort.find({ programme_id: { $in: programmes.map((p) => p._id) }, deleted_at: null }).lean();
    const byProgramme = new Map();
    for (const c of cohorts) {
      const key = String(c.programme_id);
      if (!byProgramme.has(key)) byProgramme.set(key, []);
      byProgramme.get(key).push(c);
    }
    const types = await Programme.distinct('type', { vendor_id: kitchen.vendorId, deleted_at: null, type: { $ne: '' } });
    return { programmes: programmes.map((p) => serializeProgramme(p, { cohorts: byProgramme.get(String(p._id)) || [] })), types: types.sort() };
  }

  async getProgramme(kitchen, id) {
    const p = await this.#programme(kitchen, id);
    const cohorts = await Cohort.find({ programme_id: p._id, deleted_at: null }).sort({ start_date: -1, created_at: -1 }).lean();
    return { ...serializeProgramme(p, { cohorts }), cohorts: cohorts.map((c) => serializeCohort(c, { programme: p })) };
  }

  async createProgramme(kitchen, body = {}, file = null) {
    const data = await this.#parseProgramme({ ...body, __file: file }, { partial: false });
    const p = await Programme.create({ ...data, vendor_id: kitchen.vendorId, created_by: kitchen.actor });
    await activity.record(kitchen, { action: 'programme.created', target_type: 'programme', target_id: p._id, summary: `Created programme "${p.title}"` });
    return this.getProgramme(kitchen, p._id);
  }

  async updateProgramme(kitchen, id, body = {}, file = null) {
    const p = await this.#programme(kitchen, id);
    const data = await this.#parseProgramme({ ...body, __file: file }, { partial: true });
    await Programme.updateOne({ _id: p._id }, { $set: data });
    await activity.record(kitchen, { action: 'programme.updated', target_type: 'programme', target_id: p._id, summary: `Updated programme "${data.title || p.title}"` });
    return this.getProgramme(kitchen, p._id);
  }

  /** Archives (history stays: applications, participants and reports keep it). A draft with no cohorts is removed. */
  async removeProgramme(kitchen, id) {
    const p = await this.#programme(kitchen, id);
    const hasCohorts = await Cohort.exists({ programme_id: p._id, deleted_at: null });
    if (!hasCohorts && p.status === 'draft') await Programme.updateOne({ _id: p._id }, { $set: { deleted_at: new Date() } });
    else await Programme.updateOne({ _id: p._id }, { $set: { status: 'archived' } });
    await activity.record(kitchen, { action: 'programme.archived', target_type: 'programme', target_id: p._id, summary: `Archived programme "${p.title}"` });
    return { id: String(p._id), archived: true };
  }

  /* ---------------- cohorts ---------------- */

  async #cohort(kitchen, id) {
    const c = await Cohort.findOne({ _id: oid(id, 'cohort_id'), vendor_id: kitchen.vendorId, deleted_at: null }).lean();
    if (!c) throw ApiError.notFound('Cohort not found.', 'COHORT_NOT_FOUND');
    return c;
  }

  #parseCohort(body, { partial, current = null }) {
    const out = {};
    const title = text(body.title, 'title', { max: 120 });
    if (title) out.title = title; // left empty: named after its start date (createCohort)
    for (const [field, max] of [['description', 2000], ['instructor', 120], ['location', 200]]) {
      const v = text(body[field], field, { max });
      if (v !== undefined) out[field] = v;
    }
    for (const field of ['start_date', 'end_date', 'applications_open_at', 'applications_close_at']) {
      const v = date(body[field], field);
      if (v !== undefined) out[field] = v;
    }
    if (body.capacity === null || body.capacity === '') {
      out.capacity = null; // no limit on places
    } else if (body.capacity !== undefined) {
      const n = Number(body.capacity);
      if (!Number.isInteger(n) || n < 1 || n > 10000) throw ApiError.badRequest('capacity must be a whole number from 1 to 10000.', { capacity: 'expected 1-10000' });
      if (current && n < (current.enrolled_count || 0)) {
        throw ApiError.conflict(`${current.enrolled_count} people are already enrolled: the capacity can't go below that.`, 'CAPACITY_BELOW_ENROLLED');
      }
      out.capacity = n;
    }
    const fee = money(body.fee_rwf, 'fee_rwf');
    if (fee !== undefined) out.fee_rwf = fee;
    if (body.status !== undefined) {
      if (!COHORT_STATUSES.includes(body.status)) throw ApiError.badRequest('That is not a cohort status.', { status: `expected one of: ${COHORT_STATUSES.join(', ')}` });
      out.status = body.status;
    }
    const merged = { ...(current || {}), ...out };
    if (merged.start_date && merged.end_date && merged.end_date < merged.start_date) throw ApiError.badRequest('The end date is before the start date.', { end_date: 'before start_date' });
    if (merged.applications_open_at && merged.applications_close_at && merged.applications_close_at <= merged.applications_open_at) {
      throw ApiError.badRequest('Applications must close after they open.', { applications_close_at: 'before applications_open_at' });
    }
    return out;
  }

  /** The kitchen's "one running cohort per programme" option. */
  async #assertSingleActive(kitchen, programmeId, status, exceptId = null) {
    if (!LIVE_COHORT.includes(status)) return;
    const settings = await moduleService.settingsFor(kitchen.vendorId, 'programmes');
    if (!settings.one_active_cohort) return;
    const other = await Cohort.findOne({ programme_id: programmeId, deleted_at: null, status: { $in: LIVE_COHORT }, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).lean();
    if (other) throw ApiError.conflict(`"${other.title}" is already running or taking applications. Your settings allow one at a time per programme.`, 'COHORT_ALREADY_ACTIVE');
  }

  async #applicationCounts(cohortIds) {
    const rows = await ProgrammeApplication.aggregate([
      { $match: { cohort_id: { $in: cohortIds } } },
      { $group: { _id: { c: '$cohort_id', s: '$status' }, n: { $sum: 1 } } },
    ]);
    const out = new Map();
    for (const r of rows) {
      const key = String(r._id.c);
      if (!out.has(key)) out.set(key, { total: 0 });
      out.get(key)[r._id.s] = r.n;
      out.get(key).total += r.n;
    }
    return out;
  }

  async listCohorts(kitchen, query = {}) {
    const filter = { vendor_id: kitchen.vendorId, deleted_at: null };
    if (query.programme_id) filter.programme_id = oid(query.programme_id, 'programme_id');
    if (query.status) filter.status = String(query.status);
    const cohorts = await Cohort.find(filter).sort({ start_date: -1, created_at: -1 }).limit(500).lean();
    const programmes = new Map((await Programme.find({ _id: { $in: [...new Set(cohorts.map((c) => String(c.programme_id)))] } }).lean()).map((p) => [String(p._id), p]));
    const counts = await this.#applicationCounts(cohorts.map((c) => c._id));
    return { cohorts: cohorts.map((c) => serializeCohort(c, { programme: programmes.get(String(c.programme_id)), counts: counts.get(String(c._id)) || { total: 0 } })) };
  }

  async getCohort(kitchen, id) {
    const c = await this.#cohort(kitchen, id);
    const programme = await Programme.findById(c.programme_id).lean();
    const counts = await this.#applicationCounts([c._id]);
    return serializeCohort(c, { programme, counts: counts.get(String(c._id)) || { total: 0 } });
  }

  async createCohort(kitchen, body = {}) {
    const programme = await this.#programme(kitchen, body.programme_id);
    const data = this.#parseCohort(body, { partial: false });
    if (!data.title) {
      const n = await Cohort.countDocuments({ programme_id: programme._id });
      data.title = data.start_date ? `Starting ${localDate(data.start_date)}` : `Cohort ${n + 1}`;
    }
    await this.#assertSingleActive(kitchen, programme._id, data.status || 'draft');
    const c = await Cohort.create({ ...data, vendor_id: kitchen.vendorId, programme_id: programme._id });
    await activity.record(kitchen, { action: 'cohort.created', target_type: 'cohort', target_id: c._id, summary: `Created cohort "${c.title}" of ${programme.title}` });
    return this.getCohort(kitchen, c._id);
  }

  async updateCohort(kitchen, id, body = {}) {
    const c = await this.#cohort(kitchen, id);
    const data = this.#parseCohort(body, { partial: true, current: c });
    if (data.status && data.status !== c.status) await this.#assertSingleActive(kitchen, c.programme_id, data.status, c._id);
    // Capacity moves only while it stays at or above the seats taken (checked atomically).
    const filter = { _id: c._id, ...(data.capacity != null ? { enrolled_count: { $lte: data.capacity } } : {}) };
    const saved = await Cohort.findOneAndUpdate(filter, { $set: data }, { returnDocument: 'after' }).lean();
    if (!saved) throw ApiError.conflict('More people are enrolled than that capacity. Refresh and try again.', 'CAPACITY_BELOW_ENROLLED');
    await activity.record(kitchen, { action: 'cohort.updated', target_type: 'cohort', target_id: c._id, summary: `Updated cohort "${saved.title}"`, details: data });
    // Participants hear about new dates, a different place or a cancellation.
    const moved = ['start_date', 'end_date', 'location'].filter((f) => data[f] !== undefined && String(data[f] || '') !== String(c[f] || ''));
    const cancelled = data.status === 'cancelled' && c.status !== 'cancelled';
    if (moved.length || cancelled) {
      const people = await Participant.find({ cohort_id: c._id, status: { $in: ['enrolled', 'in_progress'] } }).lean();
      const name = await vendorName(kitchen.vendorId);
      const body2 = cancelled
        ? `${name} cancelled "${saved.title}". They will contact you about next steps.`
        : `${name} changed "${saved.title}": ${saved.start_date ? `starts ${localDate(saved.start_date)}` : ''}${saved.end_date ? `, ends ${localDate(saved.end_date)}` : ''}${saved.location ? `, at ${saved.location}` : ''}.`;
      await Promise.all(people.map((p) => tellPerson(p, { title: cancelled ? 'Cohort cancelled' : 'Schedule change', body: body2 })));
    }
    return this.getCohort(kitchen, c._id);
  }

  /** Removes a cohort nobody is enrolled in; otherwise cancel it instead (history stays). */
  async removeCohort(kitchen, id) {
    const c = await this.#cohort(kitchen, id);
    if ((c.enrolled_count || 0) > 0 || (await ProgrammeApplication.exists({ cohort_id: c._id }))) {
      throw ApiError.conflict('This cohort has applications or participants. Cancel it instead, so their history stays.', 'COHORT_IN_USE');
    }
    await Cohort.updateOne({ _id: c._id }, { $set: { deleted_at: new Date() } });
    await activity.record(kitchen, { action: 'cohort.deleted', target_type: 'cohort', target_id: c._id, summary: `Deleted cohort "${c.title}"` });
    return { id: String(c._id), deleted: true };
  }

  /* ---------------- applications ---------------- */

  async listApplications(kitchen, query = {}) {
    const { limit, page, offset } = parsePagination(query, { defaultLimit: 25, maxLimit: 100 });
    const filter = { vendor_id: kitchen.vendorId };
    if (query.cohort_id) filter.cohort_id = oid(query.cohort_id, 'cohort_id');
    if (query.programme_id) filter.programme_id = oid(query.programme_id, 'programme_id');
    if (query.status) filter.status = String(query.status);
    if (query.search) {
      const re = { $regex: String(query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 60), $options: 'i' };
      filter.$or = [{ full_name: re }, { email: re }, { phone: re }, { reference: re }];
    }
    const [rows, total] = await Promise.all([
      ProgrammeApplication.find(filter).sort({ created_at: -1 }).skip(offset).limit(limit).lean(),
      ProgrammeApplication.countDocuments(filter),
    ]);
    const [cohorts, programmes] = await Promise.all([
      Cohort.find({ _id: { $in: rows.map((r) => r.cohort_id) } }).lean(),
      Programme.find({ _id: { $in: rows.map((r) => r.programme_id) } }).lean(),
    ]);
    const cm = new Map(cohorts.map((c) => [String(c._id), c]));
    const pm = new Map(programmes.map((p) => [String(p._id), p]));
    return {
      applications: rows.map((a) => serializeApplication(a, { cohort: cm.get(String(a.cohort_id)), programme: pm.get(String(a.programme_id)) })),
      meta: { page, limit, total },
    };
  }

  async #application(kitchen, id) {
    const a = await ProgrammeApplication.findOne({ _id: oid(id, 'application_id'), vendor_id: kitchen.vendorId }).lean();
    if (!a) throw ApiError.notFound('Application not found.', 'APPLICATION_NOT_FOUND');
    return a;
  }

  async getApplication(kitchen, id) {
    const a = await this.#application(kitchen, id);
    const [cohort, programme] = await Promise.all([Cohort.findById(a.cohort_id).lean(), Programme.findById(a.programme_id).lean()]);
    return serializeApplication(a, { cohort, programme });
  }

  /**
   * Approve, reject, waitlist or put under review. An approval takes a seat
   * atomically (never above capacity) and creates the participant; a full
   * cohort refuses with COHORT_FULL so staff can waitlist instead.
   */
  async decide(kitchen, id, body = {}) {
    const a = await this.#application(kitchen, id);
    const next = String(body.status || '');
    if (!(DECISIONS[a.status] || []).includes(next)) {
      throw ApiError.conflict(`An application that is ${STATUS_LABEL[a.status].toLowerCase()} can't become ${(STATUS_LABEL[next] || next).toLowerCase()}.`, 'INVALID_APPLICATION_TRANSITION');
    }
    const note = text(body.note, 'note', { max: 500 }) || '';
    const cohort = await Cohort.findById(a.cohort_id).lean();
    const programme = await Programme.findById(a.programme_id).lean();
    let participant = null;
    if (next === 'approved') {
      if (['cancelled', 'completed'].includes(cohort.status)) throw ApiError.conflict('This cohort is closed.', 'COHORT_CLOSED');
      const seat = await Cohort.findOneAndUpdate(
        { _id: cohort._id, $or: [{ capacity: null }, { $expr: { $lt: ['$enrolled_count', '$capacity'] } }] },
        { $inc: { enrolled_count: 1 } },
        { returnDocument: 'after' }
      ).lean();
      if (!seat) throw ApiError.conflict(`"${cohort.title}" is full (${cohort.capacity} places). Waitlist this applicant or raise the capacity.`, 'COHORT_FULL');
      const moved = await ProgrammeApplication.findOneAndUpdate(
        { _id: a._id, status: a.status },
        { $set: { status: 'approved', staff_notes: note || a.staff_notes }, $push: { history: { status: 'approved', at: new Date(), by: kitchen.actor, note } } },
        { returnDocument: 'after' }
      ).lean();
      if (!moved) {
        await Cohort.updateOne({ _id: cohort._id, enrolled_count: { $gt: 0 } }, { $inc: { enrolled_count: -1 } });
        throw ApiError.conflict('Someone else just decided this application. Refresh and try again.', 'APPLICATION_CHANGED');
      }
      try {
        participant = await Participant.create({
          vendor_id: a.vendor_id,
          programme_id: a.programme_id,
          cohort_id: a.cohort_id,
          application_id: a._id,
          customer_id: a.customer_id,
          full_name: a.full_name,
          email: a.email,
          phone: a.phone,
          location: a.location,
          fee_rwf: cohort.fee_rwf ?? programme?.price_rwf ?? 0,
          history: [{ status: 'enrolled', at: new Date(), by: kitchen.actor, note: 'Application approved' }],
        });
      } catch (error) {
        if (error.code !== 11000) throw error;
        participant = await Participant.findOne({ application_id: a._id }).lean();
      }
      await ProgrammeApplication.updateOne({ _id: a._id }, { $set: { participant_id: participant._id } });
      // The fee is a bill at the till, paid and refunded like any other.
      if (participant.fee_rwf > 0 && !participant.invoice_id) {
        const bill = await invoiceService.createProgrammeInvoice({
          vendorId: a.vendor_id,
          customerName: a.full_name,
          description: `${programme?.title || 'Programme'} – ${cohort.title}`,
          amountRwf: participant.fee_rwf,
          participantId: participant._id,
          actor: kitchen.actor,
        });
        await Participant.updateOne({ _id: participant._id }, { $set: { invoice_id: bill._id } });
        participant = await Participant.findById(participant._id).lean();
      }
    } else {
      const moved = await ProgrammeApplication.findOneAndUpdate(
        { _id: a._id, status: a.status },
        { $set: { status: next, ...(note ? { staff_notes: note } : {}) }, $push: { history: { status: next, at: new Date(), by: kitchen.actor, note } } },
        { returnDocument: 'after' }
      ).lean();
      if (!moved) throw ApiError.conflict('Someone else just decided this application. Refresh and try again.', 'APPLICATION_CHANGED');
    }
    await activity.record(kitchen, { action: `application.${next}`, target_type: 'application', target_id: a._id, summary: `${STATUS_LABEL[next]}: ${a.full_name} for ${cohort.title}` });
    const name = await vendorName(kitchen.vendorId);
    const message = {
      approved: `${name} approved your application to "${programme?.title} – ${cohort.title}". They will send you the start details.`,
      rejected: `${name} could not offer you a place in "${programme?.title} – ${cohort.title}" this time. Thank you for applying.`,
      waitlisted: `${name} put you on the waiting list for "${programme?.title} – ${cohort.title}". You will hear if a place opens.`,
      under_review: null,
    }[next];
    if (message) await tellPerson(a, { title: `Application ${STATUS_LABEL[next].toLowerCase()}`, body: `${message} Reference ${a.reference}.` });
    const result = await this.getApplication(kitchen, a._id);
    return { ...result, participant: participant ? serializeParticipant(participant.toObject ? participant.toObject() : participant, { cohort, programme }) : null };
  }

  /* ---------------- participants ---------------- */

  async listParticipants(kitchen, query = {}) {
    const { limit, page, offset } = parsePagination(query, { defaultLimit: 50, maxLimit: 200 });
    const filter = { vendor_id: kitchen.vendorId };
    if (query.cohort_id) filter.cohort_id = oid(query.cohort_id, 'cohort_id');
    if (query.programme_id) filter.programme_id = oid(query.programme_id, 'programme_id');
    if (query.status) filter.status = String(query.status);
    if (query.search) {
      const re = { $regex: String(query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 60), $options: 'i' };
      filter.$or = [{ full_name: re }, { email: re }, { phone: re }];
    }
    const [rows, total] = await Promise.all([
      Participant.find(filter).sort({ enrolled_at: -1 }).skip(offset).limit(limit).lean(),
      Participant.countDocuments(filter),
    ]);
    const [cohorts, programmes] = await Promise.all([
      Cohort.find({ _id: { $in: rows.map((r) => r.cohort_id) } }).lean(),
      Programme.find({ _id: { $in: rows.map((r) => r.programme_id) } }).lean(),
    ]);
    const cm = new Map(cohorts.map((c) => [String(c._id), c]));
    const pm = new Map(programmes.map((p) => [String(p._id), p]));
    return { participants: rows.map((p) => serializeParticipant(p, { cohort: cm.get(String(p.cohort_id)), programme: pm.get(String(p.programme_id)) })), meta: { page, limit, total } };
  }

  async #participant(kitchen, id) {
    const p = await Participant.findOne({ _id: oid(id, 'participant_id'), vendor_id: kitchen.vendorId }).lean();
    if (!p) throw ApiError.notFound('Participant not found.', 'PARTICIPANT_NOT_FOUND');
    return p;
  }

  async getParticipant(kitchen, id) {
    const p = await this.#participant(kitchen, id);
    const [cohort, programme, attendance] = await Promise.all([
      Cohort.findById(p.cohort_id).lean(),
      Programme.findById(p.programme_id).lean(),
      ParticipantAttendance.find({ participant_id: p._id }).sort({ date: 1 }).lean(),
    ]);
    // Their other enrolments with this kitchen (same phone or email).
    const same = [p.phone && { phone: p.phone }, p.email && { email: p.email }].filter(Boolean);
    const others = same.length ? await Participant.find({ vendor_id: kitchen.vendorId, _id: { $ne: p._id }, $or: same }).sort({ enrolled_at: -1 }).lean() : [];
    const otherCohorts = new Map((await Cohort.find({ _id: { $in: others.map((o) => o.cohort_id) } }).lean()).map((c) => [String(c._id), c]));
    const counts = attendance.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] || 0) + 1 }), {});
    return {
      ...serializeParticipant(p, { cohort, programme }),
      attendance: attendance.map((r) => ({ date: r.date, status: r.status, note: r.note, recorded_by: r.recorded_by?.name || '', edits: (r.edits || []).map((e) => ({ from: e.from, to: e.to, reason: e.reason, by: e.by?.name || '', at: e.at })) })),
      attendance_summary: { present: counts.present || 0, late: counts.late || 0, absent: counts.absent || 0, excused: counts.excused || 0, sessions: attendance.length },
      other_enrolments: others.map((o) => ({ id: String(o._id), cohort_title: otherCohorts.get(String(o.cohort_id))?.title || '', status: o.status, status_label: STATUS_LABEL[o.status], enrolled_at: o.enrolled_at })),
    };
  }

  /**
   * Progress, completion, withdrawal, certificate, fee. Withdrawing frees
   * the seat (once); completing records the date and, if asked, a certificate.
   */
  async updateParticipant(kitchen, id, body = {}) {
    const p = await this.#participant(kitchen, id);
    const set = {};
    const push = [];
    let feeChanged = false;
    const note = text(body.note, 'note', { max: 500 }) || '';
    if (body.progress_percent !== undefined) {
      const n = Number(body.progress_percent);
      if (!Number.isInteger(n) || n < 0 || n > 100) throw ApiError.badRequest('progress_percent must be 0-100.', { progress_percent: 'expected 0-100' });
      set.progress_percent = n;
    }
    const progressNote = text(body.progress_note, 'progress_note', { max: 1000 });
    if (progressNote !== undefined) set.progress_note = progressNote;
    if (body.fee_rwf !== undefined) {
      const fee = money(body.fee_rwf, 'fee_rwf', { nullable: false });
      if (fee < (p.amount_paid_rwf || 0)) throw ApiError.badRequest('The fee cannot be less than what was already paid.', { fee_rwf: `at least ${p.amount_paid_rwf}` });
      set.fee_rwf = fee;
      feeChanged = fee !== (p.fee_rwf || 0);
    }
    let status = null;
    if (body.status !== undefined && body.status !== p.status) {
      const allowed = { enrolled: ['in_progress', 'completed', 'withdrawn'], in_progress: ['completed', 'withdrawn', 'enrolled'], completed: ['in_progress'], withdrawn: [] }[p.status] || [];
      if (!allowed.includes(body.status)) throw ApiError.conflict(`A participant who is ${STATUS_LABEL[p.status].toLowerCase()} can't become ${(STATUS_LABEL[body.status] || body.status).toLowerCase()}.`, 'INVALID_PARTICIPANT_TRANSITION');
      status = body.status;
      set.status = status;
      if (status === 'completed') {
        set.completed_at = date(body.completed_at, 'completed_at') || new Date();
        set.progress_percent = 100;
      }
      if (p.status === 'completed' && status !== 'completed') set.completed_at = null;
      if (status === 'withdrawn') set.withdrawn_at = new Date();
      push.push({ status, at: new Date(), by: kitchen.actor, note });
    }
    if (body.issue_certificate === true) {
      if ((status || p.status) !== 'completed') throw ApiError.conflict('Issue a certificate once the participant has completed.', 'NOT_COMPLETED');
      if (!p.certificate?.issued) {
        set.certificate = {
          issued: true,
          number: `CERT-${new Date().getFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
          issued_at: new Date(),
          title: text(body.certificate_title, 'certificate_title', { max: 120 }) || '',
        };
      }
    }
    if (body.revoke_certificate === true) set.certificate = { issued: false, number: '', issued_at: null, title: '' };
    const saved = await Participant.findOneAndUpdate(
      { _id: p._id, status: p.status },
      { $set: set, ...(push.length ? { $push: { history: { $each: push } } } : {}) },
      { returnDocument: 'after' }
    ).lean();
    if (!saved) throw ApiError.conflict('Someone else just changed this participant. Refresh and try again.', 'PARTICIPANT_CHANGED');
    // A withdrawn participant frees their seat (exactly once: the status guard above).
    if (status === 'withdrawn' && SEATED.includes(p.status)) await Cohort.updateOne({ _id: p.cohort_id, enrolled_count: { $gt: 0 } }, { $inc: { enrolled_count: -1 } });
    // A withdrawn participant's unpaid bill is voided (anything paid stays, to refund at the till).
    if (status === 'withdrawn' && p.invoice_id) await invoiceService.voidProgrammeInvoice(p.invoice_id, 'Participant withdrew');
    // The fee changed: its bill follows (or one is opened when there was none).
    if (feeChanged) {
      if (p.invoice_id) await invoiceService.setProgrammeFee(p.invoice_id, saved.fee_rwf);
      else if (saved.fee_rwf > 0) {
        const [cohort, programme] = await Promise.all([Cohort.findById(p.cohort_id).lean(), Programme.findById(p.programme_id).lean()]);
        const bill = await invoiceService.createProgrammeInvoice({ vendorId: p.vendor_id, customerName: p.full_name, description: `${programme?.title || 'Programme'} – ${cohort?.title || ''}`, amountRwf: saved.fee_rwf, participantId: p._id, actor: kitchen.actor });
        await Participant.updateOne({ _id: p._id }, { $set: { invoice_id: bill._id } });
      }
    }
    if (status) {
      await activity.record(kitchen, { action: `participant.${status}`, target_type: 'participant', target_id: p._id, summary: `${p.full_name}: ${STATUS_LABEL[status]}` });
      if (status === 'completed') {
        const [cohort, programme] = await Promise.all([Cohort.findById(p.cohort_id).lean(), Programme.findById(p.programme_id).lean()]);
        await tellPerson(p, { title: 'Programme completed', body: `Congratulations! You completed "${programme?.title} – ${cohort?.title}" at ${await vendorName(kitchen.vendorId)}.` });
      }
    }
    return this.getParticipant(kitchen, p._id);
  }

  /** A programme bill was paid or refunded at the till: the participant or application follows it. */
  async syncFromInvoice(invoice) {
    const set = { amount_paid_rwf: invoice.amount_paid_rwf || 0 };
    if (invoice.programme_participant_id) await Participant.updateOne({ _id: invoice.programme_participant_id }, { $set: { ...set, refunded_rwf: invoice.refunded_rwf || 0 } });
    if (invoice.programme_application_id) await ProgrammeApplication.updateOne({ _id: invoice.programme_application_id }, { $set: set });
  }

  /* ---------------- attendance ---------------- */

  /** GET attendance of one cohort on one day: every participant, with their mark (or none yet). */
  async cohortAttendance(kitchen, cohortId, query = {}) {
    const cohort = await this.#cohort(kitchen, cohortId);
    const day = query.date && /^\d{4}-\d{2}-\d{2}$/.test(String(query.date)) ? String(query.date) : todayLocal();
    const [people, marks, days] = await Promise.all([
      Participant.find({ cohort_id: cohort._id, status: { $in: ['enrolled', 'in_progress', 'completed'] } }).sort({ full_name: 1 }).lean(),
      ParticipantAttendance.find({ cohort_id: cohort._id, date: day }).lean(),
      ParticipantAttendance.distinct('date', { cohort_id: cohort._id }),
    ]);
    const byPerson = new Map(marks.map((m) => [String(m.participant_id), m]));
    return {
      cohort: { id: String(cohort._id), title: cohort.title },
      date: day,
      recorded_dates: days.sort().reverse(),
      rows: people.map((p) => {
        const m = byPerson.get(String(p._id));
        return { participant_id: String(p._id), full_name: p.full_name, status: m?.status || null, note: m?.note || '', recorded_by: m?.recorded_by?.name || '', edited: Boolean(m?.edits?.length) };
      }),
    };
  }

  /** Records a day's attendance. A change to an existing mark needs a reason and is kept in its edits. */
  async recordAttendance(kitchen, cohortId, body = {}) {
    const cohort = await this.#cohort(kitchen, cohortId);
    const day = String(body.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw ApiError.badRequest('date must be YYYY-MM-DD.', { date: 'expected YYYY-MM-DD' });
    if (day > todayLocal()) throw ApiError.badRequest('Attendance cannot be recorded for a future day.', { date: 'in the future' });
    if (!Array.isArray(body.entries) || !body.entries.length || body.entries.length > 1000) throw ApiError.badRequest('entries must be a non-empty list.', { entries: 'expected a list' });
    const reason = text(body.reason, 'reason', { max: 300 }) || '';
    const ids = body.entries.map((e, i) => oid(e?.participant_id, `entries[${i}].participant_id`));
    const people = new Map((await Participant.find({ _id: { $in: ids }, cohort_id: cohort._id }).lean()).map((p) => [String(p._id), p]));
    let changed = 0;
    for (const [i, entry] of body.entries.entries()) {
      const person = people.get(String(ids[i]));
      if (!person) throw ApiError.badRequest('A participant is not in this cohort.', { [`entries[${i}].participant_id`]: 'not in this cohort' });
      if (!['present', 'late', 'absent', 'excused'].includes(entry.status)) throw ApiError.badRequest('status must be present, late, absent or excused.', { [`entries[${i}].status`]: 'invalid' });
      const note = text(entry.note, `entries[${i}].note`, { max: 300 }) || '';
      const existing = await ParticipantAttendance.findOne({ participant_id: person._id, date: day }).lean();
      if (!existing) {
        try {
          await ParticipantAttendance.create({ vendor_id: kitchen.vendorId, cohort_id: cohort._id, participant_id: person._id, date: day, status: entry.status, note, recorded_by: kitchen.actor });
          changed += 1;
          continue;
        } catch (error) {
          if (error.code !== 11000) throw error; // recorded at the same moment: treat as an edit below
        }
      }
      const current = existing || (await ParticipantAttendance.findOne({ participant_id: person._id, date: day }).lean());
      if (current.status === entry.status && current.note === note) continue;
      if (!reason) throw ApiError.badRequest(`Say why you are changing ${person.full_name}'s attendance.`, { reason: 'required when changing a recorded day' });
      await ParticipantAttendance.updateOne(
        { _id: current._id },
        { $set: { status: entry.status, note }, $push: { edits: { from: current.status, to: entry.status, note, reason, by: kitchen.actor, at: new Date() } } }
      );
      changed += 1;
    }
    if (changed) await activity.record(kitchen, { action: 'programme.attendance', target_type: 'cohort', target_id: cohort._id, summary: `Attendance for ${cohort.title} on ${day} (${changed} change${changed === 1 ? '' : 's'})`, details: reason ? { reason } : {} });
    // First attendance marks the participants as in progress.
    await Participant.updateMany({ cohort_id: cohort._id, status: 'enrolled', _id: { $in: ids } }, { $set: { status: 'in_progress' }, $push: { history: { status: 'in_progress', at: new Date(), by: kitchen.actor, note: 'Attendance recorded' } } });
    return this.cohortAttendance(kitchen, cohort._id, { date: day });
  }

  /** Reminds enrolled participants of a cohort starting within two days (each cohort once). */
  async sendStartReminders(now = new Date()) {
    const soon = new Date(now.getTime() + 2 * 86400000);
    const cohorts = await Cohort.find({ deleted_at: null, start_reminder_sent_at: null, status: { $nin: ['cancelled', 'completed', 'draft'] }, start_date: { $gte: now, $lte: soon } }).lean();
    for (const c of cohorts) {
      if (!(await moduleService.isActive(c.vendor_id, 'programmes'))) continue;
      const claimed = await Cohort.findOneAndUpdate({ _id: c._id, start_reminder_sent_at: null }, { $set: { start_reminder_sent_at: now } });
      if (!claimed) continue;
      const people = await Participant.find({ cohort_id: c._id, status: { $in: ['enrolled', 'in_progress'] } }).lean();
      const name = await vendorName(c.vendor_id);
      await Promise.all(people.map((p) => tellPerson(p, { title: 'Starting soon', body: `"${c.title}" at ${name} starts on ${localDate(c.start_date)}${c.location ? ` at ${c.location}` : ''}.` })));
    }
    return cohorts.length;
  }

  startReminders() {
    if (this.timer) return;
    this.timer = setInterval(() => this.sendStartReminders().catch((e) => console.error('[programmes] reminders failed:', e.message)), 60 * 60 * 1000);
    this.timer.unref?.();
  }

  /* ---------------- public (customers and visitors) ---------------- */

  async publicList(vendorId) {
    await moduleService.assertActive(vendorId, 'programmes', { audience: 'public' });
    const programmes = await Programme.find({ vendor_id: vendorId, status: 'published', deleted_at: null }).sort({ created_at: -1 }).lean();
    const cohorts = await Cohort.find({ programme_id: { $in: programmes.map((p) => p._id) }, deleted_at: null, status: { $nin: ['draft', 'cancelled'] } }).sort({ start_date: 1 }).lean();
    return {
      programmes: programmes.map((p) => {
        const mine = cohorts.filter((c) => String(c.programme_id) === String(p._id) && c.status !== 'completed');
        const { questions, ...rest } = serializeProgramme(p, { cohorts: mine });
        // No dates yet: people still apply, to the programme's next intake.
        const openIntake = !mine.some((c) => !['cancelled', 'completed'].includes(c.status));
        return { ...rest, questions, open_intake: openIntake, cohorts: mine.map((c) => serializeCohort(c, { programme: p })) };
      }),
    };
  }

  async publicGet(vendorId, programmeId) {
    const list = await this.publicList(vendorId);
    const found = list.programmes.find((p) => p.id === String(programmeId));
    if (!found) throw ApiError.notFound('Programme not found.', 'PROGRAMME_NOT_FOUND');
    return found;
  }

  /** A visitor or customer applies to a cohort. A full cohort puts them on the waiting list. */
  async apply(vendorId, body = {}, customer = null) {
    await moduleService.assertActive(vendorId, 'programmes', { audience: 'public' });
    const cohort = body.cohort_id ? await Cohort.findOne({ _id: oid(body.cohort_id, 'cohort_id'), vendor_id: vendorId, deleted_at: null }).lean() : await this.#nextIntake(vendorId, body.programme_id);
    const programme = cohort ? await Programme.findOne({ _id: cohort.programme_id, status: 'published', deleted_at: null }).lean() : null;
    if (!cohort || !programme) throw ApiError.notFound('Cohort not found.', 'COHORT_NOT_FOUND');
    if (!acceptingApplications(cohort)) throw ApiError.conflict('This cohort is not taking applications right now.', 'APPLICATIONS_CLOSED');
    const fullName = text(body.full_name, 'full_name', { max: 120, required: true });
    const email = text(body.email, 'email', { max: 160 }) || '';
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw ApiError.badRequest('That email address does not look right.', { email: 'invalid email' });
    let phone = '';
    if (body.phone) phone = normalizePhone(String(body.phone));
    if (!phone && !email) throw ApiError.badRequest('Give a phone number or an email so the kitchen can reach you.', { phone: 'phone or email required' });
    const answers = [];
    for (const q of programme.questions || []) {
      const raw = body.answers?.[q.id];
      const answer = raw === undefined || raw === null ? '' : String(raw).trim().slice(0, q.kind === 'long_text' ? 2000 : 300);
      if (q.required && !answer) throw ApiError.badRequest(`Answer "${q.label}".`, { [`answers.${q.id}`]: 'required' });
      if (answer && q.kind === 'choice' && !q.options.includes(answer)) throw ApiError.badRequest(`Pick one of the options for "${q.label}".`, { [`answers.${q.id}`]: 'not an option' });
      if (answer && q.kind === 'yes_no' && !['yes', 'no'].includes(answer.toLowerCase())) throw ApiError.badRequest(`Answer yes or no to "${q.label}".`, { [`answers.${q.id}`]: 'yes or no' });
      answers.push({ question_id: q.id, label: q.label, answer });
    }
    const same = [phone && { phone }, email && { email: email.toLowerCase() }].filter(Boolean);
    const duplicate = await ProgrammeApplication.findOne({ cohort_id: cohort._id, status: { $in: ['pending', 'under_review', 'approved', 'waitlisted'] }, $or: same }).lean();
    if (duplicate) throw ApiError.conflict(`You already applied to this cohort (reference ${duplicate.reference}).`, 'ALREADY_APPLIED');
    const full = isFull(cohort);
    const status = full ? 'waitlisted' : 'pending';
    const application = await ProgrammeApplication.create({
      vendor_id: vendorId,
      programme_id: programme._id,
      cohort_id: cohort._id,
      reference: `APP-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      customer_id: customer?._id || null,
      full_name: fullName,
      email,
      phone,
      location: text(body.location, 'location', { max: 200 }) || '',
      notes: text(body.notes, 'notes', { max: 2000 }) || '',
      answers,
      status,
      fee_rwf: programme.application_fee_rwf || 0,
      history: [{ status, at: new Date(), by: { type: 'customer', id: customer ? String(customer._id) : null, name: fullName }, note: full ? 'Cohort full: waiting list' : 'Submitted' }],
    });
    // An application fee is a bill at the till like any other.
    if (application.fee_rwf > 0) {
      const bill = await invoiceService.createProgrammeInvoice({ vendorId, customerName: fullName, description: `Application fee: ${programme.title} – ${cohort.title}`, amountRwf: application.fee_rwf, applicationId: application._id });
      await ProgrammeApplication.updateOne({ _id: application._id }, { $set: { invoice_id: bill._id } });
      application.invoice_id = bill._id;
    }
    emit(vendorId, 'programme_applications', {
      title: `New application: ${fullName}`,
      body: `${programme.title} – ${cohort.title}${full ? ' (waiting list: the cohort is full)' : ''}`,
      link: '/vendor-dashboard/programmes?tab=applications',
      permission: 'programmes.applications',
    });
    await tellPerson(application, {
      title: full ? 'Application waitlisted' : 'Application received',
      body: `${await vendorName(vendorId)} received your application to "${programme.title} – ${cohort.title}" (reference ${application.reference}).${full ? ' The cohort is full, so you are on the waiting list.' : ' You will hear once it is reviewed.'}`,
    });
    return serializeApplication(application.toObject(), { cohort, programme });
  }

  /**
   * Applying to a programme without picking a cohort: the one taking
   * applications, or (when the programme has no cohort yet) its "Next intake",
   * opened once with no limit; the kitchen sets its dates later.
   */
  async #nextIntake(vendorId, programmeId) {
    const programme = await Programme.findOne({ _id: oid(programmeId, 'programme_id'), vendor_id: vendorId, status: 'published', deleted_at: null }).lean();
    if (!programme) throw ApiError.notFound('Programme not found.', 'PROGRAMME_NOT_FOUND');
    const cohorts = await Cohort.find({ programme_id: programme._id, deleted_at: null }).sort({ start_date: 1, created_at: 1 }).lean();
    const open = cohorts.find((c) => acceptingApplications(c));
    if (open) return open;
    if (cohorts.some((c) => !['cancelled', 'completed'].includes(c.status))) {
      throw ApiError.conflict('This programme is not taking applications right now.', 'APPLICATIONS_CLOSED');
    }
    return Cohort.findOneAndUpdate(
      { programme_id: programme._id, vendor_id: vendorId, auto_intake: true, deleted_at: null, status: 'applications_open' },
      { $setOnInsert: { title: 'Next intake', capacity: null, status: 'applications_open' } },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ).lean();
  }

  async myApplications(customer) {
    const rows = await ProgrammeApplication.find({ customer_id: customer._id }).sort({ created_at: -1 }).limit(100).lean();
    const [cohorts, programmes, vendors] = await Promise.all([
      Cohort.find({ _id: { $in: rows.map((r) => r.cohort_id) } }).lean(),
      Programme.find({ _id: { $in: rows.map((r) => r.programme_id) } }).lean(),
      Vendor.find({ _id: { $in: rows.map((r) => r.vendor_id) } }).select('name').lean(),
    ]);
    const cm = new Map(cohorts.map((c) => [String(c._id), c]));
    const pm = new Map(programmes.map((p) => [String(p._id), p]));
    const vm = new Map(vendors.map((v) => [String(v._id), v.name]));
    return {
      applications: rows.map((a) => {
        const { staff_notes: _hidden, allowed_next_statuses: _next, ...rest } = serializeApplication(a, { cohort: cm.get(String(a.cohort_id)), programme: pm.get(String(a.programme_id)) });
        return { ...rest, vendor_id: String(a.vendor_id), vendor_name: vm.get(String(a.vendor_id)) || '', can_withdraw: ['pending', 'under_review', 'waitlisted'].includes(a.status) };
      }),
    };
  }

  async withdraw(customer, applicationId) {
    const a = await ProgrammeApplication.findOneAndUpdate(
      { _id: oid(applicationId, 'application_id'), customer_id: customer._id, status: { $in: ['pending', 'under_review', 'waitlisted'] } },
      { $set: { status: 'withdrawn' }, $push: { history: { status: 'withdrawn', at: new Date(), by: { type: 'customer', id: String(customer._id), name: customer.name || '' }, note: 'Withdrawn by the applicant' } } },
      { returnDocument: 'after' }
    ).lean();
    if (!a) throw ApiError.conflict('This application can no longer be withdrawn.', 'CANNOT_WITHDRAW');
    return { id: String(a._id), status: a.status, status_label: STATUS_LABEL[a.status] };
  }
}

module.exports = new ProgrammeService();
Object.assign(module.exports, { acceptingApplications, DECISIONS, STATUS_LABEL, localDate });
