const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  REFERRAL_EXPIRY_MS,
  referralExpiryAt,
  referralAmountRwf,
  eventAttendanceAmountRwf,
  hostWithdrawableRwf,
} = require('../../src/services/referralMath');

test('referral code expiry is exactly 24 hours', () => {
  const created = new Date('2026-12-16T12:00:00.000Z');
  const expires = referralExpiryAt(created);
  assert.equal(expires.toISOString(), '2026-12-17T12:00:00.000Z');
  assert.equal(expires.getTime() - created.getTime(), REFERRAL_EXPIRY_MS);
});

test('referral commission supports fixed and percent terms with whole RWF rounding', () => {
  assert.equal(referralAmountRwf({ referral_type: 'fixed', referral_amount: 3501 }, 99999), 3501);
  assert.equal(referralAmountRwf({ referral_type: 'percent', referral_amount: 7.5 }, 10033), 752);
  assert.equal(referralAmountRwf({ referral_type: 'fixed', referral_amount: -20 }, 100), 0);
  assert.equal(referralAmountRwf({}, 100), 0);
});

test('event compensation supports fixed and attendance terms', () => {
  assert.equal(eventAttendanceAmountRwf({ type: 'fixed', amount: 50000 }, 20), 50000);
  assert.equal(eventAttendanceAmountRwf({ type: 'attendance', amount: 2500 }, 20), 50000);
  assert.equal(eventAttendanceAmountRwf({ type: 'none', amount: 50000 }, 20), 0);
});

test('paid refund recoveries reduce host withdrawable balance without going negative', () => {
  assert.equal(hostWithdrawableRwf(25000, 4000), 21000);
  assert.equal(hostWithdrawableRwf(3000, 4000), 0);
  assert.equal(hostWithdrawableRwf(25000.4, 4000.2), 21000);
});
