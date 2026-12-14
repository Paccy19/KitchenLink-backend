const { runInBackground, logFailure } = require('../../utils/background');
const crypto = require('crypto');
const config = require('../../config');
const ApiError = require('../../utils/ApiError');
const { normalizePhone } = require('../../utils/validators');
const { TaxiBooking, TaxiDriver, Payment, Refund, Transaction, Withdrawal } = require('../../models');
const paypackService = require('../paypackService');
const notificationService = require('../notificationService');
const { activeProvider } = require('../payoutProviders');

/**
 * TAXI money, in the platform's one set of books (Payment, Refund, Withdrawal,
 * Transaction; platformLedgerService counts it all):
 *
 *   The passenger pays in the app when booking, like any order: mobile money
 *   (Paypack, or simulated in development). The payment books the seat. The
 *   money is HELD until the ride ends: then the driver's share goes to their
 *   taxi balance and the platform keeps its fee (TAXI_PLATFORM_FEE_PERCENT).
 *   (Older bookings paid in cash keep their own rule in settleRide.)
 *
 * Cancellations and no-shows: a fee (a share of the contribution) may go to
 * the driver, the rest is refunded through the normal refunds queue (an admin
 * sends it and records the reference). Drivers are paid out from their balance
 * only when an admin confirms the transfer with its reference.
 */

const P = () => config.taxi.payments;
const platformFee = (amount) => Math.round((amount * P().platformFeePercent) / 100);
const ref = (prefix) => `${prefix}-${Date.now()}-${crypto.randomInt(100000, 999999)}`;
const notify = (ids, payload) => notificationService.notifyCustomers(ids.filter(Boolean), { type: 'taxi_update', ...payload }).catch(logFailure('taxiMoneyService: notifyCustomers', 0));

class TaxiMoneyService {
  policy() {
    return {
      platform_fee_percent: P().platformFeePercent,
      free_cancel_minutes: P().freeCancelMinutes,
      late_cancel_fee_percent: P().lateCancelFeePercent,
      no_show_fee_percent: P().noShowFeePercent,
      dispute_window_hours: P().disputeWindowHours,
      min_payout_rwf: P().minPayoutRwf,
      payment_methods: ['mobile_money'],
    };
  }

  /** The fee a passenger would pay to cancel now (0 when free). */
  cancellationFee(booking, departureAt, now = Date.now(), { hire = false } = {}) {
    if (!['confirmed', 'driver_arriving'].includes(booking.status)) return 0;
    // A hire (TAXI, MOVE IN/OUT) is free to cancel until the driver is on the way.
    if (hire) return booking.status === 'driver_arriving' ? Math.round((booking.contribution_rwf * P().lateCancelFeePercent) / 100) : 0;
    const minutesLeft = (new Date(departureAt).getTime() - now) / 60000;
    if (minutesLeft >= P().freeCancelMinutes) return 0;
    return Math.round((booking.contribution_rwf * P().lateCancelFeePercent) / 100);
  }

  /**
   * The mobile money prompt for a booking (when booking, or trying again), or
   * in development an instant simulated payment.
   */
  async pay(booking, body = {}) {
    if (booking.payment_status === 'paid') return { payment_status: 'paid' };
    if (booking.payment_status === 'pending') throw ApiError.conflict('A payment is already waiting for your approval on your phone.', 'PAYMENT_PENDING');
    const phone = normalizePhone(body.phone || booking.payment_phone || '');
    if (!phone) throw ApiError.badRequest('Enter the mobile money number to pay with.', { phone: 'a Rwandan mobile number' });
    const amount = booking.contribution_rwf;
    if (amount <= 0) return { payment_status: 'unpaid' };
    await TaxiBooking.updateOne({ _id: booking._id }, { $set: { payment_method: 'mobile_money', payment_phone: phone } });

    if (!config.payments.simulated) {
      const pending = await Payment.create({
        taxi_booking_id: booking._id,
        customer_id: booking.passenger_customer_id,
        amount_rwf: amount,
        method: 'mobile_money',
        provider: 'paypack',
        status: 'processing',
        reference: ref('PAYPACK'),
      });
      try {
        const sent = await paypackService.cashin({ amountRwf: amount, phone });
        await Payment.updateOne({ _id: pending._id }, { $set: { provider_reference: sent.reference } });
      } catch (error) {
        await Payment.updateOne({ _id: pending._id }, { $set: { status: 'failed', failure_reason: 'The payment prompt could not be sent.' } });
        await TaxiBooking.updateOne({ _id: booking._id }, { $set: { payment_status: 'failed' } });
        throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE', "We couldn't reach mobile money just now. Please try again in a moment.");
      }
      await TaxiBooking.updateOne({ _id: booking._id }, { $set: { payment_status: 'pending' } });
      return { payment_status: 'pending' };
    }

    const payment = await Payment.create({
      taxi_booking_id: booking._id,
      customer_id: booking.passenger_customer_id,
      amount_rwf: amount,
      method: 'mobile_money',
      provider: 'momo_mock',
      status: 'successful',
      paid_at: new Date(),
      reference: ref('MOMO_MOCK'),
    });
    await this.#markPaid(booking._id, payment);
    return { payment_status: 'paid' };
  }

