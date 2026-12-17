const { test } = require('node:test');
const assert = require('node:assert/strict');
const { HostEarning, HostWithdrawal, HostReferralCode, Invoice } = require('../../src/models');
const hostService = require('../../src/services/hostService');
const referralService = require('../../src/services/referralService');

const original = (object, key) => object[key];
const restore = (object, key, value) => {
  object[key] = value;
};

test('parallel host withdrawal requests cannot reserve the same earnings', async (t) => {
  const savedFind = original(HostEarning, 'find');
  const savedAggregate = original(HostEarning, 'aggregate');
  const savedUpdateMany = original(HostEarning, 'updateMany');
  const savedCreate = original(HostWithdrawal, 'create');
  const savedForCustomer = original(hostService, 'forCustomer');
  const earnings = [
    { _id: 'earning-1', amount_rwf: 3000, business_charge_rwf: 3000, status: 'available', withdrawal_id: null },
    { _id: 'earning-2', amount_rwf: 2000, business_charge_rwf: 2000, status: 'available', withdrawal_id: null },
  ];
  const withdrawals = [];
  t.after(() => {
    restore(HostEarning, 'find', savedFind);
    restore(HostEarning, 'aggregate', savedAggregate);
    restore(HostEarning, 'updateMany', savedUpdateMany);
    restore(HostWithdrawal, 'create', savedCreate);
    restore(hostService, 'forCustomer', savedForCustomer);
  });

  hostService.forCustomer = async () => ({ _id: 'host-1', status: 'approved', payout_details: {} });
  // Funded earnings (business paid them in) for the payout; no refund debts to keep back.
  HostEarning.find = (filter) => (filter.recovery_due_rwf
    ? { select: () => ({ lean: async () => [] }) }
    : { lean: async () => earnings.map((earning) => ({ ...earning })) });
  HostEarning.aggregate = async () => [];
  HostEarning.updateMany = async (filter, update) => {
    const ids = new Set((filter._id?.$in || []).map(String));
    const matches = earnings.filter((earning) =>
      (!filter._id || ids.has(String(earning._id))) &&
      (!filter.status || earning.status === filter.status) &&
      (!filter.withdrawal_id || String(earning.withdrawal_id) === String(filter.withdrawal_id))
    );
    for (const earning of matches) {
      Object.assign(earning, update.$set);
    }
    return { matchedCount: matches.length, modifiedCount: matches.length };
  };
  HostWithdrawal.create = async (documents) => {
    const created = documents.map((document) => ({ ...document }));
    withdrawals.push(...created);
    return created;
  };

  const results = await Promise.allSettled([
    hostService.requestWithdrawal({}, { amount_rwf: 5000 }),
    hostService.requestWithdrawal({}, { amount_rwf: 5000 }),
  ]);

  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  assert.equal(withdrawals.length, 1);
  assert.ok(earnings.every((earning) => earning.status === 'approved'));
  assert.ok(earnings.every((earning) => String(earning.withdrawal_id) === String(withdrawals[0]._id)));
});

test('host withdrawal rejects fractional RWF amounts instead of rounding', async (t) => {
  const savedForCustomer = original(hostService, 'forCustomer');
  t.after(() => restore(hostService, 'forCustomer', savedForCustomer));
  hostService.forCustomer = async () => ({ _id: 'host-1', status: 'approved', payout_details: {} });

  await assert.rejects(
    hostService.requestWithdrawal({}, { amount_rwf: 10.5 }),
    (error) => error.code === 'VALIDATION_ERROR' || error.status === 400
  );
});

test('repeated invoice referral attachment increments a code redemption once', async (t) => {
  const savedInvoiceUpdate = original(Invoice, 'updateOne');
  const savedCodeFind = original(HostReferralCode, 'findById');
  const savedCodeUpdate = original(HostReferralCode, 'updateOne');
  let countedAt = null;
  let redemptionCount = 0;
  const invoice = {
    _id: 'invoice-1',
    host_referral: { referral_code_id: 'code-1' },
  };
  t.after(() => {
    restore(Invoice, 'updateOne', savedInvoiceUpdate);
    restore(HostReferralCode, 'findById', savedCodeFind);
    restore(HostReferralCode, 'updateOne', savedCodeUpdate);
  });

  Invoice.updateOne = async (filter, update) => {
    if (update.$set['host_referral.redemption_counted_at'] === null) {
      if (countedAt?.getTime() !== filter['host_referral.redemption_counted_at']?.getTime()) return { modifiedCount: 0 };
      countedAt = null;
      return { modifiedCount: 1 };
    }
    if (countedAt) return { modifiedCount: 0 };
    countedAt = update.$set['host_referral.redemption_counted_at'];
    return { modifiedCount: 1 };
  };
  HostReferralCode.findById = () => ({
    select: () => ({ lean: async () => ({ usage_limit: 1 }) }),
  });
  HostReferralCode.updateOne = async (filter) => {
    if (filter.redemption_count?.$lt != null && redemptionCount >= filter.redemption_count.$lt) {
      return { modifiedCount: 0 };
    }
    redemptionCount += 1;
    return { modifiedCount: 1 };
  };

  await Promise.all([
    referralService.attachInvoiceRedemption(invoice),
    referralService.attachInvoiceRedemption(invoice),
  ]);

  assert.equal(redemptionCount, 1);
});

test('refunding a paid referral earning records its recovery amount once', async (t) => {
  const savedFindOne = original(HostEarning, 'findOne');
  const savedUpdateOne = original(HostEarning, 'updateOne');
  const savedFindOneAndUpdate = original(HostEarning, 'findOneAndUpdate');
  let recoveryDue = 0;
  const paidAmount = 4200;
  t.after(() => {
    restore(HostEarning, 'findOne', savedFindOne);
    restore(HostEarning, 'updateOne', savedUpdateOne);
    restore(HostEarning, 'findOneAndUpdate', savedFindOneAndUpdate);
  });

  // Already paid out: nothing unpaid to reverse (so nothing to give back to the business).
  HostEarning.findOneAndUpdate = () => ({ lean: async () => null });

  HostEarning.findOne = (filter) => ({
    select: () => ({
      lean: async () => filter.status === 'paid' && recoveryDue === 0 ? { amount_rwf: paidAmount } : null,
    }),
  });
  HostEarning.updateOne = async (filter, update) => {
    if (update.$set?.recovery_due_rwf != null && recoveryDue === 0) {
      recoveryDue = update.$set.recovery_due_rwf;
      return { modifiedCount: 1 };
    }
    return { modifiedCount: 0 };
  };

  await referralService.reverseEarning('customer_referral', 'order-1', 'Order refunded');
  await referralService.reverseEarning('customer_referral', 'order-1', 'Order refunded');

  assert.equal(recoveryDue, paidAmount);
});
