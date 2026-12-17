const { HostEarning } = require('../models');
const vendorRepository = require('../repositories/vendorRepository');
const transactionRepository = require('../repositories/transactionRepository');

/**
 * Hosts are paid by the business they earned from, never by the platform.
 *
 * When a host earning becomes available (a referred order completes, a referred
 * table/counter bill is paid, an event is verified), its amount is taken from
 * that business's KitchenLink balance (`host_charge`). The platform then holds
 * it for the host until an admin pays the host (`host_payout`, cash out).
 *
 *  - Not enough balance: what is there is taken now and the rest is taken from
 *    the business's next earnings (`collectOwed`, after every settlement). The
 *    host can withdraw an earning only once it is fully taken.
 *  - Earning reversed before the host was paid: what was taken goes back to
 *    the business (`host_charge_return`).
 *  - Earning reversed after the host was paid: the host owes it
 *    (`recovery_due_rwf`); it is kept out of the host's next payout and goes
 *    back to the business then (`settleRecoveries`).
 *
 * Books: host money held by the platform =
 *   host_charge - host_charge_return - host_payout   (platformLedgerService).
 */
class HostChargeService {
  /** Take what is still owed on one earning from its business's balance. */
  async charge(earningId) {
    const earning = await HostEarning.findById(earningId).lean();
    if (!earning || !['available', 'approved'].includes(earning.status)) return 0;
    const need = Math.max(0, (earning.amount_rwf || 0) - (earning.business_charge_rwf || 0));
    if (need <= 0) return 0;

    // Atomic: take up to `need` from what the balance holds right now.
    let taken = 0;
    for (let attempt = 0; attempt < 3 && taken === 0; attempt += 1) {
      const vendor = await vendorRepository.findBalance(earning.business_id);
      const take = Math.min(need, Math.max(0, Math.floor(vendor?.available_balance || 0)));
      if (take <= 0) return 0;
      if (await vendorRepository.decrementBalance(earning.business_id, take)) taken = take;
    }
    if (taken <= 0) return 0;

    // Never charge one earning past its amount (two runs at once): give back any excess.
    const updated = await HostEarning.findOneAndUpdate(
      { _id: earning._id, $expr: { $lte: [{ $add: [{ $ifNull: ['$business_charge_rwf', 0] }, taken] }, '$amount_rwf'] } },
      { $inc: { business_charge_rwf: taken } },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) {
      await vendorRepository.incrementBalance(earning.business_id, taken);
      return 0;
    }
    await transactionRepository.create({
      type: 'host_charge',
      direction: 'internal',
      status: 'settled',
      amount_rwf: taken,
      vendor_id: earning.business_id,
      description: earning.source_type === 'customer_referral'
        ? 'Paid to a host for a customer they sent'
        : 'Paid to a host for an event',
      metadata: { host_id: String(earning.host_id), host_earning_id: String(earning._id), source_type: earning.source_type },
    });
    return taken;
  }

  /** The business earned money: take what it still owes its hosts, oldest first. */
  async collectOwed(vendorId) {
    if (!vendorId) return 0;
    const owed = await HostEarning.find({
      business_id: vendorId,
      status: { $in: ['available', 'approved'] },
      $expr: { $lt: [{ $ifNull: ['$business_charge_rwf', 0] }, '$amount_rwf'] },
    }).sort({ created_at: 1 }).select('_id').limit(200).lean();
    let total = 0;
    for (const row of owed) {
      const taken = await this.charge(row._id);
      total += taken;
      if (taken === 0) break; // balance is empty
    }
    return total;
  }

  /** Reversed before the host was paid: give the business back what was taken. */
  async returnCharge(earningId, reason = 'Host earning reversed') {
    const earning = await HostEarning.findOneAndUpdate(
      { _id: earningId, business_charge_rwf: { $gt: 0 }, status: 'reversed' },
      [{ $set: { business_charge_returned_rwf: { $add: [{ $ifNull: ['$business_charge_returned_rwf', 0] }, '$business_charge_rwf'] }, business_charge_rwf: 0, last_returned_rwf: '$business_charge_rwf' } }],
      { returnDocument: 'after' }
    ).lean();
    const amount = earning?.last_returned_rwf || 0;
    if (amount <= 0) return 0;
    await vendorRepository.incrementBalance(earning.business_id, amount);
    await transactionRepository.create({
      type: 'host_charge_return',
      direction: 'internal',
      status: 'settled',
      amount_rwf: amount,
      vendor_id: earning.business_id,
      description: `Returned from a host: ${reason}`,
      metadata: { host_id: String(earning.host_id), host_earning_id: String(earning._id) },
    });
    return amount;
  }

  /** A host payout was sent: cash leaves the platform. */
  async recordPayout(withdrawal) {
    if (!withdrawal?.amount_rwf) return null;
    return transactionRepository.create({
      type: 'host_payout',
      direction: 'debit',
      status: 'settled',
      amount_rwf: withdrawal.amount_rwf,
      reference: withdrawal.reference || '',
      description: 'Payout sent to a host',
      metadata: { host_id: String(withdrawal.host_id), host_withdrawal_id: String(withdrawal._id) },
    });
  }

  /**
   * A payout kept back what the host owed for refunded orders they were already
   * paid for: that money goes back to those businesses and the debts are closed.
   */
  async settleRecoveries(withdrawal) {
    const debts = await HostEarning.find({
      _id: { $in: withdrawal.recovery_earning_ids || [] },
      recovery_withdrawal_id: withdrawal._id,
      recovery_due_rwf: { $gt: 0 },
    }).lean();
    for (const debt of debts) {
      const closed = await HostEarning.findOneAndUpdate(
        { _id: debt._id, recovery_due_rwf: debt.recovery_due_rwf },
        { $set: { recovery_due_rwf: 0, recovered_at: new Date(), recovery_withdrawal_id: null }, $inc: { business_charge_returned_rwf: debt.recovery_due_rwf } },
        { returnDocument: 'after' }
      ).lean();
      if (!closed) continue;
      await vendorRepository.incrementBalance(debt.business_id, debt.recovery_due_rwf);
      await transactionRepository.create({
        type: 'host_charge_return',
        direction: 'internal',
        status: 'settled',
        amount_rwf: debt.recovery_due_rwf,
        vendor_id: debt.business_id,
        description: 'Returned from a host: refunded order',
        metadata: { host_id: String(debt.host_id), host_earning_id: String(debt._id), host_withdrawal_id: String(withdrawal._id) },
      });
    }
  }

  /** Boot: earnings made before businesses paid their hosts are charged now. */
  async collectAll() {
    const vendorIds = await HostEarning.distinct('business_id', {
      status: { $in: ['available', 'approved'] },
      $expr: { $lt: [{ $ifNull: ['$business_charge_rwf', 0] }, '$amount_rwf'] },
    });
    let total = 0;
    for (const vendorId of vendorIds) total += await this.collectOwed(vendorId);
    return total;
  }
}

module.exports = new HostChargeService();
