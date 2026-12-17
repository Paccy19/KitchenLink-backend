const mongoose = require('mongoose');
const config = require('../config');
const { normalizePhone } = require('../utils/validators');
const {
  AccountIdentity,
  WorkspaceMembership,
  Customer,
  Vendor,
  Driver,
  KitchenStaff,
} = require('../models');

const execute = process.argv.includes('--execute');
const dryRun = !execute || process.argv.includes('--dry-run');

const cleanName = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
const cleanEmail = (value) => String(value || '').trim().toLowerCase();

const report = {
  mode: dryRun ? 'dry-run' : 'execute',
  identities_created: 0,
  identities_linked: 0,
  memberships_created: 0,
  conflicts: [],
  customers: 0,
  vendors: 0,
  drivers: 0,
  staff: 0,
};

const findIdentity = async ({ phone = null, email = null, accountKey = null, accountId = null }) => {
  const conditions = [];
  if (phone) conditions.push({ phone });
  if (email) conditions.push({ email });
  if (accountId) conditions.push({ [accountKey]: accountId });
  return conditions.length ? AccountIdentity.findOne({ $or: conditions }).lean() : null;
};

const ensureIdentity = async ({ phone = null, email = null, customerId = null, vendorId = null, driverId = null }) => {
  if (!phone && !email) return { action: 'skipped', reason: 'no verified identifier' };
  const accountKey = customerId ? 'customer_id' : driverId ? 'driver_id' : vendorId ? 'vendor_ids' : null;
  const accountId = customerId || driverId || vendorId || null;
  const found = await findIdentity({ phone, email, accountKey, accountId });
  if (found) {
    if (customerId && found.customer_id && String(found.customer_id) !== String(customerId)) return { action: 'conflict', reason: 'customer conflict' };
    if (driverId && found.driver_id && String(found.driver_id) !== String(driverId)) return { action: 'conflict', reason: 'driver conflict' };
    if (!dryRun) {
      const $set = {};
      if (phone && !found.phone) $set.phone = phone;
      if (email && !found.email) $set.email = email;
      if (customerId && !found.customer_id) $set.customer_id = customerId;
      if (driverId && !found.driver_id) $set.driver_id = driverId;
      if (Object.keys($set).length) await AccountIdentity.updateOne({ _id: found._id }, { $set: $set });
      if (vendorId) await AccountIdentity.updateOne({ _id: found._id }, { $addToSet: { vendor_ids: vendorId } });
    }
    report.identities_linked += 1;
    return { action: 'linked', id: found._id };
  }

  report.identities_created += 1;
  if (dryRun) return { action: 'would-create' };
  const identity = await AccountIdentity.create({
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
    ...(customerId ? { customer_id: customerId } : {}),
    ...(vendorId ? { vendor_ids: [vendorId] } : {}),
    ...(driverId ? { driver_id: driverId } : {}),
  });
  return { action: 'created', id: identity._id };
};

const ensureMembership = async (identityId, type, workspaceId, role = 'owner', permissions = [], staffId = null) => {
  if (!identityId) return;
  if (dryRun) {
    report.memberships_created += 1;
    return;
  }
  await WorkspaceMembership.updateOne(
    { identity_id: identityId, workspace_type: type, workspace_id: workspaceId },
    { $setOnInsert: { identity_id: identityId, workspace_type: type, workspace_id: workspaceId, role, permissions, ...(staffId ? { staff_id: staffId } : {}), status: 'active' } },
    { upsert: true }
  );
  report.memberships_created += 1;
};

const run = async () => {
  await mongoose.connect(config.mongoUri);
  try {
    const customers = await Customer.find({ erased_at: null }).lean();
    report.customers = customers.length;
    for (const customer of customers) {
      let phone = null;
      let email = null;
      try {
        if (customer.phone_number) phone = normalizePhone(customer.phone_number);
      } catch {}
      if (customer.email_verified_at && customer.email) email = cleanEmail(customer.email);
      const result = await ensureIdentity({ phone, email, customerId: customer._id });
      if (result.action === 'conflict') report.conflicts.push({ account: 'customer', id: String(customer._id), reason: result.reason });
      if (result.action === 'linked' || result.action === 'created') await ensureMembership(result.id, 'customer', customer._id);
    }

    const vendors = await Vendor.find({ deleted_at: null }).lean();
    report.vendors = vendors.length;
    for (const vendor of vendors) {
      let phone = null;
      try {
        if (vendor.phone) phone = normalizePhone(vendor.phone);
      } catch {}
      const email = cleanEmail(vendor.email);
      const customerCandidates = await Customer.find({
        $or: [
          ...(phone ? [{ phone_number: phone }] : []),
          ...(email ? [{ email, email_verified_at: { $ne: null } }] : []),
        ],
      }).lean();

      const evidenceMatch = customerCandidates.find((customer) =>
        cleanName(customer.name) === cleanName(vendor.owner_name)
      );
      if (!evidenceMatch) {
        report.conflicts.push({ account: 'vendor', id: String(vendor._id), reason: 'not linked: same identifier without verified ownership evidence' });
      } else {
        const identity = await ensureIdentity({
          phone: phone || undefined,
          email: email || undefined,
          customerId: evidenceMatch._id,
          vendorId: vendor._id,
        });
        if (identity.action === 'conflict') report.conflicts.push({ account: 'vendor', id: String(vendor._id), reason: identity.reason });
        if (identity.action === 'linked' || identity.action === 'created') await ensureMembership(identity.id, 'vendor', vendor._id);
      }
    }

    const drivers = await Driver.find({ deleted_at: null }).lean();
    report.drivers = drivers.length;
    for (const driver of drivers) {
      let phone = null;
      try {
        if (driver.phone) phone = normalizePhone(driver.phone);
      } catch {}
      const email = cleanEmail(driver.email);
      const candidates = await Customer.find({
        $or: [
          ...(phone ? [{ phone_number: phone }] : []),
          ...(email ? [{ email, email_verified_at: { $ne: null } }] : []),
        ],
      }).lean();
      const evidenceMatch = candidates.find((customer) => cleanName(customer.name) === cleanName(driver.name));
      if (!evidenceMatch) {
        report.conflicts.push({ account: 'driver', id: String(driver._id), reason: 'not linked: same identifier without verified ownership evidence' });
      } else {
        const identity = await ensureIdentity({ phone: phone || undefined, email: email || undefined, customerId: evidenceMatch._id, driverId: driver._id });
        if (identity.action === 'conflict') report.conflicts.push({ account: 'driver', id: String(driver._id), reason: identity.reason });
        if (identity.action === 'linked' || identity.action === 'created') await ensureMembership(identity.id, 'driver', driver._id);
      }
    }

    const staff = await KitchenStaff.find({ is_current: true, deleted_at: null }).lean();
    report.staff = staff.length;
    for (const member of staff) {
      let phone = null;
      try {
        if (member.phone) phone = normalizePhone(member.phone);
      } catch {}
      const email = cleanEmail(member.email);
      if (!phone && !email) continue;
      const identity = await ensureIdentity({ phone: phone || undefined, email: email || undefined });
      if (identity.action === 'linked' || identity.action === 'created') await ensureMembership(identity.id, 'vendor', member.vendor_id, 'employee', [], member._id);
    }

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await mongoose.disconnect();
  }
};

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
