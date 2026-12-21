const mongoose = require('mongoose');
const ApiError = require('../utils/ApiError');
const { normalizePhone } = require('../utils/validators');
const {
  Host,
  HostPartnership,
  HostEvent,
  HostEarning,
  HostWithdrawal,
  WorkspaceMembership,
  Vendor,
  AccountIdentity,
} = require('../models');
const adminActionLogService = require('./adminActionLogService');

/** Names for ids, so screens show "Kigali Kitchen", not an id. */
const namesOf = async (Model, ids) => {
  const unique = [...new Set(ids.map(String))];
  if (!unique.length) return new Map();
  const rows = await Model.find({ _id: { $in: unique } }).select('name').lean();
  return new Map(rows.map((row) => [String(row._id), row.name]));
};
const identityService = require('./identityService');
const referralService = require('./referralService');
const { eventAttendanceAmountRwf, hostWithdrawableRwf } = require('./referralMath');

const roundRwf = (value) => Math.max(0, Math.round(Number(value) || 0));

class HostService {
  async apply(customer, body = {}) {
    const identity = await identityService.ensureCustomer(customer);
    const name = String(body.name || customer.name || '').trim();
    if (!customer.phone_number) throw new ApiError(400, 'HOST_PHONE_REQUIRED', 'A verified phone number is required to apply as a host.');
    const phone = normalizePhone(customer.phone_number);
    if (name.length < 2) throw ApiError.badRequest('Enter the host name.', { name: 'required' });

    const existing = await Host.findOne({ identity_id: identity._id });
    if (existing && existing.status !== 'rejected') return this.serializeExisting(existing);
    if (existing) {
      // Rejected: change the details and apply again (pending again).
      await Host.updateOne({ _id: existing._id }, {
        $set: {
          name,
          location: String(body.location || existing.location || ''),
          experience: String(body.experience || existing.experience || ''),
          social_links: Array.isArray(body.social_links) ? body.social_links.map((item) => String(item).trim()).filter(Boolean).slice(0, 10) : existing.social_links,
          ...(body.payout_details && typeof body.payout_details === 'object' ? {
            payout_details: {
              method: 'mobile_money',
              account_name: String(body.payout_details.account_name || '').trim(),
              account_number: String(body.payout_details.account_number || '').trim(),
              bank_name: '',
            },
          } : {}),
          status: 'pending',
          rejection_reason: '',
        },
      });
      // Admin approval switched off: approved straight away (Settings → Approvals).
      if (!require('./approvalSettingsService').required()) await this.approve(null, String(existing._id), 'approved');
      return this.serializeExisting(await Host.findById(existing._id));
    }

    const host = await Host.create({
      identity_id: identity._id,
      customer_id: customer._id,
      name,
      phone,
      email: customer.email_verified_at ? String(customer.email || '').trim().toLowerCase() : null,
      profile_image_url: String(body.profile_image_url || ''),
      location: String(body.location || ''),
      experience: String(body.experience || ''),
      social_links: Array.isArray(body.social_links) ? body.social_links.map((item) => String(item).trim()).filter(Boolean).slice(0, 10) : [],
      payout_details: body.payout_details && typeof body.payout_details === 'object'
        ? {
            method: ['mobile_money', 'bank_transfer', 'cash', 'other'].includes(body.payout_details.method) ? body.payout_details.method : 'mobile_money',
            account_name: String(body.payout_details.account_name || '').trim(),
            account_number: String(body.payout_details.account_number || '').trim(),
            bank_name: String(body.payout_details.bank_name || '').trim(),
          }
        : {},
      status: 'pending',
    });
    await AccountIdentity.updateOne({ _id: identity._id, host_id: null }, { $set: { host_id: host._id } });
    // Admin approval switched off: approved straight away (Settings → Approvals).
    if (!require('./approvalSettingsService').required()) {
      await this.approve(null, String(host._id), 'approved');
      return this.serializeExisting(await Host.findById(host._id));
    }
    return this.serializeExisting(host);
  }

  serializeExisting(host) {
    return {
      host: {
        id: String(host._id),
        name: host.name,
        phone: host.phone,
        status: host.status,
        rejection_reason: host.rejection_reason || '',
        approved_at: host.approved_at,
        location: host.location,
        experience: host.experience || '',
        created_at: host.created_at,
      },
    };
  }

  async me(customer) {
    const identity = await identityService.ensureCustomer(customer);
    const host = await Host.findOne({ identity_id: identity._id }).lean();
    if (!host) return { host: null };
    return this.serializeExisting(host);
  }

