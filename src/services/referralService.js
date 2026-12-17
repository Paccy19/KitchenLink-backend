const crypto = require('crypto');
const ApiError = require('../utils/ApiError');
const { HostReferralCode, HostPartnership, Host, HostEarning, Invoice, Order, Vendor } = require('../models');

const invalid = (message, code) => new ApiError(400, code, message);
const {
  roundRwf,
  referralExpiryAt,
  referralAmountRwf,
} = require('./referralMath');

const codeHash = (code) => crypto.createHash('sha256').update(String(code).trim().toUpperCase()).digest('hex');

const randomCode = () => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(10);
  let code = '';
  for (const byte of bytes) code += alphabet[byte % alphabet.length];
  return code;
};

class ReferralService {
  async resolveForInvoice(vendorId, codeValue) {
    const code = String(codeValue || '').trim().toUpperCase();
    if (!code) return null;
    const referral = await HostReferralCode.findOne({ code_hash: codeHash(code), status: 'active' }).lean();
    if (!referral) throw invalid('Referral code is invalid.', 'REFERRAL_CODE_INVALID');
    if (referral.expires_at <= new Date()) {
      await HostReferralCode.updateOne({ _id: referral._id, status: 'active' }, { $set: { status: 'expired' } });
      throw invalid('Referral code has expired.', 'REFERRAL_CODE_EXPIRED');
    }
    if (String(referral.vendor_id) !== String(vendorId)) throw invalid('Referral code does not apply to this restaurant.', 'REFERRAL_CODE_RESTAURANT_MISMATCH');
    if (referral.usage_limit != null && referral.redemption_count >= referral.usage_limit) throw invalid('Referral code has reached its usage limit.', 'REFERRAL_CODE_LIMIT_REACHED');
    const [host, partnership] = await Promise.all([
      Host.findById(referral.host_id).lean(),
      HostPartnership.findById(referral.partnership_id).lean(),
    ]);
    if (!host || host.status !== 'approved') throw ApiError.forbidden('This host is not approved.', 'HOST_NOT_APPROVED');
    if (!partnership || partnership.status !== 'active') throw ApiError.conflict('This partnership is not active.', 'PARTNERSHIP_NOT_ACTIVE');
    return {
      referral_code_id: referral._id,
      host_id: host._id,
      partnership_id: partnership._id,
      vendor_id: referral.vendor_id,
      campaign_id: referral.campaign_id,
      attached_at: new Date(),
      terms_snapshot: partnership.terms,
    };
  }

  async attachInvoiceRedemption(invoice) {
    if (!invoice?.host_referral?.referral_code_id) return;
    const countedAt = new Date();
    const claim = await Invoice.updateOne(
      {
        _id: invoice._id,
        'host_referral.referral_code_id': invoice.host_referral.referral_code_id,
        'host_referral.redemption_counted_at': null,
      },
      { $set: { 'host_referral.redemption_counted_at': countedAt } }
    );
    if (claim.modifiedCount !== 1) return;

    const codeFilter = {
      _id: invoice.host_referral.referral_code_id,
      status: 'active',
      expires_at: { $gt: countedAt },
    };
    try {
      const usageLimit = await HostReferralCode.findById(invoice.host_referral.referral_code_id).select('usage_limit').lean();
      if (usageLimit?.usage_limit != null) codeFilter.redemption_count = { $lt: usageLimit.usage_limit };
      const counted = await HostReferralCode.updateOne(codeFilter, { $inc: { redemption_count: 1 } });
      if (counted.modifiedCount === 1) return;
    } catch (error) {
      await this.releaseInvoiceRedemptionClaim(invoice, countedAt);
      throw error;
    }

    await this.releaseInvoiceRedemptionClaim(invoice, countedAt);
    throw ApiError.conflict('This referral code can no longer be redeemed.', 'REFERRAL_REDEMPTION_RESERVATION_FAILED');
  }

  async releaseInvoiceRedemptionClaim(invoice, countedAt) {
    await Invoice.updateOne(
      {
        _id: invoice._id,
        'host_referral.referral_code_id': invoice.host_referral.referral_code_id,
        'host_referral.redemption_counted_at': countedAt,
      },
      { $set: { 'host_referral.redemption_counted_at': null } }
    );
  }