  /** Money received: held on the platform account until the ride ends, and the seat is booked. */
  async #markPaid(bookingId, payment) {
    let booking = await TaxiBooking.findOneAndUpdate(
      { _id: bookingId, payment_status: { $in: ['unpaid', 'pending', 'failed'] } },
      { $set: { payment_status: 'paid', paid_rwf: payment.amount_rwf } },
      { returnDocument: 'after' }
    ).lean();
    if (!booking) return null;
    const booked = await TaxiBooking.findOneAndUpdate(
      { _id: booking._id, status: 'pending_payment' },
      { $set: { status: 'confirmed' }, $push: { history: { status: 'confirmed', at: new Date(), by: 'system', note: 'Paid' } } },
      { returnDocument: 'after' }
    ).lean();
    if (booked) {
      booking = booked;
      runInBackground('taxiMoneyService: notify', notify([booking.driver_customer_id], ['taxi', 'move'].includes(booking.service)
        ? { title: booking.service === 'move' ? 'New moving job' : 'New taxi hire', body: `${booking.reference}: paid. Start the trip and go to ${booking.pickup?.label || 'the pickup'}.`, link: `/taxi/drive/journeys/${booking.journey_id}` }
        : { title: 'New passenger', body: `${booking.reference}: ${booking.seats} seat${booking.seats === 1 ? '' : 's'} booked and paid.`, link: `/taxi/drive/journeys/${booking.journey_id}` }));
      runInBackground('taxiMoneyService: notify', notify([booking.passenger_customer_id], { title: ['taxi', 'move'].includes(booking.service) ? 'Your driver is booked' : 'Your seat is booked', body: `${booking.reference}: show your pickup code to the driver when you get in.`, link: `/taxi/bookings/${booking._id}` }));
    }
    await Transaction.create({
      type: 'taxi_payment',
      direction: 'credit',
      status: 'held',
      amount_rwf: payment.amount_rwf,
      customer_id: booking.passenger_customer_id,
      taxi_booking_id: booking._id,
      taxi_driver_id: booking.driver_id,
      reference: payment.reference,
      description: `Seat payment for ${booking.reference}`,
    });
    // Paid after the booking already ended (a late approval): all of it goes back.
    if (['cancelled', 'declined', 'expired'].includes(booking.status)) {
      await this.refundAll(booking, { by: 'system', reason: 'The booking had ended before the payment arrived.' });
    }
    return booking;
  }

  /** Paypack's answer (webhook or check). Null when the payment is not a taxi one. */
  async settleProviderPayment(providerReference, status) {
    const known = await Payment.findOne({ provider_reference: providerReference, taxi_booking_id: { $ne: null } }).lean();
    if (!known) return null;
    if (status === 'processing') return known;
    const payment = await Payment.findOneAndUpdate(
      { _id: known._id, status: 'processing' },
      status === 'successful'
        ? { $set: { status: 'successful', paid_at: new Date() } }
        : { $set: { status: 'failed', failure_reason: 'The payment was not approved on the phone.' } },
      { returnDocument: 'after' }
    ).lean();
    if (!payment) return known;
    if (payment.status === 'successful') await this.#markPaid(payment.taxi_booking_id, payment);
    else await TaxiBooking.updateOne({ _id: payment.taxi_booking_id, payment_status: 'pending' }, { $set: { payment_status: 'failed' } });
    return payment;
  }

  async checkPayment(booking) {
    const latest = await Payment.findOne({ taxi_booking_id: booking._id }).sort({ created_at: -1 }).lean();
    if (latest?.status === 'processing' && latest.provider === 'paypack' && latest.provider_reference) {
      try {
        await this.settleProviderPayment(latest.provider_reference, await paypackService.transactionStatus(latest.provider_reference));
      } catch (error) {
        console.error('[taxi] Paypack status check failed:', error.message);
      }
    }
  }

  /** Claims the booking's money for sharing out, once (false if already done). */
  async #claim(bookingId) {
    return TaxiBooking.findOneAndUpdate({ _id: bookingId, settled_at: null }, { $set: { settled_at: new Date() } }, { returnDocument: 'after' }).lean();
  }

  /** Pays the driver `amountRwf` (after the platform fee) from a paid booking. */
  async #creditDriver(booking, amountRwf, what) {
    const fee = platformFee(amountRwf);
    const earning = amountRwf - fee;
    await TaxiDriver.updateOne({ _id: booking.driver_id }, { $inc: { balance_rwf: earning, total_earned_rwf: earning } });
    await Transaction.create([
      { type: 'taxi_driver_earning', direction: 'internal', status: 'settled', amount_rwf: earning, taxi_booking_id: booking._id, taxi_driver_id: booking.driver_id, customer_id: booking.passenger_customer_id, reference: booking.reference, description: `${what}: driver's share` },
      { type: 'taxi_platform_fee', direction: 'internal', status: 'settled', amount_rwf: fee, taxi_booking_id: booking._id, taxi_driver_id: booking.driver_id, reference: booking.reference, description: `${what}: platform fee (${P().platformFeePercent}%)` },
    ]);
    return { earning, fee };
  }

  /** The ride is done: share out the contribution. */
  async settleRide(booking) {
    const claimed = await this.#claim(booking._id);
    if (!claimed) return;
    const amount = claimed.contribution_rwf;
    if (claimed.payment_status === 'paid') {
      const { earning, fee } = await this.#creditDriver(claimed, amount, `Ride ${claimed.reference}`);
      await TaxiBooking.updateOne({ _id: claimed._id }, { $set: { driver_earning_rwf: earning, platform_fee_rwf: fee } });
      return;
    }
    if (claimed.payment_method === 'cash') {
      // An older booking paid in cash in the car: the driver has the money and owes the platform fee.
      const fee = platformFee(amount);
      await TaxiDriver.updateOne({ _id: claimed.driver_id }, { $inc: { balance_rwf: -fee, total_earned_rwf: amount - fee } });
      await Transaction.create({ type: 'taxi_platform_fee', direction: 'internal', status: 'settled', amount_rwf: fee, taxi_booking_id: claimed._id, taxi_driver_id: claimed.driver_id, reference: claimed.reference, description: `Ride ${claimed.reference} paid in cash: platform fee owed by the driver`, metadata: { cash: true } });
      await TaxiBooking.updateOne({ _id: claimed._id }, { $set: { driver_earning_rwf: amount - fee, platform_fee_rwf: fee } });
    }
  }

  /**
   * A fee kept from a paid booking (late cancellation, no-show): the driver
   * gets it (after the platform fee) and the rest is refunded. Cash: nothing
   * was collected, so nothing is charged.
   */
  async settleWithFee(booking, feeRwf, { by, reason }) {
    const claimed = await this.#claim(booking._id);
    if (!claimed) return { fee_rwf: 0, refund_rwf: 0 };
    if (claimed.payment_status !== 'paid' || feeRwf <= 0) {
      if (claimed.payment_status === 'paid') return { fee_rwf: 0, refund_rwf: await this.#openRefund(claimed, claimed.paid_rwf, { by, reason }) };
      return { fee_rwf: 0, refund_rwf: 0 };
    }
    const fee = Math.min(feeRwf, claimed.paid_rwf);
    const { earning, fee: platform } = await this.#creditDriver(claimed, fee, `${reason} (${claimed.reference})`);
    await TaxiBooking.updateOne({ _id: claimed._id }, { $set: { fee_rwf: fee, driver_earning_rwf: earning, platform_fee_rwf: platform } });
    const refund = await this.#openRefund(claimed, claimed.paid_rwf - fee, { by, reason });
    return { fee_rwf: fee, refund_rwf: refund };
  }

  /** Everything paid goes back (the driver cancelled, or a free cancellation). */
  async refundAll(booking, { by, reason }) {
    const claimed = await this.#claim(booking._id);
    if (!claimed || claimed.payment_status !== 'paid') return 0;
    return this.#openRefund(claimed, claimed.paid_rwf, { by, reason });
  }

  async #openRefund(booking, amount, { by = 'system', reason = '' } = {}) {
    if (amount <= 0) return 0;
    await TaxiBooking.updateOne({ _id: booking._id }, { $inc: { refunded_rwf: amount } });
    await require('../refundService').openTaxiRefund({ booking, amount, by, reason });
    runInBackground('taxiMoneyService: notify', notify([booking.passenger_customer_id], {
      title: 'Refund on its way',
      body: `${amount} RWF for ${booking.reference} will be sent back to ${booking.payment_phone || 'your mobile money'}.`,
      link: `/taxi/bookings/${booking._id}`,
    }));
    return amount;
  }

  /** Called by refundService when an admin has sent a taxi refund. */
  async onRefundSent(refund) {
    const booking = await TaxiBooking.findById(refund.taxi_booking_id).lean();
    if (!booking) return;
    const sent = await Refund.aggregate([{ $match: { taxi_booking_id: booking._id, status: 'completed' } }, { $group: { _id: null, total: { $sum: '$amount_rwf' } } }]);
    const total = sent[0]?.total || 0;
    await TaxiBooking.updateOne({ _id: booking._id }, { $set: { payment_status: total >= booking.paid_rwf ? 'refunded' : 'partly_refunded' } });
  }

  /**
   * An admin settles a dispute with money back: it comes out of the driver's
   * balance (which may go below zero) and is refunded to the passenger.
   */
  async disputeRefund(booking, amount) {
    const refundable = Math.max(0, (booking.paid_rwf || 0) - (booking.refunded_rwf || 0));
    if (amount > refundable) throw ApiError.badRequest(`At most ${refundable} RWF can be refunded (paid through KitchenLink, not yet refunded).`, { refund_rwf: `at most ${refundable}` });
    if (amount <= 0) return 0;
    // Money still held is released to the refund; settled money is taken back from the driver.
    if (!booking.settled_at) {
      await this.settleWithFee(booking, booking.paid_rwf - amount, { by: 'admin', reason: 'Dispute settled' });
      return amount;
    }
    // Taken back in the same shares as it was paid out: the driver's part and the platform's fee.
    const shared = (booking.driver_earning_rwf || 0) + (booking.platform_fee_rwf || 0);
    const driverPart = shared > 0 ? Math.round((amount * (booking.driver_earning_rwf || 0)) / shared) : amount;
    const platformPart = amount - driverPart;
    await TaxiDriver.updateOne({ _id: booking.driver_id }, { $inc: { balance_rwf: -driverPart, total_earned_rwf: -driverPart } });
    await Transaction.create([
      { type: 'taxi_driver_earning', direction: 'internal', status: 'settled', amount_rwf: -driverPart, taxi_booking_id: booking._id, taxi_driver_id: booking.driver_id, reference: booking.reference, description: `Dispute on ${booking.reference}: driver's share taken back` },
      ...(platformPart ? [{ type: 'taxi_platform_fee', direction: 'internal', status: 'settled', amount_rwf: -platformPart, taxi_booking_id: booking._id, taxi_driver_id: booking.driver_id, reference: booking.reference, description: `Dispute on ${booking.reference}: platform fee returned` }] : []),
    ]);
    return this.#openRefund(booking, amount, { by: 'admin', reason: 'Dispute settled' });
  }

  /* -------------------------------- payouts -------------------------------- */

  async earnings(driver) {
    const [bookings, payouts] = await Promise.all([
      TaxiBooking.find({ driver_id: driver._id, settled_at: { $ne: null } }).sort({ settled_at: -1 }).limit(100).lean(),
      Withdrawal.find({ payee_type: 'taxi_driver', taxi_driver_id: driver._id }).sort({ created_at: -1 }).limit(50).lean(),
    ]);
    return {
      balance_rwf: driver.balance_rwf || 0,
      total_earned_rwf: driver.total_earned_rwf || 0,
      min_payout_rwf: P().minPayoutRwf,
      platform_fee_percent: P().platformFeePercent,
      rides: bookings.map((b) => ({
        booking_id: String(b._id),
        reference: b.reference,
        status: b.status,
        payment_method: b.payment_method,
        contribution_rwf: b.contribution_rwf,
        fee_rwf: b.fee_rwf,
        driver_earning_rwf: b.driver_earning_rwf,
        platform_fee_rwf: b.platform_fee_rwf,
        settled_at: b.settled_at,
      })),
      payouts: payouts.map((w) => ({ id: String(w._id), amount_rwf: w.amount_rwf, status: w.status, phone: w.account_number, reference: w.reference, failure_reason: w.failure_reason, created_at: w.created_at, processed_at: w.processed_at })),
    };
  }

  /** The driver asks to be paid: the amount leaves their balance now (atomic). */
  async requestPayout(driver, body = {}) {
    const amount = Number(body.amount_rwf);
    if (!Number.isInteger(amount) || amount < P().minPayoutRwf) {
      throw ApiError.badRequest(`Ask for at least ${P().minPayoutRwf} RWF.`, { amount_rwf: `whole number, at least ${P().minPayoutRwf}` });
    }
    const phone = normalizePhone(body.phone || driver.phone || '');
    if (!phone) throw ApiError.badRequest('Enter the mobile money number to be paid on.', { phone: 'a Rwandan mobile number' });
    const taken = await TaxiDriver.updateOne({ _id: driver._id, balance_rwf: { $gte: amount } }, { $inc: { balance_rwf: -amount } });
    if (!taken.modifiedCount) throw ApiError.conflict(`Your balance is ${driver.balance_rwf || 0} RWF.`, 'INSUFFICIENT_BALANCE');
    let withdrawal;
    try {
      withdrawal = await Withdrawal.create({
        payee_type: 'taxi_driver',
        taxi_driver_id: driver._id,
        amount_rwf: amount,
        method: 'mobile_money',
        method_label: 'Mobile money',
        account_number: phone,
        account_name: driver.full_name,
        status: 'processing',
      });
    } catch (error) {
      // Nothing was requested: the money goes back to the balance.
      await TaxiDriver.updateOne({ _id: driver._id }, { $inc: { balance_rwf: amount } });
      throw error;
    }
    // A real payout service may send it now; the platform starts on manual (an admin sends it).
    const sent = await activeProvider().send({ amountRwf: amount, destination: { type: 'mobile_money', phone }, reference: String(withdrawal._id) }).catch(() => ({ status: 'manual' }));
    if (sent.status === 'sent') await this.completePayout(withdrawal._id, { reference: sent.providerReference || 'auto' }, null);
    runInBackground('taxiMoneyService: notifyAdmin', notificationService.notifyAdmin({
      type: 'payout_requested',
      title: 'Taxi driver payout requested',
      body: `${driver.full_name} asks for ${amount} RWF on ${phone}.`,
      link: '/admin-dashboard/taxi/payouts',
    }));
    return { id: String(withdrawal._id), amount_rwf: amount, status: 'processing', phone };
  }

  async adminPayouts(query = {}) {
    const filter = { payee_type: 'taxi_driver' };
    if (query.status) filter.status = query.status;
    const list = await Withdrawal.find(filter).sort({ created_at: -1 }).limit(200).populate('taxi_driver_id', 'full_name phone balance_rwf').lean();
    return {
      items: list.map((w) => ({
        id: String(w._id),
        driver: w.taxi_driver_id ? { id: String(w.taxi_driver_id._id), name: w.taxi_driver_id.full_name, phone: w.taxi_driver_id.phone, balance_rwf: w.taxi_driver_id.balance_rwf } : null,
        amount_rwf: w.amount_rwf,
        phone: w.account_number,
        status: w.status,
        reference: w.reference,
        failure_reason: w.failure_reason,
        created_at: w.created_at,
        processed_at: w.processed_at,
      })),
    };
  }

  /** The money was sent: only with the transfer reference (no "paid" without proof). */
  async completePayout(withdrawalId, body = {}, admin) {
    const reference = String(body.reference || '').trim().slice(0, 100);
    if (!reference) throw ApiError.badRequest('Enter the transfer reference (e.g. the MoMo transaction id).', { reference: 'required' });
    const done = await Withdrawal.findOneAndUpdate(
      { _id: withdrawalId, payee_type: 'taxi_driver', status: 'processing' },
      { $set: { status: 'completed', reference, processed_at: new Date() } },
      { returnDocument: 'after' }
    ).lean();
    if (!done) throw ApiError.conflict('This payout is not waiting to be sent.', 'INVALID_TRANSITION');
    await Transaction.create({
      type: 'withdrawal',
      direction: 'debit',
      status: 'settled',
      amount_rwf: done.amount_rwf,
      taxi_driver_id: done.taxi_driver_id,
      reference,
      description: `Taxi driver payout to ${done.account_number}`,
      metadata: { withdrawal_id: String(done._id), admin_id: admin ? String(admin._id) : null },
    });
    const driver = await TaxiDriver.findById(done.taxi_driver_id).lean();
    if (driver) runInBackground('taxiMoneyService: notify', notify([driver.customer_id], { title: 'Payout sent', body: `${done.amount_rwf} RWF was sent to ${done.account_number} (ref ${reference}).`, link: '/taxi/drive/earnings' }));
    return done;
  }

  /** The transfer failed: the amount goes back to the driver's balance. */
  async failPayout(withdrawalId, body = {}) {
    const reason = String(body.reason || '').trim().slice(0, 300);
    if (!reason) throw ApiError.badRequest('Say why the payout failed.', { reason: 'required' });
    const failed = await Withdrawal.findOneAndUpdate(
      { _id: withdrawalId, payee_type: 'taxi_driver', status: 'processing' },
      { $set: { status: 'failed', failure_reason: reason, processed_at: new Date() } },
      { returnDocument: 'after' }
    ).lean();
    if (!failed) throw ApiError.conflict('This payout is not waiting to be sent.', 'INVALID_TRANSITION');
    await TaxiDriver.updateOne({ _id: failed.taxi_driver_id }, { $inc: { balance_rwf: failed.amount_rwf } });
    const driver = await TaxiDriver.findById(failed.taxi_driver_id).lean();
    if (driver) runInBackground('taxiMoneyService: notify', notify([driver.customer_id], { title: 'Payout failed', body: `${failed.amount_rwf} RWF is back in your balance: ${reason}`, link: '/taxi/drive/earnings' }));
    return failed;
  }

  /* ------------------------------- the books ------------------------------- */

  /** TAXI terms of the platform ledger (platformLedgerService.snapshot). */
  async ledgerTerms() {
    const sum = async (match) => (await Transaction.aggregate([{ $match: match }, { $group: { _id: null, t: { $sum: '$amount_rwf' } } }]))[0]?.t || 0;
    const [collected, fees, paidOut, held, balances, processing] = await Promise.all([
      sum({ type: 'taxi_payment' }),
      sum({ type: 'taxi_platform_fee' }),
      sum({ type: 'withdrawal', taxi_driver_id: { $ne: null } }),
      TaxiBooking.aggregate([{ $match: { payment_status: 'paid', settled_at: null } }, { $group: { _id: null, t: { $sum: '$paid_rwf' } } }]).then((r) => r[0]?.t || 0),
      TaxiDriver.aggregate([{ $group: { _id: null, t: { $sum: '$balance_rwf' } } }]).then((r) => r[0]?.t || 0),
      Withdrawal.aggregate([{ $match: { payee_type: 'taxi_driver', status: 'processing' } }, { $group: { _id: null, t: { $sum: '$amount_rwf' } } }]).then((r) => r[0]?.t || 0),
    ]);
    return { collected, fees, paidOut, held, payable: balances + processing };
  }
}

module.exports = new TaxiMoneyService();