  async approve(admin, hostId, status, reason = '') {
    if (!mongoose.isValidObjectId(hostId)) throw new ApiError(400, 'INVALID_HOST', 'Invalid host.');
    if (!['approved', 'rejected', 'suspended'].includes(status)) throw new ApiError(400, 'INVALID_HOST_STATUS', 'Invalid host status.');
    const host = await Host.findById(hostId);
    if (!host) throw ApiError.notFound('Host not found.', 'HOST_NOT_FOUND');
    const update = { status };
    if (status === 'approved') {
      update.approved_at = new Date();
      update.approved_by = admin?._id || null;
      update.rejection_reason = '';
    }
    if (status === 'rejected') {
      update.rejection_reason = String(reason || '').trim();
      if (!update.rejection_reason) throw ApiError.badRequest('Say why the application is rejected: the applicant sees it.', { reason: 'required' });
    }
    await Host.updateOne({ _id: host._id }, { $set: update });
    if (status === 'approved') {
      await WorkspaceMembership.updateOne(
        { identity_id: host.identity_id, workspace_type: 'host', workspace_id: host._id },
        { $setOnInsert: { identity_id: host.identity_id, workspace_type: 'host', workspace_id: host._id, role: 'owner', status: 'active' } },
        { upsert: true }
      );
    } else {
      await WorkspaceMembership.updateMany(
        { workspace_type: 'host', workspace_id: host._id },
        { $set: { status: 'suspended' } }
      );
    }
    await adminActionLogService.record(admin, {
      action: `host.${status}`,
      target_type: 'host',
      target_id: String(host._id),
      target_label: host.name,
      metadata: { before: host.status, after: status, ...(reason ? { reason: String(reason) } : {}) },
    });
    return this.serializeExisting(await Host.findById(hostId));
  }

  async listAdmin(query = {}) {
    const status = String(query.status || '');
    const filter = status ? { status } : {};
    const hosts = await Host.find(filter).sort({ created_at: -1 }).limit(200).lean();
    return { hosts: hosts.map((host) => this.serializeExisting(host).host) };
  }

  async forCustomer(customer) {
    const identity = await identityService.ensureCustomer(customer);
    return Host.findOne({ identity_id: identity._id }).lean();
  }

  async requestPartnership(customer, vendorId, body = {}) {
    const host = await this.forCustomer(customer);
    if (!host || host.status !== 'approved') throw ApiError.forbidden('Only an approved host can request partnerships.', 'HOST_NOT_APPROVED');
    if (!mongoose.isValidObjectId(vendorId)) throw new ApiError(400, 'INVALID_VENDOR', 'Invalid restaurant.');
    const vendor = await Vendor.findById(vendorId).lean();
    if (!vendor) throw ApiError.notFound('Restaurant not found.', 'VENDOR_NOT_FOUND');
    const existing = await HostPartnership.findOne({ host_id: host._id, vendor_id: vendor._id });
    if (existing) throw ApiError.conflict('A partnership request already exists.', 'PARTNERSHIP_EXISTS');
    const terms = this.parseTerms(body);
    const partnership = await HostPartnership.create({
      host_id: host._id,
      vendor_id: vendor._id,
      initiated_by: 'host',
      status: 'pending_vendor',
      terms,
      host_accepted_at: new Date(),
      terms_history: [{ terms, changed_at: new Date(), changed_by: 'host', reason: 'Host partnership request' }],
    });
    return { partnership: this.serializePartnership(partnership) };
  }

  async invitePartnership(vendor, hostId, body = {}) {
    if (!mongoose.isValidObjectId(hostId)) throw new ApiError(400, 'INVALID_HOST', 'Invalid host.');
    const host = await Host.findById(hostId).lean();
    if (!host || host.status !== 'approved') throw ApiError.forbidden('Only an approved host can receive invitations.', 'HOST_NOT_APPROVED');
    const existing = await HostPartnership.findOne({ host_id: host._id, vendor_id: vendor._id });
    if (existing) throw ApiError.conflict('A partnership request already exists.', 'PARTNERSHIP_EXISTS');
    const terms = this.parseTerms(body);
    const partnership = await HostPartnership.create({
      host_id: host._id,
      vendor_id: vendor._id,
      initiated_by: 'vendor',
      status: 'pending_host',
      terms,
      vendor_accepted_at: new Date(),
      terms_history: [{ terms, changed_at: new Date(), changed_by: 'vendor', reason: 'Restaurant partnership invitation' }],
    });
    return { partnership: this.serializePartnership(partnership) };
  }

  parseTerms(body = {}) {
    const referralType = ['fixed', 'percent'].includes(body.referral_type) ? body.referral_type : 'percent';
    const referralAmount = roundRwf(body.referral_amount);
    if (referralType === 'percent' && referralAmount > 100) throw ApiError.badRequest('Referral percentage cannot exceed 100.', { referral_amount: 'maximum 100' });
    const eventType = ['fixed', 'attendance', 'percent', 'none'].includes(body.event_type) ? body.event_type : 'none';
    return {
      referral_type: referralType,
      referral_amount: referralAmount,
      event_type: eventType,
      event_amount: roundRwf(body.event_amount),
      attendance_amount: roundRwf(body.attendance_amount),
    };
  }

