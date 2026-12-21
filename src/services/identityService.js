const mongoose = require('mongoose');
const ApiError = require('../utils/ApiError');
const { normalizePhone } = require('../utils/validators');
const {
  AccountIdentity,
  WorkspaceMembership,
  Customer,
  Vendor,
  Driver,
  KitchenStaff,
  Host,
} = require('../models');

const cleanEmail = (value) => {
  const email = String(value || '').trim().toLowerCase();
  return email || null;
};

const identityForVerifiedAccount = async ({
  phone = null,
  email = null,
  matchBy = null,
  customerId = null,
  vendorId = null,
  driverId = null,
  hostId = null,
}) => {
  const accountConditions = [];
  if (customerId) accountConditions.push({ customer_id: customerId });
  if (vendorId) accountConditions.push({ vendor_ids: vendorId });
  if (driverId) accountConditions.push({ driver_id: driverId });
  if (hostId) accountConditions.push({ host_id: hostId });

  const accountIdentity = accountConditions.length
    ? await AccountIdentity.findOne({ $or: accountConditions })
    : null;
  const identifierIdentity = matchBy === 'phone' && phone
    ? await AccountIdentity.findOne({ phone })
    : matchBy === 'email' && email
      ? await AccountIdentity.findOne({ email })
      : null;

  if (accountIdentity && identifierIdentity && String(accountIdentity._id) !== String(identifierIdentity._id)) {
    throw ApiError.conflict('These account records cannot be safely linked.', 'IDENTITY_CONFLICT');
  }

  let identity = accountIdentity || identifierIdentity;

  if (!identity) {
    identity = await AccountIdentity.create({
      ...(matchBy === 'phone' && phone ? { phone } : {}),
      ...(matchBy === 'email' && email ? { email } : {}),
      ...(customerId ? { customer_id: customerId } : {}),
      ...(vendorId ? { vendor_ids: [vendorId] } : {}),
      ...(driverId ? { driver_id: driverId } : {}),
      ...(hostId ? { host_id: hostId } : {}),
    }).catch((error) => {
      if (error?.code === 11000) throw ApiError.conflict('This identity is already linked to another account.', 'IDENTITY_CONFLICT');
      throw error;
    });
  } else {
    const conflicting =
      (customerId && identity.customer_id && String(identity.customer_id) !== String(customerId)) ||
      (driverId && identity.driver_id && String(identity.driver_id) !== String(driverId)) ||
      (hostId && identity.host_id && String(identity.host_id) !== String(hostId));
    if (conflicting) throw ApiError.conflict('These account records cannot be safely linked.', 'IDENTITY_CONFLICT');

    const $set = {};
    if (matchBy === 'phone' && phone && !identity.phone) $set.phone = phone;
    if (matchBy === 'email' && email && !identity.email) $set.email = email;
    if (customerId && !identity.customer_id) $set.customer_id = customerId;
    if (driverId && !identity.driver_id) $set.driver_id = driverId;
    if (hostId && !identity.host_id) $set.host_id = hostId;
    if (Object.keys($set).length) await AccountIdentity.updateOne({ _id: identity._id }, { $set: $set });
    if (vendorId) await AccountIdentity.updateOne({ _id: identity._id }, { $addToSet: { vendor_ids: vendorId } });
    identity = await AccountIdentity.findById(identity._id);
  }
  return identity;
};

const ownedElsewhere = async (field, id, identityId) =>
  AccountIdentity.exists({ [field]: id, _id: { $ne: identityId } });

const addMembership = (identityId, type, workspaceId, extra = {}) =>
  WorkspaceMembership.updateOne(
    { identity_id: identityId, workspace_type: type, workspace_id: workspaceId },
    {
      ...(extra.$set ? { $set: extra.$set } : {}),
      $setOnInsert: { identity_id: identityId, workspace_type: type, workspace_id: workspaceId, role: extra.role || 'owner', status: 'active' },
    },
    { upsert: true }
  ).catch((error) => {
    if (error?.code !== 11000) throw error;
  });

