const test = require('node:test');
const assert = require('node:assert/strict');
const { AccountIdentity, Host, Vendor, WorkspaceMembership } = require('../../src/models');
const identityService = require('../../src/services/identityService');

const phone = '+250788123456';

test('links a vendor to the identity proven by its verified phone', async (t) => {
  const identity = { _id: 'identity-1', phone, vendor_ids: [] };
  const queries = [];
  t.mock.method(AccountIdentity, 'findOne', async (query) => {
    queries.push(query);
    if (query.phone === phone) return identity;
    return null;
  });
  t.mock.method(AccountIdentity, 'create', async () => {
    throw new Error('an existing phone identity should be reused');
  });
  t.mock.method(AccountIdentity, 'updateOne', async (_filter, update) => {
    if (update.$addToSet?.vendor_ids) identity.vendor_ids.push(update.$addToSet.vendor_ids);
  });
  t.mock.method(AccountIdentity, 'findById', async () => identity);
  t.mock.method(WorkspaceMembership, 'updateOne', async () => ({}));
  // Linking the phone's other accounts needs a database; the API tests cover it.
  t.mock.method(identityService, 'linkVerified', async () => {});

  await identityService.ensureVendor(
    { _id: 'vendor-1', phone, email: 'different-address@example.test' },
    { type: 'phone', value: phone },
  );

  assert.ok(queries.some((query) => query.phone === phone));
  assert.deepEqual(identity.vendor_ids, ['vendor-1']);
});

test('refuses to merge a workspace already linked to a different identity', async (t) => {
  const linkedIdentity = { _id: 'identity-1', phone: '+250788000001', vendor_ids: ['vendor-1'] };
  const phoneIdentity = { _id: 'identity-2', phone, vendor_ids: [] };
  t.mock.method(AccountIdentity, 'findOne', async (query) => {
    if (query.$or) return linkedIdentity;
    if (query.phone === phone) return phoneIdentity;
    return null;
  });
  t.mock.method(AccountIdentity, 'create', async () => {
    throw new Error('conflicting identities must not be merged');
  });

  await assert.rejects(
    identityService.ensureVendor({ _id: 'vendor-1' }, { type: 'phone', value: phone }),
    { code: 'IDENTITY_CONFLICT' },
  );
});

test('marks invited workspaces in the identity response', async (t) => {
  t.mock.method(Host, 'findOne', () => ({ select: () => ({ lean: async () => null }) }));
  t.mock.method(WorkspaceMembership, 'find', () => ({
    sort: () => ({ lean: async () => [{
      _id: 'membership-1',
      workspace_type: 'vendor',
      workspace_id: 'vendor-1',
      role: 'employee',
      status: 'invited',
    }] }),
  }));
  t.mock.method(Vendor, 'find', () => ({
    select: () => ({
      lean: async () => [{ _id: 'vendor-1', name: 'Kitchen', vendor_type: 'food' }],
    }),
  }));

  const result = await identityService.serialize({ _id: 'identity-1' });

  assert.equal(result.workspaces[0].membership_status, 'invited');
});