  serializePartnership(partnership) {
    return {
      id: String(partnership._id),
      host_id: String(partnership.host_id),
      vendor_id: String(partnership.vendor_id),
      status: partnership.status,
      initiated_by: partnership.initiated_by,
      terms: partnership.terms,
      host_accepted_at: partnership.host_accepted_at,
      vendor_accepted_at: partnership.vendor_accepted_at,
      start_at: partnership.start_at,
      end_at: partnership.end_at,
    };
  }

  async acceptPartnership(customer, vendor, partnershipId) {
    const partnership = await HostPartnership.findById(partnershipId);
    if (!partnership) throw ApiError.notFound('Partnership not found.', 'PARTNERSHIP_NOT_FOUND');

    if (customer) {
      const host = await this.forCustomer(customer);
      if (!host || String(partnership.host_id) !== String(host._id)) throw ApiError.forbidden('This partnership is not yours.', 'PARTNERSHIP_FORBIDDEN');
      if (partnership.status !== 'pending_host') throw ApiError.conflict('This partnership is not waiting for host approval.', 'PARTNERSHIP_STATUS');
      partnership.host_accepted_at = new Date();
    } else if (vendor) {
      if (String(partnership.vendor_id) !== String(vendor._id)) throw ApiError.forbidden('This partnership is not for this restaurant.', 'PARTNERSHIP_FORBIDDEN');
      if (partnership.status !== 'pending_vendor') throw ApiError.conflict('This partnership is not waiting for restaurant approval.', 'PARTNERSHIP_STATUS');
      partnership.vendor_accepted_at = new Date();
    } else {
      throw ApiError.unauthorized('Sign in to accept this partnership.');
    }

    if (partnership.host_accepted_at && partnership.vendor_accepted_at) {
      partnership.status = 'active';
      partnership.start_at = partnership.start_at || new Date();
    }
    await partnership.save();
    return { partnership: this.serializePartnership(partnership) };
  }

  /** Say no to a partnership request or invitation that is waiting for you. */
  async declinePartnership(customer, vendor, partnershipId) {
    if (!mongoose.isValidObjectId(partnershipId)) throw ApiError.badRequest('Invalid partnership.', { partnership_id: 'invalid' });
    const partnership = await HostPartnership.findById(partnershipId);
    if (!partnership) throw ApiError.notFound('Partnership not found.', 'PARTNERSHIP_NOT_FOUND');
    if (customer) {
      const host = await this.forCustomer(customer);
      if (!host || String(partnership.host_id) !== String(host._id)) throw ApiError.forbidden('This partnership is not yours.', 'PARTNERSHIP_FORBIDDEN');
    } else if (!vendor || String(partnership.vendor_id) !== String(vendor._id)) {
      throw ApiError.forbidden('This partnership is not for this restaurant.', 'PARTNERSHIP_FORBIDDEN');
    }
    if (!['pending_host', 'pending_vendor'].includes(partnership.status)) throw ApiError.conflict('Only a waiting request can be declined.', 'PARTNERSHIP_STATUS');
    partnership.status = 'rejected';
    await partnership.save();
    return { partnership: this.serializePartnership(partnership) };
  }

  /** What this business owes its hosts: referrals and events kept apart. */
  async vendorEarnings(vendor) {
    const earnings = await HostEarning.find({ business_id: vendor._id }).sort({ created_at: -1 }).limit(300).lean();
    const hostNames = await namesOf(Host, earnings.map((e) => e.host_id));
    const total = (types, statuses) => earnings
      .filter((e) => types.includes(e.source_type) && statuses.includes(e.status))
      .reduce((sum, e) => sum + e.amount_rwf, 0);
    const counted = ['pending', 'approved', 'available', 'paid'];
    return {
      summary: {
        referral_rwf: total(['customer_referral'], counted),
        referral_count: earnings.filter((e) => e.source_type === 'customer_referral' && counted.includes(e.status)).length,
        events_rwf: total(['event_hosting', 'event_attendance'], counted),
        events_count: earnings.filter((e) => e.source_type !== 'customer_referral' && counted.includes(e.status)).length,
        // Taken from this business's balance for its hosts, and still to take.
        paid_from_balance_rwf: earnings.reduce((sum, e) => sum + Math.max(0, (e.business_charge_rwf || 0)), 0),
        owed_rwf: earnings
          .filter((e) => ['available', 'approved'].includes(e.status))
          .reduce((sum, e) => sum + Math.max(0, e.amount_rwf - (e.business_charge_rwf || 0)), 0),
      },
      earnings: earnings.map((e) => ({
        id: String(e._id),
        host_id: String(e.host_id),
        host_name: hostNames.get(String(e.host_id)) || '',
        source_type: e.source_type,
        amount_rwf: e.amount_rwf,
        paid_from_balance_rwf: e.business_charge_rwf || 0,
        status: e.status,
        created_at: e.created_at,
      })),
    };
  }