  async creditInvoice(invoice) {
    if (!invoice?.host_referral?.referral_code_id || invoice.status !== 'paid') return null;
    const terms = invoice.host_referral.terms_snapshot || {};
    const amount = referralAmountRwf(terms, invoice.subtotal_rwf);
    if (amount <= 0) return null;
    try {
      const earning = await HostEarning.create({
        host_id: invoice.host_referral.host_id,
        business_id: invoice.vendor_id,
        partnership_id: invoice.host_referral.partnership_id,
        source_id: invoice._id,
        source_type: 'customer_referral',
        amount_rwf: amount,
        terms_snapshot: terms,
        status: 'available',
        approved_at: new Date(),
      });
      // The business pays the host from its KitchenLink balance.
      await require('./hostChargeService').collectOwed(invoice.vendor_id);
      return earning;
    } catch (error) {
      if (error?.code === 11000) return HostEarning.findOne({ source_type: 'customer_referral', source_id: invoice._id }).lean();
      throw error;
    }
  }

  async generate(host, vendorId, partnershipId, { campaignId = null, usageLimit = null } = {}) {
    if (!host || host.status !== 'approved') throw ApiError.forbidden('Only an approved host can generate referral codes.', 'HOST_NOT_APPROVED');
    const partnership = await HostPartnership.findOne({
      _id: partnershipId,
      host_id: host._id,
      vendor_id: vendorId,
      status: 'active',
    }).lean();
    if (!partnership) throw ApiError.notFound('Active partnership not found.', 'PARTNERSHIP_NOT_ACTIVE');

    let code;
    let created;
    const madeAt = new Date();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      code = randomCode();
      try {
        created = await HostReferralCode.create({
          host_id: host._id,
          vendor_id: vendorId,
          partnership_id: partnership._id,
          code,
          code_hash: codeHash(code),
          code_prefix: code.slice(0, 4),
          campaign_id: campaignId,
          // Exactly 24 hours from the moment it is made (server time).
          created_at: madeAt,
          expires_at: referralExpiryAt(madeAt),
          usage_limit: usageLimit,
        });
        break;
      } catch (error) {
        if (error?.code !== 11000) throw error;
      }
    }
    if (!created) throw ApiError.conflict('Could not generate a unique referral code. Try again.', 'REFERRAL_CODE_GENERATION_FAILED');
    const vendor = await Vendor.findById(vendorId).select('name').lean();
    return {
      code,
      id: String(created._id),
      vendor_id: String(vendorId),
      vendor_name: vendor?.name || '',
      created_at: created.created_at,
      expires_at: created.expires_at,
      status: 'active',
      redemption_count: 0,
    };
  }

  async list(host) {
    if (!host) throw ApiError.forbidden('Host account required.', 'HOST_REQUIRED');
    const codes = await HostReferralCode.find({ host_id: host._id }).sort({ created_at: -1 }).limit(100).lean();
    const vendors = await Vendor.find({ _id: { $in: [...new Set(codes.map((c) => String(c.vendor_id)))] } }).select('name').lean();
    const nameOf = new Map(vendors.map((v) => [String(v._id), v.name]));
    return {
      codes: codes.map((code) => ({
        id: String(code._id),
        code: code.code || null,
        code_prefix: code.code_prefix,
        vendor_id: String(code.vendor_id),
        vendor_name: nameOf.get(String(code.vendor_id)) || '',
        campaign_id: code.campaign_id,
        created_at: code.created_at,
        expires_at: code.expires_at,
        status: code.expires_at <= new Date() ? 'expired' : code.status,
        redemption_count: code.redemption_count,
      })),
    };
  }

  async resolveForOrder(customerId, vendorId, codeValue) {
    const code = String(codeValue || '').trim().toUpperCase();
    if (!code) return null;
    const referral = await HostReferralCode.findOne({ code_hash: codeHash(code), status: 'active' }).lean();
    if (!referral) throw invalid('Referral code is invalid.', 'REFERRAL_CODE_INVALID');
    if (referral.expires_at <= new Date()) {
      await HostReferralCode.updateOne({ _id: referral._id, status: 'active' }, { $set: { status: 'expired' } });
      throw invalid('Referral code has expired.', 'REFERRAL_CODE_EXPIRED');
    }
    if (String(referral.vendor_id) !== String(vendorId)) throw invalid('Referral code does not apply to this restaurant.', 'REFERRAL_CODE_RESTAURANT_MISMATCH');
    if (referral.usage_limit != null && referral.redemption_count >= referral.usage_limit) throw invalid('Referral code has reached its usage limit.', 'REFERRAL_CODE_LIMIT_REACHED');

    const [host, partnership] = await Promise.all([
      Host.findById(referral.host_id).lean(),
      HostPartnership.findById(referral.partnership_id).lean(),
    ]);
    if (!host || host.status !== 'approved') throw ApiError.forbidden('This host is not approved.', 'HOST_NOT_APPROVED');
    if (!partnership || partnership.status !== 'active') throw ApiError.conflict('This partnership is not active.', 'PARTNERSHIP_NOT_ACTIVE');
    if (host.customer_id && String(host.customer_id) === String(customerId)) throw invalid('A referral cannot be redeemed by its own host account.', 'SELF_REFERRAL');

    const existing = await Order.findOne({
      'host_referral.referral_code_id': referral._id,
      'host_referral.customer_id': customerId,
      status: { $ne: 'cancelled' },
    }).lean();
    if (existing) throw ApiError.conflict('This referral code has already been applied to this order.', 'REFERRAL_ALREADY_APPLIED');

    return {
      referral_code_id: referral._id,
      customer_id: customerId,
      host_id: host._id,
      partnership_id: partnership._id,
      vendor_id: referral.vendor_id,
      campaign_id: referral.campaign_id,
      attached_at: new Date(),
      terms_snapshot: partnership.terms,
    };
  }

  async attachRedemption(order) {
    if (!order?.host_referral?.referral_code_id) return;
    await HostReferralCode.updateOne(
      { _id: order.host_referral.referral_code_id, status: 'active' },
      { $inc: { redemption_count: 1 } }
    );
  }

  async creditPayment(order) {
    if (!order?.host_referral?.referral_code_id) return null;
    const terms = order.host_referral.terms_snapshot || {};
    const amount = referralAmountRwf(terms, order.subtotal_rwf);
    if (amount <= 0) return null;

    try {
      return await HostEarning.create({
        host_id: order.host_referral.host_id,
        business_id: order.vendor_id,
        partnership_id: order.host_referral.partnership_id,
        source_id: order._id,
        source_type: 'customer_referral',
        amount_rwf: amount,
        terms_snapshot: terms,
        // Paid, not yet completed: it can still be refunded.
        status: 'pending',
      });
    } catch (error) {
      if (error?.code === 11000) return HostEarning.findOne({ source_type: 'customer_referral', source_id: order._id }).lean();
      throw error;
    }
  }

  /** The order was completed and its money released: the host can now withdraw it. */
  async releaseOrder(order) {
    if (!order?.host_referral?.referral_code_id) return;
    await HostEarning.updateOne(
      { source_type: 'customer_referral', source_id: order._id, status: 'pending' },
      { $set: { status: 'available', approved_at: new Date() } }
    );
  }

  async reverseOrder(order, reason = 'Order refunded') {
    if (!order?._id) return;
    await this.reverseEarning('customer_referral', order._id, reason);
  }

  async reverseInvoice(invoice, reason = 'Invoice refunded') {
    if (!invoice?.host_referral?.referral_code_id || invoice.status !== 'refunded') return;
    await this.reverseEarning('customer_referral', invoice._id, reason);
  }

  async reverseEarning(sourceType, sourceId, reason) {
    const reversal = {
      reversed_at: new Date(),
      reason,
      reversed_by: 'system',
      transaction_id: null,
    };
    const reversed = await HostEarning.findOneAndUpdate(
      { source_type: sourceType, source_id: sourceId, status: { $nin: ['reversed', 'paid'] } },
      { $set: { status: 'reversed', reversal } },
      { returnDocument: 'after' }
    ).lean();
    // Not paid to the host yet: the business gets back what was taken.
    if (reversed) await require('./hostChargeService').returnCharge(reversed._id, reason);
    const earning = await HostEarning.findOne({
      source_type: sourceType,
      source_id: sourceId,
      status: 'paid',
      $or: [{ recovery_due_rwf: 0 }, { recovery_due_rwf: { $exists: false } }],
    }).select('amount_rwf').lean();
    if (!earning) return;
    await HostEarning.updateOne(
      {
        source_type: sourceType,
        source_id: sourceId,
        status: 'paid',
        $or: [{ recovery_due_rwf: 0 }, { recovery_due_rwf: { $exists: false } }],
      },
      { $set: { recovery_due_rwf: earning.amount_rwf, reversal } }
    );
  }
}

module.exports = new ReferralService();