class IdentityService {
  /**
   * One number, every account: once a phone (or email) is proven with a
   * sign-in code, every customer, business, delivery worker and kitchen team
   * account registered with it joins this identity. Never from a number typed
   * into a profile: only from the identity's own verified phone and email.
   * An account already linked to another identity is left alone.
   */
  async linkVerified(identity) {
    if (!identity) return identity;
    const keys = [];
    if (identity.phone) keys.push({ phone: identity.phone, customerField: 'phone_number' });
    if (identity.email) keys.push({ email: identity.email, customerField: 'email' });
    for (const key of keys) {
      const value = key.phone || key.email;
      const field = key.phone ? 'phone' : 'email';
      const [customer, vendors, driver, staff] = await Promise.all([
        Customer.findOne({ [key.customerField]: value, ...(field === 'email' ? { email_verified_at: { $ne: null } } : {}), is_active: { $ne: false } }).select('_id').lean(),
        Vendor.find({ [field]: value, deleted_at: null }).select('_id').lean(),
        Driver.findOne({ [field]: value, deleted_at: null }).select('_id').lean(),
        KitchenStaff.find({ [field]: value, is_current: true, is_active: true, deleted_at: null }).select('_id vendor_id role_ids').lean(),
      ]);
      if (customer && (!identity.customer_id || String(identity.customer_id) === String(customer._id))
        && !(await ownedElsewhere('customer_id', customer._id, identity._id))) {
        if (!identity.customer_id) await AccountIdentity.updateOne({ _id: identity._id, customer_id: null }, { $set: { customer_id: customer._id } });
        identity.customer_id = customer._id;
        await addMembership(identity._id, 'customer', customer._id);
      }
      for (const vendor of vendors) {
        if (await ownedElsewhere('vendor_ids', vendor._id, identity._id)) continue;
        await AccountIdentity.updateOne({ _id: identity._id }, { $addToSet: { vendor_ids: vendor._id } });
        await addMembership(identity._id, 'vendor', vendor._id);
      }
      if (driver && (!identity.driver_id || String(identity.driver_id) === String(driver._id))
        && !(await ownedElsewhere('driver_id', driver._id, identity._id))) {
        if (!identity.driver_id) await AccountIdentity.updateOne({ _id: identity._id, driver_id: null }, { $set: { driver_id: driver._id } });
        identity.driver_id = driver._id;
        await addMembership(identity._id, 'driver', driver._id);
      }
      for (const member of staff) {
        // Owners keep their owner workspace; a team account is added only
        // where this person is not already the owner.
        const owner = await WorkspaceMembership.exists({ identity_id: identity._id, workspace_type: 'vendor', workspace_id: member.vendor_id, role: 'owner' });
        if (owner) continue;
        await addMembership(identity._id, 'vendor', member.vendor_id, {
          role: 'employee',
          $set: { staff_id: member._id, permissions: (member.role_ids || []).map(String) },
        });
      }
    }
    return identity;
  }

  /**
   * The identity behind a signed-in token. Customers: their verified phone or
   * email. Businesses and delivery workers: the identity they were linked to
   * by a sign-in code. Kitchen team members: only their own team identity,
   * never the owner's.
   */
  async identityForActor(actor) {
    let identity = null;
    if (actor.type === 'customer') return this.ensureCustomer(actor.account);
    if (actor.type === 'vendor' && actor.staff) {
      const membership = await WorkspaceMembership.findOne({
        workspace_type: 'vendor',
        workspace_id: actor.account._id,
        staff_id: actor.staff._id,
        status: 'active',
      }).lean();
      identity = membership ? await AccountIdentity.findById(membership.identity_id) : null;
    } else if (actor.type === 'vendor') {
      identity = await AccountIdentity.findOne({ vendor_ids: actor.account._id });
    } else if (actor.type === 'driver') {
      identity = await AccountIdentity.findOne({ driver_id: actor.account._id });
    } else {
      throw ApiError.forbidden('This account cannot switch workspaces.', 'WORKSPACE_SWITCH_UNAVAILABLE');
    }
    if (!identity) {
      throw ApiError.forbidden('Sign in again with the code sent to your phone to see all your accounts.', 'IDENTITY_NOT_LINKED');
    }
    return this.linkVerified(identity);
  }