  /**
   * GET /host/businesses?q= — kitchens, grocery shops and Marketplace shops a
   * host can ask to partner with (live, by name). Each says what kind it is.
   */
  async searchBusinesses(customer, query = {}) {
    const host = await this.forCustomer(customer);
    if (!host || host.status !== 'approved') throw ApiError.forbidden('Only an approved host can look for partners.', 'HOST_NOT_APPROVED');
    const q = String(query.q || '').trim().slice(0, 60);
    if (q.length < 2) throw ApiError.badRequest('Type at least 2 letters of a name.', { q: 'expected at least 2 characters' });
    const { escapeRegex } = require('../utils/regex');
    const { sellerKindOf, vendorTypeLabel } = require('../config/vendorTypes');
    const taken = await HostPartnership.find({ host_id: host._id, status: { $in: ['active', 'pending_host', 'pending_vendor'] } }).select('vendor_id').lean();
    const vendors = await Vendor.find({
      _id: { $nin: taken.map((p) => p.vendor_id) },
      name: { $regex: escapeRegex(q), $options: 'i' },
      is_active: true,
      deleted_at: null,
    })
      .select('name vendor_type neighborhood logo_url')
      .sort({ name: 1 })
      .limit(20)
      .lean();
    return {
      businesses: vendors.map((v) => ({
        id: String(v._id),
        name: v.name,
        kind: sellerKindOf(v.vendor_type),
        type_label: vendorTypeLabel(v.vendor_type),
        neighborhood: v.neighborhood || '',
        logo_url: v.logo_url || '',
      })),
    };
  }

  async listPartnerships({ customer = null, vendor = null, hostId = null } = {}) {
    let filter = {};
    if (customer) {
      const host = await this.forCustomer(customer);
      if (!host) return { partnerships: [] };
      filter.host_id = host._id;
    } else if (vendor) {
      filter.vendor_id = vendor._id;
    } else if (hostId) {
      filter.host_id = hostId;
    }
    const partnerships = await HostPartnership.find(filter).sort({ created_at: -1 }).limit(200).lean();
    const [vendorNames, hostNames, vendorTypes] = await Promise.all([
      namesOf(Vendor, partnerships.map((p) => p.vendor_id)),
      namesOf(Host, partnerships.map((p) => p.host_id)),
      Vendor.find({ _id: { $in: partnerships.map((p) => p.vendor_id) } }).select('vendor_type').lean(),
    ]);
    const { sellerKindOf } = require('../config/vendorTypes');
    const kindOf = new Map(vendorTypes.map((v) => [String(v._id), sellerKindOf(v.vendor_type)]));
    return {
      partnerships: partnerships.map((item) => ({
        ...this.serializePartnership(item),
        vendor_name: vendorNames.get(String(item.vendor_id)) || '',
        // Kitchen, Grocery shop or Shop: hosts work with all of them.
        vendor_kind: kindOf.get(String(item.vendor_id)) || 'Kitchen',
        host_name: hostNames.get(String(item.host_id)) || '',
      })),
    };
  }

  async generateCode(customer, vendorId, partnershipId, body = {}) {
    const host = await this.forCustomer(customer);
    if (!host) throw ApiError.notFound('Host account not found.', 'HOST_NOT_FOUND');
    return referralService.generate(host, vendorId, partnershipId, {
      campaignId: body.campaign_id ? String(body.campaign_id).trim() : null,
      usageLimit: body.usage_limit ? Number(body.usage_limit) : null,
    });
  }

