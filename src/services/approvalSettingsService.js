const config = require('../config');
const ApiError = require('../utils/ApiError');
const { runInBackground } = require('../utils/background');
const { ApprovalSettings, Vendor, Host, HostEvent } = require('../models');
const adminActionLogService = require('./adminActionLogService');

/**
 * Admin approval, switched on or off by an admin (Settings → Approvals).
 *
 * On: new restaurants and shops, host applications, taxi drivers, vendor type
 * changes and finished host events wait for an admin, as before.
 * Off (the starting value while people try the system): each of them goes
 * through straight away, with the same effects an admin approval has, and
 * switching off also lets through everything already waiting.
 *
 * Payouts and withdrawals are money, not approvals: they always stay with
 * the admin. Rejected and suspended accounts are never touched.
 */
class ApprovalSettingsService {
  #required = config.approvals.requiredByDefault;
  #updatedAt = null;

  async load() {
    const row = await ApprovalSettings.findOne({ key: 'primary' }).lean();
    if (row) {
      this.#required = row.required;
      this.#updatedAt = row.updated_at ?? null;
    }
    return this.get();
  }

  /** True when an admin must approve. */
  required() {
    return this.#required;
  }

  get() {
    return { required: this.#required, updated_at: this.#updatedAt };
  }

  /** For tests: set the value in memory only. */
  setForTests(required) {
    this.#required = Boolean(required);
  }

  async update(admin, body = {}, req) {
    if (typeof body.required !== 'boolean') {
      throw ApiError.badRequest('Say whether admin approval is required (true or false).', { required: 'expected true or false' });
    }
    const row = await ApprovalSettings.findOneAndUpdate(
      { key: 'primary' },
      { $set: { required: body.required, updated_by: admin?._id || null }, $setOnInsert: { key: 'primary' } },
      { upsert: true, returnDocument: 'after' }
    ).lean();
    const was = this.#required;
    this.#required = row.required;
    this.#updatedAt = row.updated_at ?? null;
    const released = this.#required ? null : await this.releaseWaiting(admin);
    await adminActionLogService.record(admin, {
      action: this.#required ? 'settings.approvals_on' : 'settings.approvals_off',
      target_type: 'system',
      target_id: 'approvals',
      target_label: 'Admin approval',
      metadata: { from: was, to: this.#required, ...(released ? { released } : {}) },
    }, req);
    return { ...this.get(), ...(released ? { released } : {}) };
  }

  /**
   * Lets through everything waiting for an admin, with the effects of an
   * approval. Safe to run again (only "waiting" records are changed).
   */
  async releaseWaiting(admin = null) {
    const released = { businesses: 0, hosts: 0, taxi_drivers: 0, type_changes: 0, host_events: 0 };

    const vendors = await Vendor.find({ verification_status: 'pending', deleted_at: null }).select('_id').lean();
    for (const vendor of vendors) {
      if (await this.approveBusiness(vendor._id)) released.businesses += 1;
    }

    const hostService = require('./hostService');
    const hosts = await Host.find({ status: 'pending' }).select('_id').lean();
    for (const host of hosts) {
      await hostService.approve(admin, String(host._id), 'approved');
      released.hosts += 1;
    }

    const { TaxiDriver } = require('../models');
    const taxiService = require('./taxi/taxiService');
    const drivers = await TaxiDriver.find({ status: 'pending' }).select('_id').lean();
    for (const driver of drivers) {
      const done = await taxiService.reviewDriver(admin, driver._id, { decision: 'approve' }).catch(() => null);
      if (done) released.taxi_drivers += 1;
    }

    const adminVendorService = require('./adminVendorService');
    const requests = await Vendor.find({ 'vendor_type_request.vendor_type': { $ne: null }, deleted_at: null }).select('_id').lean();
    for (const vendor of requests) {
      const done = await adminVendorService.setType(String(vendor._id), { decision: 'approve' }, admin).catch(() => null);
      if (done) released.type_changes += 1;
    }

    const events = await HostEvent.find({ status: 'completed_pending_verification' }).select('_id').lean();
    for (const event of events) {
      const done = await hostService.verifyEvent(admin, String(event._id)).catch(() => null);
      if (done) released.host_events += 1;
    }
    return released;
  }

  /**
   * A waiting restaurant or shop becomes approved, as when an admin approves
   * it (active, reasons cleared, the owner told). Returns false when it was
   * no longer waiting.
   */
  async approveBusiness(vendorId) {
    const updated = await Vendor.findOneAndUpdate(
      { _id: vendorId, verification_status: 'pending' },
      { $set: { verification_status: 'approved', is_active: true, rejection_reason: '', suspension_reason: '', suspended_at: null } },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) return false;
    const orderNotifications = require('./orderNotifications');
    runInBackground('approvalSettingsService: vendorAccount', orderNotifications.vendorAccount(String(vendorId), 'approved', ''));
    return true;
  }
}

module.exports = new ApprovalSettingsService();