  async ensureCustomer(customer) {
    const phone = customer.phone_number ? normalizePhone(customer.phone_number) : null;
    const email = customer.email_verified_at ? cleanEmail(customer.email) : null;
    if (!phone && !email) {
      // A username + password account (My Neighbour) without a phone yet:
      // its own identity, joined to the others once a phone is verified.
      if (customer.username) {
        const identity = await identityForVerifiedAccount({ customerId: customer._id });
        await addMembership(identity._id, 'customer', customer._id);
        return identity;
      }
      throw new ApiError(400, 'IDENTITY_VERIFICATION_REQUIRED', 'A verified phone or email is required for this identity.');
    }
    const identity = await identityForVerifiedAccount({
      phone,
      email,
      matchBy: phone ? 'phone' : 'email',
      customerId: customer._id,
    });
    await addMembership(identity._id, 'customer', customer._id);
    return this.linkVerified(identity);
  }

  async ensureVendor(vendor, verifiedIdentifier) {
    const { phone, email, matchBy } = this.#verifiedIdentifier(verifiedIdentifier);
    const identity = matchBy
      ? await identityForVerifiedAccount({ phone, email, matchBy, vendorId: vendor._id })
      : await AccountIdentity.findOne({ vendor_ids: vendor._id });
    if (!identity) throw ApiError.forbidden('Sign in to this workspace with a verified code before switching accounts.', 'IDENTITY_NOT_LINKED');
    await WorkspaceMembership.updateOne(
      { identity_id: identity._id, workspace_type: 'vendor', workspace_id: vendor._id },
      { $setOnInsert: { identity_id: identity._id, workspace_type: 'vendor', workspace_id: vendor._id, role: 'owner', status: 'active' } },
      { upsert: true }
    );
    return matchBy ? this.linkVerified(identity) : identity;
  }

  async ensureDriver(driver, verifiedIdentifier) {
    const { phone, email, matchBy } = this.#verifiedIdentifier(verifiedIdentifier);
    const identity = matchBy
      ? await identityForVerifiedAccount({ phone, email, matchBy, driverId: driver._id })
      : await AccountIdentity.findOne({ driver_id: driver._id });
    if (!identity) throw ApiError.forbidden('Sign in to this workspace with a verified code before switching accounts.', 'IDENTITY_NOT_LINKED');
    await WorkspaceMembership.updateOne(
      { identity_id: identity._id, workspace_type: 'driver', workspace_id: driver._id },
      { $setOnInsert: { identity_id: identity._id, workspace_type: 'driver', workspace_id: driver._id, role: 'owner', status: 'active' } },
      { upsert: true }
    );
    return matchBy ? this.linkVerified(identity) : identity;
  }

  async ensureStaff(vendor, staff, verifiedIdentifier) {
    const { phone, email, matchBy } = this.#verifiedIdentifier(verifiedIdentifier);
    if (!matchBy) throw new ApiError(400, 'IDENTITY_VERIFICATION_REQUIRED', 'A verified phone or email is required for this workspace.');
    const identity = await identityForVerifiedAccount({ phone, email, matchBy });
    await WorkspaceMembership.updateOne(
      { identity_id: identity._id, workspace_type: 'vendor', workspace_id: vendor._id },
      {
        $set: {
          staff_id: staff._id,
          permissions: staff.role_ids ? staff.role_ids.map(String) : [],
        },
        $setOnInsert: {
          identity_id: identity._id,
          workspace_type: 'vendor',
          workspace_id: vendor._id,
          role: 'employee',
          status: 'active',
        },
      },
      { upsert: true }
    );
    return this.linkVerified(identity);
  }