  async proposal(customer, body = {}) {
    const host = await this.forCustomer(customer);
    if (!host || host.status !== 'approved') throw ApiError.forbidden('Only an approved host can propose events.', 'HOST_NOT_APPROVED');
    if (!mongoose.isValidObjectId(body.vendor_id)) throw new ApiError(400, 'INVALID_VENDOR', 'Choose a restaurant.');
    const partnership = await HostPartnership.findOne({ host_id: host._id, vendor_id: body.vendor_id, status: 'active' }).lean();
    if (!partnership) throw ApiError.forbidden('An active partnership is required.', 'PARTNERSHIP_NOT_ACTIVE');
    const scheduledFor = new Date(body.scheduled_for);
    if (!Number.isFinite(scheduledFor.getTime()) || scheduledFor <= new Date()) throw new ApiError(400, 'INVALID_EVENT_DATE', 'Choose a future event date.');
    if (String(body.title || '').trim().length < 3) throw ApiError.badRequest('Give the event a name.', { title: 'required' });
    const expectedAttendance = Number(body.expected_attendance);
    if (!Number.isInteger(expectedAttendance) || expectedAttendance < 1) throw new ApiError(400, 'INVALID_ATTENDANCE', 'Enter expected attendance.');
    const event = await HostEvent.create({
      host_id: host._id,
      vendor_id: partnership.vendor_id,
      partnership_id: partnership._id,
      title: String(body.title || '').trim(),
      description: String(body.description || '').trim(),
      scheduled_for: scheduledFor,
      expected_attendance: expectedAttendance,
      compensation_snapshot: {
        type: partnership.terms.event_type || 'none',
        amount: partnership.terms.event_type === 'attendance'
          ? roundRwf(partnership.terms.attendance_amount)
          : roundRwf(partnership.terms.event_amount),
      },
      status: 'pending_restaurant_approval',
    });
    return { event: this.serializeEvent(event) };
  }

  serializeEvent(event) {
    return {
      id: String(event._id),
      host_id: String(event.host_id),
      vendor_id: String(event.vendor_id),
      title: event.title,
      description: event.description,
      scheduled_for: event.scheduled_for,
      expected_attendance: event.expected_attendance,
      actual_attendance: event.actual_attendance,
      compensation_snapshot: event.compensation_snapshot,
      status: event.status,
      verified_at: event.verified_at,
    };
  }

  async listEvents({ customer = null, vendor = null, hostId = null, status = null } = {}) {
    let filter = {};
    if (customer) {
      const host = await this.forCustomer(customer);
      if (!host) return { events: [] };
      filter.host_id = host._id;
    } else if (vendor) {
      filter.vendor_id = vendor._id;
    } else if (hostId) {
      filter.host_id = hostId;
    }
    if (status) filter.status = String(status);
    const events = await HostEvent.find(filter).sort({ scheduled_for: -1 }).limit(200).lean();
    const [vendorNames, hostNames] = await Promise.all([
      namesOf(Vendor, events.map((e) => e.vendor_id)),
      namesOf(Host, events.map((e) => e.host_id)),
    ]);
    return {
      events: events.map((event) => ({
        ...this.serializeEvent(event),
        vendor_name: vendorNames.get(String(event.vendor_id)) || '',
        host_name: hostNames.get(String(event.host_id)) || '',
      })),
    };
  }

  async listApprovedHosts(query = {}) {
    const search = String(query.search || '').trim().slice(0, 80);
    const filter = { status: 'approved' };
    if (search) filter.name = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const hosts = await Host.find(filter).select('name location').sort({ name: 1 }).limit(50).lean();
    return {
      hosts: hosts.map((host) => ({ id: String(host._id), name: host.name, location: host.location || '' })),
    };
  }

  async vendorEventAction(vendor, eventId, action, body = {}) {
    if (!mongoose.isValidObjectId(eventId)) throw new ApiError(400, 'INVALID_EVENT', 'Invalid event.');
    const event = await HostEvent.findOne({ _id: eventId, vendor_id: vendor._id });
    if (!event) throw ApiError.notFound('Event not found.', 'EVENT_NOT_FOUND');
    if (action === 'approve') {
      if (!['proposed', 'pending_restaurant_approval'].includes(event.status)) throw ApiError.conflict('Event cannot be approved in its current status.', 'EVENT_STATUS');
      event.status = 'approved';
      event.restaurant_approved_at = new Date();
    } else if (action === 'reject') {
      event.status = 'cancelled';
    } else if (action === 'complete') {
      if (!['approved', 'scheduled'].includes(event.status)) throw ApiError.conflict('Event cannot be completed in its current status.', 'EVENT_STATUS');
      event.status = 'completed_pending_verification';
      const attendance = Number(body.actual_attendance);
      if (!Number.isInteger(attendance) || attendance < 0) throw ApiError.badRequest('Enter how many guests came.', { actual_attendance: 'whole number' });
      event.actual_attendance = attendance;
      event.completion_reported_at = new Date();
    } else {
      throw new ApiError(400, 'INVALID_EVENT_ACTION', 'Unknown event action.');
    }
    await event.save();
    // Admin approval switched off: KitchenLink's check is skipped and the host earns now.
    if (action === 'complete' && !require('./approvalSettingsService').required()) {
      await this.verifyEvent(null, String(event._id));
      return { event: this.serializeEvent(await HostEvent.findById(event._id)) };
    }
    return { event: this.serializeEvent(event) };
  }

