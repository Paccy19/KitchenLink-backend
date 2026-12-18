const { runInBackground } = require('../utils/background');
const ApiError = require('../utils/ApiError');
const parsePagination = require('../utils/pagination');
const { parseObjectId, parseOptionalText } = require('../utils/adminValidators');
const { Vendor, VendorConsentRequest } = require('../models');
const { KINDS, STATUSES } = require('../models/VendorConsentRequest');
const {
  parseVendorType,
  vendorTypeLabel,
  assertSameService,
  nationwideFor,
  legacyNationwideEnabled,
} = require('../config/vendorTypes');
const notificationService = require('./notificationService');
const adminActionLogService = require('./adminActionLogService');
const vendorCategoryService = require('./vendorCategoryService');

/**
 * Changes that only take effect with the kitchen's consent: its vendor type
 * and taking part in nationwide events. An administrator proposes (or
 * invites); the kitchen accepts or rejects; nothing changes before an
 * acceptance. The kitchen can withdraw its nationwide participation at any
 * time. Every step is kept in the request's `events` and, for administrators,
 * in the admin action log.
 *
 * Safety without transactions (MongoDB here runs without a replica set):
 * - one pending request per kitchen and setting (unique partial index);
 * - a request leaves `pending` only through a conditional update, so it is
 *   answered once, and never after it expired;
 * - a type change applies only if the type is still the one the request was
 *   made against; otherwise the request closes as outdated.
 */
const DEFAULT_EXPIRY_DAYS = 14;
const MAX_EXPIRY_DAYS = 30;
const SYSTEM = { type: 'system', id: '', name: 'KitchenLink' };

const adminActor = (admin) => ({ type: 'admin', id: String(admin?._id || ''), name: admin?.name || 'KitchenLink' });
/** The kitchen account, or the kitchen administrator acting for it; taken from the signed-in session only. */
const kitchenActor = (vendor, staff) =>
  staff ? { type: 'staff', id: String(staff._id), name: staff.name || 'Kitchen administrator' } : { type: 'vendor', id: String(vendor._id), name: vendor.owner_name || vendor.name || 'Kitchen' };

const valueLabel = (kind, value) => (kind === 'vendor_type' ? vendorTypeLabel(value) : value ? 'Taking part' : 'Not taking part');
const event = (action, by, note = '') => ({ action, at: new Date(), by, note });

function serialize(request, { forAdmin = false, vendorName = null } = {}) {
  const person = (actor) => (actor ? { type: actor.type, name: actor.name, ...(forAdmin ? { id: actor.id || null } : {}) } : null);
  return {
    id: String(request._id),
    vendor_id: String(request.vendor_id),
    ...(vendorName !== null ? { vendor_name: vendorName } : {}),
    kind: request.kind,
    origin: request.origin || 'admin',
    current_value: request.current_value,
    current_label: valueLabel(request.kind, request.current_value),
    proposed_value: request.proposed_value,
    proposed_label: valueLabel(request.kind, request.proposed_value),
    reason: request.reason || '',
    requested_by: person(request.requested_by),
    created_at: request.created_at,
    expires_at: request.expires_at || null,
    status: request.status,
    closed_reason: request.closed_reason || null,
    responded_at: request.responded_at || null,
    responded_by: person(request.responded_by),
    response_note: request.response_note || '',
    result: request.status === 'pending' ? null : { from: request.result?.from ?? null, to: request.result?.to ?? null },
    events: (request.events || []).map((e) => ({ action: e.action, at: e.at, by: person(e.by), note: e.note || '' })),
  };
}

function parseKind(raw) {
  if (!KINDS.includes(raw)) throw ApiError.badRequest('kind must be vendor_type or nationwide.', { kind: `expected one of: ${KINDS.join(', ')}` });
  return raw;
}

function parseExpiryDays(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_EXPIRY_DAYS;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS) {
    throw ApiError.badRequest(`expires_in_days must be a whole number from 1 to ${MAX_EXPIRY_DAYS}.`, { expires_in_days: `expected 1–${MAX_EXPIRY_DAYS}` });
  }
  return days;
}

const closedError = (request) => {
  if (request.status === 'expired' && request.closed_reason === 'outdated') {
    return ApiError.conflict('This request no longer applies: the setting changed since it was made.', 'CONSENT_REQUEST_OUTDATED');
  }
  if (request.status === 'expired') return ApiError.conflict('This request has expired. Ask KitchenLink to send a new one if you still want it.', 'CONSENT_REQUEST_EXPIRED');
  return ApiError.conflict(`This request was already ${request.status}.`, 'CONSENT_REQUEST_CLOSED');
};