  #verifiedIdentifier(identifier) {
    if (identifier?.type === 'phone' && identifier.value) {
      return { phone: normalizePhone(identifier.value), email: null, matchBy: 'phone' };
    }
    if (identifier?.type === 'email' && identifier.value) {
      return { phone: null, email: cleanEmail(identifier.value), matchBy: 'email' };
    }
    return { phone: null, email: null, matchBy: null };
  }

  async forCustomer(customer) {
    return this.ensureCustomer(customer);
  }

  async me(customer) {
    const identity = await this.ensureCustomer(customer);
    return this.serialize(identity);
  }

  async meForActor(actor) {
    const identity = await this.identityForActor(actor);
    return this.serialize(identity, actor);
  }

  /**
   * POST /identity/businesses — a signed-in owner registers another restaurant
   * or shop on their own verified phone, without a new number. The business
   * goes through the same checks and admin approval as any new business.
   */
  async addBusiness(actor, body = {}, files = {}) {
    if (actor.staff) throw ApiError.forbidden('Only the owner can add a business. Sign in with your own account.', 'WORKSPACE_FORBIDDEN');
    const identity = await this.identityForActor(actor);
    if (!identity.phone) {
      throw new ApiError(400, 'PHONE_REQUIRED', 'Add and verify a phone number on your account first: your businesses use it.');
    }
    const result = await require('./vendorAuthService').register({ ...body, phone: identity.phone }, files, { ownerIdentity: identity });
    const vendorId = result.vendor.id;
    await AccountIdentity.updateOne({ _id: identity._id }, { $addToSet: { vendor_ids: vendorId } });
    await addMembership(identity._id, 'vendor', vendorId);
    return { vendor: result.vendor, ...(await this.serialize(await AccountIdentity.findById(identity._id), actor)) };
  }

  async serialize(identity, actor = null) {
    const { serviceOf, vendorTypeLabel } = require('../config/vendorTypes');
    const memberships = await WorkspaceMembership.find({
      identity_id: identity._id,
      status: { $in: ['active', 'invited'] },
    }).sort({ created_at: 1 }).lean();
    const ids = (type) => memberships.filter((m) => m.workspace_type === type).map((m) => m.workspace_id);
    const [vendors, hosts, drivers, customer, host] = await Promise.all([
      ids('vendor').length ? Vendor.find({ _id: { $in: ids('vendor') }, deleted_at: null }).select('name vendor_type verification_status is_active').lean() : [],
      ids('host').length ? Host.find({ _id: { $in: ids('host') } }).lean() : [],
      ids('driver').length ? Driver.find({ _id: { $in: ids('driver') }, deleted_at: null }).select('name').lean() : [],
      identity.customer_id ? Customer.findById(identity.customer_id).select('name').lean() : null,
      Host.findOne({ identity_id: identity._id }).select('status name rejection_reason').lean(),
    ]);
    const byId = (rows) => new Map(rows.map((row) => [String(row._id), row]));
    const vendorById = byId(vendors);
    const hostById = byId(hosts);
    const driverById = byId(drivers);
    // The workspace this token is signed in to, so the list can mark it.
    const currentKey = actor
      ? actor.type === 'customer'
        ? `customer:${actor.account._id}`
        : `${actor.type}:${actor.account._id}`
      : null;

    const workspaces = memberships.map((membership) => {
      const id = String(membership.workspace_id);
      const base = {
        id: String(membership._id),
        type: membership.workspace_type,
        workspace_id: id,
        role: membership.role,
        membership_status: membership.status,
        current: currentKey === `${membership.workspace_type}:${id}`,
      };
      if (membership.workspace_type === 'vendor') {
        const vendor = vendorById.get(id);
        if (!vendor) return null;
        const service = serviceOf(vendor.vendor_type);
        return {
          ...base,
          name: vendor.name,
          vendor_type: vendor.vendor_type,
          service,
          label: `${vendorTypeLabel(vendor.vendor_type)}${membership.role === 'employee' ? ' · team' : ''}`,
          status: vendor.verification_status === 'approved' ? null : vendor.verification_status,
          permissions: membership.permissions || [],
        };
      }
      if (membership.workspace_type === 'host') {
        const row = hostById.get(id);
        if (!row) return null;
        return { ...base, name: row.name, label: 'Host', status: row.status, current: false };
      }
      if (membership.workspace_type === 'driver') {
        const driver = driverById.get(id);
        if (!driver) return null;
        return { ...base, name: driver.name, label: 'Delivery worker' };
      }
      if (membership.workspace_type === 'customer') {
        return { ...base, name: customer?.name || 'My account', label: 'Customer' };
      }
      return null;
    }).filter(Boolean);

    return {
      identity: {
        id: String(identity._id),
        phone: identity.phone,
        email: identity.email,
        status: identity.status,
      },
      // The host application, whatever its state (a workspace once approved).
      host: host ? { id: String(host._id), status: host.status, name: host.name, rejection_reason: host.rejection_reason || '' } : null,
      can_add_business: Boolean(identity.phone),
      workspaces,
    };
  }

  async switch(actor, membershipId) {
    if (!mongoose.isValidObjectId(membershipId)) throw new ApiError(400, 'INVALID_WORKSPACE', 'Invalid workspace.');
    const identity = await this.identityForActor(actor);
    const membership = await WorkspaceMembership.findOne({
      _id: membershipId,
      identity_id: identity._id,
      status: 'active',
    }).lean();
    if (!membership) throw ApiError.forbidden('You do not have access to that workspace.', 'WORKSPACE_FORBIDDEN');
    const result = await this.serializeWorkspace(identity, membership);
    let session;
    if (membership.workspace_type === 'vendor') {
      if (membership.role === 'employee' && !membership.staff_id) {
        throw ApiError.forbidden('This team workspace needs a fresh sign-in before it can be switched to.', 'WORKSPACE_SWITCH_UNAVAILABLE');
      }
      const vendor = await Vendor.findOne({ _id: membership.workspace_id, deleted_at: null }).lean();
      if (!vendor) throw ApiError.notFound('Workspace no longer exists.', 'WORKSPACE_NOT_FOUND');
      session = await require('./vendorAuthService').createWorkspaceSession(vendor, {
        staffId: membership.role === 'employee' ? membership.staff_id : null,
      });
    } else if (membership.workspace_type === 'driver') {
      const driver = await Driver.findOne({ _id: membership.workspace_id, deleted_at: null }).lean();
      if (!driver) throw ApiError.notFound('Workspace no longer exists.', 'WORKSPACE_NOT_FOUND');
      session = await require('./driverAuthService').createWorkspaceSession(driver);
    } else if (membership.workspace_type === 'customer' || membership.workspace_type === 'host') {
      if (!identity.customer_id) throw ApiError.forbidden('A customer account is required for this workspace.', 'WORKSPACE_SWITCH_UNAVAILABLE');
      const customer = await Customer.findOne({ _id: identity.customer_id, is_active: { $ne: false } }).lean();
      if (!customer) throw ApiError.notFound('Workspace no longer exists.', 'WORKSPACE_NOT_FOUND');
      session = await require('./authService').createWorkspaceSession(customer);
    } else {
      throw ApiError.forbidden('This workspace cannot be switched to from here.', 'WORKSPACE_SWITCH_UNAVAILABLE');
    }
    return { ...result, ...session };
  }

  async serializeWorkspace(identity, membership) {
    if (membership.workspace_type === 'vendor') {
      const vendor = await Vendor.findOne({ _id: membership.workspace_id, deleted_at: null }).lean();
      if (!vendor) throw ApiError.notFound('Workspace no longer exists.', 'WORKSPACE_NOT_FOUND');
      return {
        workspace: { type: 'vendor', workspace_id: String(vendor._id), name: vendor.name, role: membership.role, permissions: membership.permissions || [] },
      };
    }
    if (membership.workspace_type === 'host') {
      const host = await Host.findById(membership.workspace_id).lean();
      if (!host || host.status !== 'approved') throw ApiError.forbidden('This host workspace is not approved.', 'HOST_NOT_APPROVED');
      return { workspace: { type: 'host', workspace_id: String(host._id), name: host.name, role: membership.role, status: host.status } };
    }
    if (membership.workspace_type === 'driver') {
      const driver = await Driver.findOne({ _id: membership.workspace_id, deleted_at: null }).lean();
      if (!driver) throw ApiError.notFound('Workspace no longer exists.', 'WORKSPACE_NOT_FOUND');
      return { workspace: { type: 'driver', workspace_id: String(driver._id), name: driver.name, role: membership.role } };
    }
    return { workspace: { type: 'customer', workspace_id: String(identity.customer_id), name: 'Customer', role: 'owner' } };
  }
}

module.exports = new IdentityService();