  async verifyEvent(admin, eventId, body = {}) {
    if (!mongoose.isValidObjectId(eventId)) throw new ApiError(400, 'INVALID_EVENT', 'Invalid event.');
    const event = await HostEvent.findById(eventId);
    if (!event) throw ApiError.notFound('Event not found.', 'EVENT_NOT_FOUND');
    if (event.status !== 'completed_pending_verification') throw ApiError.conflict('Event is not waiting for verification.', 'EVENT_STATUS');
    event.status = 'verified';
    event.verified_at = new Date();
    event.verified_by = admin?._id || null;
    if (body.actual_attendance != null) event.actual_attendance = Number(body.actual_attendance);
    await event.save();

    let amount = 0;
    if (event.compensation_snapshot.type === 'fixed') amount = roundRwf(event.compensation_snapshot.amount);
    if (event.compensation_snapshot.type === 'attendance') amount = eventAttendanceAmountRwf(event.compensation_snapshot, event.actual_attendance);
    if (event.compensation_snapshot.type === 'percent') amount = roundRwf((event.actual_attendance || 0) * event.compensation_snapshot.amount);
    if (amount > 0) {
      try {
        await HostEarning.create({
          host_id: event.host_id,
          business_id: event.vendor_id,
          partnership_id: event.partnership_id,
          source_id: event._id,
          source_type: 'event_hosting',
          amount_rwf: amount,
          terms_snapshot: event.compensation_snapshot,
          status: 'available',
          approved_at: new Date(),
        });
      } catch (error) {
        if (error?.code !== 11000) throw error;
      }
      // The business pays the host from its KitchenLink balance.
      await require('./hostChargeService').collectOwed(event.vendor_id);
    }
    await adminActionLogService.record(admin, {
      action: 'host_event.verify',
      target_type: 'host_event',
      target_id: String(event._id),
      target_label: event.title,
      metadata: { amount_rwf: amount, actual_attendance: event.actual_attendance ?? null },
    });
    return { event: this.serializeEvent(event) };
  }