class VendorConsentService {
  /** Pending requests past their time limit become expired (lazily, before any read or answer). */
  async #expireStale(filter = {}) {
    const now = new Date();
    await VendorConsentRequest.updateMany(
      { ...filter, status: 'pending', expires_at: { $ne: null, $lte: now } },
      { $set: { status: 'expired', closed_reason: 'time_limit', 'result.from': null, 'result.to': null }, $push: { events: event('expired', SYSTEM) } }
    );
  }

  /** Closes a kitchen's pending requests of one kind that no longer apply (the setting changed another way). */
  async closeOutdated(vendorId, kind, note = '') {
    await VendorConsentRequest.updateMany(
      { vendor_id: vendorId, kind, status: 'pending' },
      { $set: { status: 'expired', closed_reason: 'outdated' }, $push: { events: event('outdated', SYSTEM, note) } }
    );
  }

  /**
   * Records the kitchen's nationwide consent status from the old rule when none
   * is recorded yet (see scripts/recordNationwideConsent.js), so that a type
   * change can no longer switch nationwide on or off by itself.
   */
  async recordConsentIfMissing(vendor) {
    if (vendor?.nationwide?.consent?.status) return;
    const status = legacyNationwideEnabled(vendor) ? 'legacy_unconfirmed' : 'not_given';
    await Vendor.updateOne(
      { _id: vendor._id, $or: [{ 'nationwide.consent.status': null }, { 'nationwide.consent.status': { $exists: false } }] },
      { $set: { 'nationwide.consent.status': status, 'nationwide.consent.at': new Date(), 'nationwide.consent.by': { type: 'system', id: null, name: 'Recorded from the setting before consent' } } }
    );
  }

  /* ----------------------------- administrators ----------------------------- */

  /**
   * POST /admin/vendors/:vendorId/consent-requests
   * { kind: vendor_type | nationwide, proposed_value, reason?, expires_in_days? }.
   * Changes nothing on the kitchen: it is asked, and only its acceptance applies.
   */
  async propose(admin, vendorId, body = {}, req) {
    parseObjectId(vendorId, 'vendor_id');
    const vendor = await Vendor.findOne({ _id: vendorId, deleted_at: null }).lean();
    if (!vendor) throw ApiError.notFound('Vendor not found.', 'VENDOR_NOT_FOUND');
    const kind = parseKind(body.kind);
    const reason = parseOptionalText(body.reason, { field: 'reason', max: 300 }) || '';
    const days = parseExpiryDays(body.expires_in_days);

    let current;
    let proposed;
    if (kind === 'vendor_type') {
      proposed = parseVendorType(body.proposed_value);
      current = vendor.vendor_type;
      if (proposed === current) throw ApiError.badRequest('That is already this kitchen’s type.', { proposed_value: 'choose a different type' });
      assertSameService(current, proposed);
      if (vendor.vendor_type_request?.vendor_type) {
        throw ApiError.conflict(
          `This kitchen asked to become ${vendorTypeLabel(vendor.vendor_type_request.vendor_type)}. Approve or decline its request first.`,
          'TYPE_REQUEST_PENDING'
        );
      }
    } else {
      if (body.proposed_value !== true) {
        throw ApiError.badRequest('A nationwide invitation proposes true (taking part). Kitchens leave by withdrawing themselves.', { proposed_value: 'expected true' });
      }
      const state = nationwideFor(vendor);
      if (state.consent.status === 'opted_in') throw ApiError.conflict('This kitchen already agreed to take part in nationwide events.', 'ALREADY_OPTED_IN');
      current = state.enabled;
      proposed = true;
    }

    await this.#expireStale({ vendor_id: vendor._id, kind });
    const by = adminActor(admin);
    let request;
    try {
      request = await VendorConsentRequest.create({
        vendor_id: vendor._id,
        kind,
        origin: 'admin',
        current_value: current,
        proposed_value: proposed,
        reason,
        requested_by: by,
        expires_at: new Date(Date.now() + days * 24 * 60 * 60 * 1000),
        status: 'pending',
        events: [event('requested', by, reason)],
      });
    } catch (error) {
      if (error?.code === 11000) {
        throw ApiError.conflict('This kitchen already has an open request for this setting. Wait for its answer or withdraw it first.', 'CONSENT_REQUEST_PENDING');
      }
      throw error;
    }

    const because = reason ? ` Reason: “${reason}”.` : '';
    const confirm = kind === 'nationwide' && current === true;
    runInBackground(
      'vendorConsentService: notifyVendor',
      notificationService.notifyVendor(vendor._id, {
        type: 'account_update',
        title: kind === 'vendor_type' ? 'KitchenLink proposes a new kitchen type' : confirm ? 'Please confirm nationwide events' : 'Invitation: nationwide events',
        body:
          kind === 'vendor_type'
            ? `KitchenLink would like to list you as ${vendorTypeLabel(proposed)} instead of ${vendorTypeLabel(current)}.${because} Nothing changes unless you accept. Accept or reject it in Settings → Kitchen type.`
            : confirm
              ? `Your kitchen takes orders from anywhere in Rwanda, but you never confirmed it.${because} It is optional: confirm to keep it, or decline to stop. Answer in Big events.`
              : `KitchenLink invites you to take orders from anywhere in Rwanda for events.${because} Taking part is optional and only starts if you accept. Answer in Big events.`,
        link: kind === 'vendor_type' ? '/vendor-dashboard/profile/type' : '/vendor-dashboard/big-events',
        data: { consent_request_id: String(request._id), kind },
      })
    );
    await adminActionLogService.record(
      admin,
      {
        action: kind === 'vendor_type' ? 'vendor.type_change_proposed' : 'vendor.nationwide_invited',
        target_type: 'vendor',
        target_id: vendor._id,
        target_label: vendor.name,
        metadata: { consent_request_id: String(request._id), from: current, to: proposed, reason },
      },
      req
    );
    return { request: serialize(request.toObject(), { forAdmin: true }) };
  }

  /** POST /admin/consent-requests/:id/withdraw: the administrator takes back a pending request. */
  async withdraw(admin, requestId, body = {}, req) {
    parseObjectId(requestId, 'request_id');
    await this.#expireStale({ _id: requestId });
    const note = parseOptionalText(body.note, { field: 'note', max: 300 }) || '';
    const by = adminActor(admin);
    const updated = await VendorConsentRequest.findOneAndUpdate(
      { _id: requestId, status: 'pending' },
      { $set: { status: 'withdrawn', closed_reason: 'cancelled', 'result.from': null, 'result.to': null }, $push: { events: event('withdrawn', by, note) } },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) {
      const existing = await VendorConsentRequest.findById(requestId).lean();
      if (!existing) throw ApiError.notFound('Request not found.', 'CONSENT_REQUEST_NOT_FOUND');
      throw closedError(existing);
    }
    const vendor = await Vendor.findById(updated.vendor_id).select('name').lean();
    runInBackground(
      'vendorConsentService: notifyVendor',
      notificationService.notifyVendor(updated.vendor_id, {
        type: 'account_update',
        title: 'KitchenLink withdrew its request',
        body: `The proposal to change ${updated.kind === 'vendor_type' ? 'your kitchen type' : 'your nationwide events'} was withdrawn. Nothing changed.`,
        link: updated.kind === 'vendor_type' ? '/vendor-dashboard/profile/type' : '/vendor-dashboard/big-events',
        data: { consent_request_id: String(updated._id), kind: updated.kind },
      })
    );
    await adminActionLogService.record(
      admin,
      { action: 'vendor.consent_request_withdrawn', target_type: 'vendor', target_id: updated.vendor_id, target_label: vendor?.name || '', metadata: { consent_request_id: String(updated._id), kind: updated.kind, note } },
      req
    );
    return { request: serialize(updated, { forAdmin: true }) };
  }

  /** GET /admin/consent-requests?status&kind&vendor_id&page&limit, plus the kitchens whose nationwide consent needs review. */
  async listForAdmin(query = {}) {
    const { limit, page, offset } = parsePagination(query, { defaultLimit: 30, maxLimit: 100 });
    await this.#expireStale();
    const filter = {};
    if (query.status) {
      if (!STATUSES.includes(query.status)) throw ApiError.badRequest('Unknown status.', { status: `expected one of: ${STATUSES.join(', ')}` });
      filter.status = query.status;
    }
    if (query.kind) filter.kind = parseKind(query.kind);
    if (query.vendor_id) filter.vendor_id = parseObjectId(query.vendor_id, 'vendor_id');
    const [rows, total, review] = await Promise.all([
      VendorConsentRequest.find(filter).sort({ created_at: -1 }).skip(offset).limit(limit).lean(),
      VendorConsentRequest.countDocuments(filter),
      this.needsReview(),
    ]);
    const names = new Map(
      (await Vendor.find({ _id: { $in: [...new Set(rows.map((r) => String(r.vendor_id)))] } }).select('name').lean()).map((v) => [String(v._id), v.name])
    );
    return {
      requests: rows.map((r) => serialize(r, { forAdmin: true, vendorName: names.get(String(r.vendor_id)) || '' })),
      needs_review: review,
      meta: { page, limit, total },
    };
  }

  /** Kitchens taking nationwide orders without recorded consent (from before consent existed). */
  async needsReview() {
    const rows = await Vendor.find({
      deleted_at: null,
      $or: [
        { 'nationwide.consent.status': 'legacy_unconfirmed' },
        // Not recorded yet (the start-up step has not run): judged by the old rule below.
        { 'nationwide.consent.status': null },
        { 'nationwide.consent.status': { $exists: false } },
      ],
    })
      .select('name vendor_type nationwide')
      .limit(500)
      .lean();
    return rows
      .filter((v) => nationwideFor(v).consent.needs_review)
      .map((v) => ({ vendor_id: String(v._id), name: v.name, vendor_type: v.vendor_type, source: nationwideFor(v).source }));
  }

  /* --------------------------------- kitchens -------------------------------- */

  /** GET /vendor/consent-requests?kind: this kitchen's open requests and its history (newest first). */
  async listForVendor(vendor, query = {}) {
    await this.#expireStale({ vendor_id: vendor._id });
    const filter = { vendor_id: vendor._id };
    if (query.kind) filter.kind = parseKind(query.kind);
    const rows = await VendorConsentRequest.find(filter).sort({ created_at: -1 }).limit(50).lean();
    const items = rows.map((r) => serialize(r));
    return { pending: items.filter((r) => r.status === 'pending'), history: items.filter((r) => r.status !== 'pending') };
  }

  /**
   * POST /vendor/consent-requests/:id/accept | reject { note? }. The kitchen is
   * the signed-in one: a request of another kitchen is never found.
   */
  async respond(vendor, staff, requestId, decision, body = {}) {
    parseObjectId(requestId, 'request_id');
    const note = parseOptionalText(body.note, { field: 'note', max: 300 }) || '';
    await this.#expireStale({ _id: requestId, vendor_id: vendor._id });
    const request = await VendorConsentRequest.findOne({ _id: requestId, vendor_id: vendor._id }).lean();
    if (!request) throw ApiError.notFound('Request not found.', 'CONSENT_REQUEST_NOT_FOUND');
    if (request.status !== 'pending') throw closedError(request);

    // The kitchen as it is now in the database, never as the client says.
    const current = await Vendor.findOne({ _id: vendor._id, deleted_at: null }).lean();
    if (!current) throw ApiError.notFound('Vendor not found.', 'VENDOR_NOT_FOUND');
    const by = kitchenActor(current, staff);
    const nowValue = request.kind === 'vendor_type' ? current.vendor_type : nationwideFor(current).enabled;

    if (decision === 'accept' && request.kind === 'vendor_type') {
      if (current.vendor_type !== request.current_value) {
        await this.closeOutdated(current._id, 'vendor_type', 'The kitchen type changed since this request was made.');
        throw closedError({ status: 'expired', closed_reason: 'outdated' });
      }
      assertSameService(current.vendor_type, request.proposed_value);
    }

    // Declining a confirmation of nationwide orders taken without consent stops them.
    const stopsLegacy = decision === 'reject' && request.kind === 'nationwide' && nationwideFor(current).consent.status === 'legacy_unconfirmed';
    const after = decision === 'accept' ? request.proposed_value : stopsLegacy ? false : nowValue;
    const claimed = await VendorConsentRequest.findOneAndUpdate(
      { _id: request._id, vendor_id: current._id, status: 'pending', $or: [{ expires_at: null }, { expires_at: { $gt: new Date() } }] },
      {
        $set: {
          status: decision === 'accept' ? 'accepted' : 'rejected',
          responded_at: new Date(),
          responded_by: by,
          response_note: note,
          result: { from: nowValue, to: after },
        },
        $push: { events: event(decision === 'accept' ? 'accepted' : 'rejected', by, note) },
      },
      { returnDocument: 'after' }
    ).lean();
    if (!claimed) {
      const latest = await VendorConsentRequest.findById(request._id).lean();
      throw closedError(latest);
    }

    if (decision === 'accept' && request.kind === 'vendor_type') {
      await this.recordConsentIfMissing(current);
      const changed = await Vendor.findOneAndUpdate(
        { _id: current._id, vendor_type: request.current_value, deleted_at: null },
        { $set: { vendor_type: request.proposed_value, vendor_type_request: { vendor_type: null, reason: '', requested_at: null } } },
        { returnDocument: 'after' }
      ).lean();
      if (!changed) {
        // The type changed between the check and now: nothing applied.
        await VendorConsentRequest.updateOne(
          { _id: request._id, status: 'accepted' },
          { $set: { status: 'expired', closed_reason: 'outdated', 'result.to': nowValue }, $push: { events: event('outdated', SYSTEM, 'The kitchen type changed while accepting.') } }
        );
        throw closedError({ status: 'expired', closed_reason: 'outdated' });
      }
      await vendorCategoryService.reassign(current._id, request.proposed_value);
    } else if (request.kind === 'nationwide' && (decision === 'accept' || stopsLegacy)) {
      await Vendor.updateOne(
        { _id: current._id },
        { $set: { 'nationwide.consent': { status: decision === 'accept' ? 'opted_in' : 'opted_out', at: new Date(), by, request_id: request._id } } }
      );
    }

    const what = request.kind === 'vendor_type' ? `the type change to ${vendorTypeLabel(request.proposed_value)}` : 'nationwide events';
    runInBackground(
      'vendorConsentService: notifyAdmin',
      notificationService.notifyAdmin({
        type: 'vendor_consent',
        title: decision === 'accept' ? 'A kitchen accepted a change' : 'A kitchen declined a change',
        body: `${current.name} ${decision === 'accept' ? 'accepted' : 'declined'} ${what} (asked by ${request.requested_by?.name || 'an administrator'}; answered by ${by.name}).${note ? ` “${note}”` : ''}`,
        link: `/admin-dashboard/vendors?vendor=${current._id}`,
        data: { vendor_id: String(current._id), consent_request_id: String(request._id), kind: request.kind, decision, requested_by: request.requested_by?.id || null },
      })
    );

    const fresh = await Vendor.findById(current._id).lean();
    return { request: serialize(claimed), vendor_type: fresh.vendor_type, nationwide: nationwideFor(fresh) };
  }

  /**
   * POST /vendor/nationwide/withdraw { note? }: the kitchen stops taking
   * nationwide orders from now on. Orders already placed are not touched.
   */
  async withdrawNationwide(vendor, staff, body = {}) {
    const note = parseOptionalText(body.note, { field: 'note', max: 300 }) || '';
    const current = await Vendor.findOne({ _id: vendor._id, deleted_at: null }).lean();
    if (!current) throw ApiError.notFound('Vendor not found.', 'VENDOR_NOT_FOUND');
    if (!nationwideFor(current).enabled) throw ApiError.conflict('Your kitchen is not taking nationwide orders.', 'NOT_PARTICIPATING');
    const by = kitchenActor(current, staff);
    const record = await VendorConsentRequest.create({
      vendor_id: current._id,
      kind: 'nationwide',
      origin: 'vendor',
      current_value: true,
      proposed_value: false,
      reason: note,
      requested_by: by,
      status: 'withdrawn',
      closed_reason: 'consent_withdrawn',
      responded_at: new Date(),
      responded_by: by,
      response_note: note,
      result: { from: true, to: false },
      events: [event('consent_withdrawn', by, note)],
    });
    await Vendor.updateOne(
      { _id: current._id },
      { $set: { 'nationwide.consent': { status: 'opted_out', at: new Date(), by, request_id: record._id } } }
    );
    await this.closeOutdated(current._id, 'nationwide', 'The kitchen withdrew from nationwide events.');
    runInBackground(
      'vendorConsentService: notifyAdmin',
      notificationService.notifyAdmin({
        type: 'vendor_consent',
        title: 'A kitchen left nationwide events',
        body: `${current.name} stopped taking nationwide orders (by ${by.name}).${note ? ` “${note}”` : ''} Orders already placed are not affected.`,
        link: `/admin-dashboard/vendors?vendor=${current._id}`,
        data: { vendor_id: String(current._id), consent_request_id: String(record._id), kind: 'nationwide', decision: 'withdrawn' },
      })
    );
    const fresh = await Vendor.findById(current._id).lean();
    return { request: serialize(record.toObject()), nationwide: nationwideFor(fresh) };
  }
}

module.exports = new VendorConsentService();
