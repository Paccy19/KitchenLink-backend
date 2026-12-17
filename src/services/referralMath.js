const REFERRAL_EXPIRY_MS = 24 * 60 * 60 * 1000;

const roundRwf = (value) => Math.max(0, Math.round(Number(value) || 0));
const hostWithdrawableRwf = (availableRwf, recoveryDueRwf) =>
  Math.max(0, roundRwf(availableRwf) - roundRwf(recoveryDueRwf));

const referralExpiryAt = (createdAt) => new Date(new Date(createdAt).getTime() + REFERRAL_EXPIRY_MS);

const referralAmountRwf = (terms, subtotalRwf) => {
  if (terms?.referral_type === 'fixed') return roundRwf(terms.referral_amount);
  if (terms?.referral_type === 'percent') {
    return roundRwf((roundRwf(subtotalRwf) * Number(terms.referral_amount || 0)) / 100);
  }
  return 0;
};

const eventAttendanceAmountRwf = (terms, actualAttendance) => {
  if (terms?.type === 'fixed') return roundRwf(terms.amount);
  if (terms?.type === 'attendance') return roundRwf((Number(actualAttendance) || 0) * roundRwf(terms.amount));
  return 0;
};

module.exports = {
  REFERRAL_EXPIRY_MS,
  roundRwf,
  hostWithdrawableRwf,
  referralExpiryAt,
  referralAmountRwf,
  eventAttendanceAmountRwf,
};