  async earnings(customer) {
    const host = await this.forCustomer(customer);
    if (!host) {
      return {
        earnings: [],
        summary: {
          pending_rwf: 0,
          gross_available_rwf: 0,
          awaiting_business_rwf: 0,
          recovery_due_rwf: 0,
          available_rwf: 0,
          paid_rwf: 0,
        },
      };
    }
    const [earnings, totals] = await Promise.all([
      HostEarning.find({ host_id: host._id }).sort({ created_at: -1 }).limit(500).lean(),
      HostEarning.aggregate([
        { $match: { host_id: host._id } },
        {
          $group: {
            _id: null,
            pending_rwf: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, '$amount_rwf', 0] } },
            gross_available_rwf: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'available'] }, { $gte: [{ $ifNull: ['$business_charge_rwf', 0] }, '$amount_rwf'] }] }, '$amount_rwf', 0] } },
            awaiting_business_rwf: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'available'] }, { $lt: [{ $ifNull: ['$business_charge_rwf', 0] }, '$amount_rwf'] }] }, '$amount_rwf', 0] } },
            recovery_due_rwf: { $sum: '$recovery_due_rwf' },
            paid_rwf: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, '$amount_rwf', 0] } },
          },
        },
      ]),
    ]);
    const vendorNames = await namesOf(Vendor, earnings.map((e) => e.business_id));
    earnings.forEach((e) => { e.business_name = vendorNames.get(String(e.business_id)) || ''; });
    const summary = totals[0] || { pending_rwf: 0, gross_available_rwf: 0, awaiting_business_rwf: 0, recovery_due_rwf: 0, available_rwf: 0, paid_rwf: 0 };
    earnings.forEach((e) => {
      e.waiting_for_business = e.status === 'available' && (e.business_charge_rwf || 0) < e.amount_rwf;
    });
    delete summary._id;
    summary.available_rwf = hostWithdrawableRwf(summary.gross_available_rwf, summary.recovery_due_rwf);
    return { earnings, summary };
  }

  async requestWithdrawal(customer, body = {}) {
    const host = await this.forCustomer(customer);
    if (!host || host.status !== 'approved') throw ApiError.forbidden('Only an approved host can withdraw earnings.', 'HOST_NOT_APPROVED');
    const amount = Number(body.amount_rwf);
    if (!Number.isInteger(amount) || amount < 1) throw ApiError.badRequest('Enter a whole RWF withdrawal amount.', { amount_rwf: 'expected a positive integer' });
    // Only earnings the business has fully paid in can be withdrawn.
    const available = await HostEarning.find({
      host_id: host._id,
      status: 'available',
      $expr: { $gte: [{ $ifNull: ['$business_charge_rwf', 0] }, '$amount_rwf'] },
    }).lean();
    const grossAvailableRwf = available.reduce((sum, earning) => sum + earning.amount_rwf, 0);
    // Refunded orders the host was already paid for: kept back from this payout.
    const debts = await HostEarning.find({ host_id: host._id, recovery_due_rwf: { $gt: 0 }, recovery_withdrawal_id: null }).select('_id recovery_due_rwf').lean();
    const recoveryRwf = debts.reduce((sum, debt) => sum + debt.recovery_due_rwf, 0);
    const availableRwf = hostWithdrawableRwf(grossAvailableRwf, recoveryRwf);
    if (amount > availableRwf) throw ApiError.conflict(`The available host balance is ${availableRwf} RWF.`, 'HOST_BALANCE_INSUFFICIENT');
    const method = String(body.method || host.payout_details?.method || 'mobile_money');
    if (!['mobile_money', 'bank_transfer', 'cash', 'other'].includes(method)) throw ApiError.badRequest('Choose a valid payout method.', { method: 'invalid payout method' });

    const selected = [];
    let selectedRwf = 0;
    const target = amount + recoveryRwf;
    for (const earning of available.sort((a, b) => a.amount_rwf - b.amount_rwf)) {
      if (selectedRwf + earning.amount_rwf > target) continue;
      selected.push(earning);
      selectedRwf += earning.amount_rwf;
      if (selectedRwf === target) break;
    }
    if (selectedRwf !== target) throw ApiError.conflict('The requested amount cannot be matched to whole earning records. Try a smaller amount.', 'HOST_BALANCE_FRAGMENTATION');
    const earningIds = selected.map((earning) => earning._id);
    const withdrawalId = new mongoose.Types.ObjectId();
    const reservedAt = new Date();
    let reservation;
    try {
      reservation = await HostEarning.updateMany(
        { _id: { $in: earningIds }, status: 'available' },
        { $set: { status: 'approved', approved_at: reservedAt, withdrawal_id: withdrawalId } }
      );
    } catch (error) {
      await HostEarning.updateMany(
        { withdrawal_id: withdrawalId, status: 'approved' },
        { $set: { status: 'available', approved_at: null, withdrawal_id: null } }
      );
      throw error;
    }
    if (reservation.modifiedCount !== earningIds.length) {
      await HostEarning.updateMany(
        { withdrawal_id: withdrawalId, status: 'approved' },
        { $set: { status: 'available', approved_at: null, withdrawal_id: null } }
      );
      throw ApiError.conflict('Some earnings have already been reserved for another withdrawal. Refresh your balance and try again.', 'HOST_EARNINGS_ALREADY_RESERVED');
    }

    if (debts.length) {
      const held = await HostEarning.updateMany(
        { _id: { $in: debts.map((debt) => debt._id) }, recovery_withdrawal_id: null },
        { $set: { recovery_withdrawal_id: withdrawalId } }
      );
      if (held.modifiedCount !== debts.length) {
        await HostEarning.updateMany({ recovery_withdrawal_id: withdrawalId }, { $set: { recovery_withdrawal_id: null } });
        await HostEarning.updateMany(
          { withdrawal_id: withdrawalId, status: 'approved' },
          { $set: { status: 'available', approved_at: null, withdrawal_id: null } }
        );
        throw ApiError.conflict('Another payout is being prepared. Refresh your balance and try again.', 'HOST_EARNINGS_ALREADY_RESERVED');
      }
    }

    let withdrawal;
    try {
      [withdrawal] = await HostWithdrawal.create([{
        _id: withdrawalId,
        host_id: host._id,
        amount_rwf: amount,
        method,
        account_name: String(body.account_name || host.payout_details?.account_name || '').trim(),
        account_number: String(body.account_number || host.payout_details?.account_number || '').trim(),
        bank_name: String(body.bank_name || host.payout_details?.bank_name || '').trim(),
        earning_ids: earningIds,
        recovery_rwf: recoveryRwf,
        recovery_earning_ids: debts.map((debt) => debt._id),
      }]);
    } catch (error) {
      await HostEarning.updateMany(
        { withdrawal_id: withdrawalId, status: 'approved' },
        { $set: { status: 'available', approved_at: null, withdrawal_id: null } }
      );
      throw error;
    }
    return { withdrawal: this.serializeWithdrawal(withdrawal) };
  }

  serializeWithdrawal(withdrawal) {
    return {
      id: String(withdrawal._id),
      host_id: String(withdrawal.host_id),
      amount_rwf: withdrawal.amount_rwf,
      method: withdrawal.method,
      account_name: withdrawal.account_name,
      account_number: withdrawal.account_number,
      bank_name: withdrawal.bank_name,
      status: withdrawal.status,
      reference: withdrawal.reference || '',
      failure_reason: withdrawal.failure_reason || '',
      recovery_rwf: withdrawal.recovery_rwf || 0,
      created_at: withdrawal.created_at,
      processed_at: withdrawal.processed_at,
    };
  }

  async withdrawalList(customer) {
    const host = await this.forCustomer(customer);
    if (!host) return { withdrawals: [] };
    const withdrawals = await HostWithdrawal.find({ host_id: host._id }).sort({ created_at: -1 }).lean();
    return { withdrawals: withdrawals.map((item) => this.serializeWithdrawal(item)) };
  }

  async adminListWithdrawals(query = {}) {
    const status = String(query.status || '');
    const filter = status ? { status } : {};
    const withdrawals = await HostWithdrawal.find(filter).sort({ created_at: -1 }).limit(500).lean();
    const hostNames = await namesOf(Host, withdrawals.map((item) => item.host_id));
    return {
      withdrawals: withdrawals.map((item) => ({
        ...this.serializeWithdrawal(item),
        host_name: hostNames.get(String(item.host_id)) || '',
      })),
    };
  }

  async adminSetWithdrawal(withdrawalId, body = {}, admin = null) {
    if (!mongoose.isValidObjectId(withdrawalId)) throw new ApiError(400, 'INVALID_WITHDRAWAL', 'Invalid withdrawal.');
    const status = String(body.status || '');
    if (!['completed', 'failed'].includes(status)) throw new ApiError(400, 'INVALID_WITHDRAWAL_STATUS', 'Choose completed or failed.');
    const pending = await HostWithdrawal.findOne({ _id: withdrawalId, status: 'processing' }).lean();
    if (!pending) throw ApiError.conflict('This withdrawal was already processed.', 'WITHDRAWAL_ALREADY_PROCESSED');
    const earningIds = pending.earning_ids;
    const processedStatus = status === 'completed' ? 'paid' : 'available';
    const earningUpdate = status === 'completed'
      ? { $set: { status: processedStatus, payment_at: new Date() } }
      : { $set: { status: processedStatus, approved_at: null } };
    let earnings;
    try {
      earnings = await HostEarning.updateMany(
        { _id: { $in: earningIds }, withdrawal_id: pending._id, status: 'approved' },
        earningUpdate
      );
    } catch (error) {
      await this.rollbackWithdrawalEarnings(pending, status);
      throw error;
    }
    if (earnings.modifiedCount !== earningIds.length) {
      if (earnings.modifiedCount > 0) await this.rollbackWithdrawalEarnings(pending, status);
      throw ApiError.conflict('The withdrawal earnings changed before processing. Refresh and review the withdrawal.', 'WITHDRAWAL_EARNINGS_CHANGED');
    }

    let withdrawal;
    try {
      withdrawal = await HostWithdrawal.findOneAndUpdate(
        { _id: withdrawalId, status: 'processing' },
        {
          $set: {
            status,
            reference: String(body.reference || '').trim(),
            failure_reason: status === 'failed' ? String(body.reason || '').trim() : '',
            processed_at: new Date(),
          },
        },
        { returnDocument: 'after' }
      );
    } catch (error) {
      await this.rollbackWithdrawalEarnings(pending, status);
      throw error;
    }
    if (!withdrawal) {
      await this.rollbackWithdrawalEarnings(pending, status);
      throw ApiError.conflict('This withdrawal was already processed.', 'WITHDRAWAL_ALREADY_PROCESSED');
    }
    if (status === 'failed') {
      await HostEarning.updateMany({ recovery_withdrawal_id: withdrawal._id, recovery_due_rwf: { $gt: 0 } }, { $set: { recovery_withdrawal_id: null } });
    }
    if (status === 'completed') {
      const charges = require('./hostChargeService');
      await charges.recordPayout(withdrawal);
      await charges.settleRecoveries(withdrawal);
    }
    await adminActionLogService.record(admin, {
      action: `host_withdrawal.${status}`,
      target_type: 'host_withdrawal',
      target_id: String(withdrawal._id),
      target_label: `${withdrawal.amount_rwf} RWF`,
      metadata: { amount_rwf: withdrawal.amount_rwf, reference: withdrawal.reference || '', reason: withdrawal.failure_reason || '' },
    });
    return { withdrawal: this.serializeWithdrawal(withdrawal) };
  }

  async rollbackWithdrawalEarnings(withdrawal, status) {
    if (status === 'completed') {
      await HostEarning.updateMany(
        { _id: { $in: withdrawal.earning_ids }, withdrawal_id: withdrawal._id, status: 'paid' },
        { $set: { status: 'approved', payment_at: null } }
      );
    } else {
      await HostEarning.updateMany(
        { _id: { $in: withdrawal.earning_ids }, status: 'available', withdrawal_id: withdrawal._id },
        { $set: { status: 'approved', approved_at: new Date(), withdrawal_id: withdrawal._id } }
      );
    }
  }
}

module.exports = new HostService();
