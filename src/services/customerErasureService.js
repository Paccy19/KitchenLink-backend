const mongoose = require('mongoose');
const ApiError = require('../utils/ApiError');
const config = require('../config');
const {
  Customer,
  Order,
  Delivery,
  Refund,
  ChatConversation,
  ChatMessage,
  Complaint,
  Notification,
  CartItem,
  WishlistItem,
  OtpCode,
  OtpGuard,
  AdminActionLog,
  AccountIdentity,
  WorkspaceMembership,
  Host,
  HostEarning,
  HostWithdrawal,
  HostReferralCode,
  HostPartnership,
  HostEvent,
} = require('../models');
const { deleteLocalUpload } = require('../utils/uploads');
const adminActionLogService = require('./adminActionLogService');

const ERASED_NAME = 'Erased customer';
const ERASED_TEXT = '(erased at the customer’s request)';

// Delivery addresses: text removed, coordinates kept only to ~1 km (2 decimals),
// enough for delivery statistics, not enough to find someone's home.
const eraseLocation = (field) => [
  {
    $set: {
      [`${field}.address`]: { $cond: [{ $ifNull: [`$${field}.address`, false] }, 'Erased', `$${field}.address`] },
      [`${field}.note`]: '',
      [`${field}.neighborhood`]: '',
      [`${field}.latitude`]: { $cond: [{ $isNumber: `$${field}.latitude` }, { $round: [`$${field}.latitude`, 2] }, `$${field}.latitude`] },
      [`${field}.longitude`]: { $cond: [{ $isNumber: `$${field}.longitude` }, { $round: [`$${field}.longitude`, 2] }, `$${field}.longitude`] },
    },
  },
];

/**
 * Erases a customer's personal data on request (right to erasure, Rwanda Law
 * No. 058/2021), while keeping the money records the business must keep:
 *  - the account: name, phone, email, photo, GPS position removed; blocked;
 *    every session signed out;
 *  - orders and deliveries kept for accounting, with the address, note and
 *    payer details erased (coordinates kept to ~1 km);
 *  - refunds kept, refund phone removed;
 *  - chats, notifications, cart, wishlist, sign-in codes and lockouts deleted;
 *  - complaints kept for support history, with the customer's name, phone and
 *    own messages erased; audit-log entries no longer show their name.
 * Refused while an order is in progress or a refund is still owed. Cannot be
 * undone. See DATA_RETENTION.md.
 */
class CustomerErasureService {
  async erase(customerId, admin, req) {
    const customer = await Customer.findById(customerId).lean().catch(() => null);
    if (!customer) throw ApiError.notFound('Customer not found.', 'USER_NOT_FOUND');
    if (customer.erased_at) throw ApiError.conflict('This customer’s data was already erased.', 'ALREADY_ERASED');

    const [openOrders, owedRefunds] = await Promise.all([
      Order.countDocuments({ customer_id: customer._id, status: { $in: config.vendor.pendingInternalStatuses } }),
      Refund.countDocuments({ customer_id: customer._id, status: { $in: ['pending', 'failed'] } }),
    ]);
    if (openOrders || owedRefunds) {
      throw ApiError.conflict(
        `This customer still has ${[openOrders && `${openOrders} order(s) in progress`, owedRefunds && `${owedRefunds} refund(s) not yet paid`]
          .filter(Boolean)
          .join(' and ')}. Finish or cancel them first, so no money is left unpaid.`,
        'ERASURE_BLOCKED'
      );
    }

    // A host closes with the account, but never with money still on its way to them.
    const host = await Host.findOne({ customer_id: customer._id }).lean();
    if (host) {
      const [waiting, paying] = await Promise.all([
        HostEarning.countDocuments({ host_id: host._id, status: { $in: ['approved', 'available'] }, amount_rwf: { $gt: 0 } }),
        HostWithdrawal.countDocuments({ host_id: host._id, status: 'processing' }),
      ]);
      if (waiting || paying) {
        throw ApiError.conflict(
          paying
            ? 'A host payout is still being sent. Wait until it arrives, then delete the account.'
            : 'There are host earnings still waiting for you. Withdraw them first, then delete the account.',
          'ERASURE_BLOCKED'
        );
      }
    }

    const id = customer._id;
    const now = new Date();
    const summary = {};

    // Every step can safely run twice, and the account is marked erased only
    // at the end: if a step fails, running the erase again finishes the job.
    // Signed out and blocked straight away while the rest runs.
    await Customer.updateOne({ _id: id }, { $set: { is_active: false, sessions_valid_after: now, sessions_kept_jti: null } });

    summary.orders = (
      await Order.updateMany(
        { customer_id: id },
        [
          ...eraseLocation('delivery_location'),
          { $set: { 'payment_details.phone': '', 'payment_details.card_number': '', 'payment_details.card_expiry': '' } },
        ],
        { updatePipeline: true }
      )
    ).modifiedCount;
    summary.deliveries = (
      await Delivery.updateMany({ customer_id: id }, eraseLocation('delivery_location'), { updatePipeline: true })
    ).modifiedCount;
    summary.refunds = (await Refund.updateMany({ customer_id: id }, { $set: { 'destination.phone': '' } })).modifiedCount;

    const conversations = await ChatConversation.find({ customer_id: id }).select('_id').lean();
    const conversationIds = conversations.map((c) => c._id);
    summary.chat_messages = (await ChatMessage.deleteMany({ conversation_id: { $in: conversationIds } })).deletedCount;
    await ChatConversation.deleteMany({ _id: { $in: conversationIds } });

    summary.complaints = (
      await Complaint.updateMany(
        { 'raised_by.user_id': id },
        {
          $set: {
            'raised_by.name': ERASED_NAME,
            'raised_by.phone': '',
            'messages.$[mine].author_name': ERASED_NAME,
            'messages.$[mine].body': ERASED_TEXT,
          },
        },
        { arrayFilters: [{ 'mine.author_id': id }] }
      )
    ).modifiedCount;

    summary.notifications = (await Notification.deleteMany({ customer_id: id })).deletedCount;
    // TAXI: identity and documents of a driver go; open journeys and ride
    // requests end; bookings keep their money records, not their messages or places.
    {
      const { TaxiDriver, TaxiJourney, TaxiBooking, TaxiRideRequest } = require('../models');
      const driver = await TaxiDriver.findOne({ customer_id: id }).lean();
      if (driver) {
        for (const doc of driver.verification_documents || []) await Promise.resolve(deleteLocalUpload?.(doc.url)).catch(() => null);
        await TaxiDriver.updateOne({ _id: driver._id }, {
          $set: { full_name: ERASED_NAME, phone: '', national_id_number: '', licence_number: '', profile_photo_url: '', verification_documents: [], status: 'suspended', rejection_reason: 'Account erased', 'vehicle.plate_number': '' },
        });
        await TaxiJourney.updateMany({ driver_customer_id: id, status: { $in: ['draft', 'published'] } }, { $set: { status: 'cancelled', cancel_reason: 'Account closed', cancelled_at: new Date() } });
      }
      summary.taxi_ride_requests = (await TaxiRideRequest.deleteMany({ passenger_customer_id: id })).deletedCount;
      await TaxiBooking.updateMany(
        { $or: [{ passenger_customer_id: id }, { driver_customer_id: id }] },
        { $set: { messages: [], 'pickup.label': '', 'dropoff.label': '', payment_phone: '' }, $unset: { share_token: 1 } }
      );
      await Customer.updateOne({ _id: id }, { $set: { taxi_emergency_contact: { name: '', phone: '' } } });
    }
    await Promise.all([
      CartItem.deleteMany({ customer_id: id }),
      WishlistItem.deleteMany({ customer_id: id }),
      // Codes and lockouts for their phone and email (both sign-in identifiers).
      OtpCode.deleteMany({ phone_number: { $in: [customer.phone_number, customer.email, customer.pending_email, customer.pending_phone_number].filter(Boolean) } }),
      OtpGuard.deleteMany({ key: { $in: [customer.phone_number, customer.email].filter(Boolean).map((value) => `customer:${value}`) } }),
      // Earlier audit entries keep what happened, without the name.
      AdminActionLog.updateMany({ target_type: 'customer', target_id: String(id) }, { $set: { target_label: ERASED_NAME } }),
    ]);

    if (host) {
      // Earnings not yet earned end; codes, partnerships and open events stop.
      await HostEarning.updateMany(
        { host_id: host._id, status: 'pending' },
        { $set: { status: 'reversed', 'reversal.reversed_at': now, 'reversal.reason': 'Host account deleted', 'reversal.reversed_by': 'system' } }
      );
      await HostReferralCode.updateMany({ host_id: host._id, status: 'active' }, { $set: { status: 'revoked' } });
      await HostPartnership.updateMany(
        { host_id: host._id, status: { $in: ['pending_host', 'pending_vendor', 'active'] } },
        { $set: { status: 'cancelled', end_at: now } }
      );
      await HostEvent.updateMany(
        { host_id: host._id, status: { $in: ['proposed', 'pending_restaurant_approval', 'approved', 'scheduled'] } },
        { $set: { status: 'cancelled' } }
      );
      await Host.updateOne(
        { _id: host._id },
        {
          $set: {
            name: ERASED_NAME,
            phone: `erased-${host._id}`,
            status: 'suspended',
            customer_id: null,
            payout_details: {},
            // Lets go of the identity (unique, required), so the number can become a host again.
            identity_id: new mongoose.Types.ObjectId(),
          },
        }
      );
      summary.host_closed = true;
    }

    // The one-number identity lets go of the personal account (and host), so the
    // same phone can sign up again as a new customer. Businesses and delivery
    // accounts on that number keep working.
    const identity = await AccountIdentity.findOne({ customer_id: id }).lean();
    if (identity) {
      await AccountIdentity.updateOne(
        { _id: identity._id },
        {
          $set: { customer_id: null, ...(host && String(identity.host_id) === String(host._id) ? { host_id: null } : {}) },
          // My Neighbour: their name and username go too (a new profile is made from what is left).
          $unset: {
            'neighbour.display_name': 1, 'neighbour.name_search': 1, 'neighbour.username': 1,
            'neighbour.services': 1, 'neighbour.services_search': 1, 'neighbour.joined_via_neighbour': 1,
          },
        }
      );
      // Their My Neighbour posts are taken down (photos and videos with them).
      const { NeighbourPost } = require('../models');
      const { privateFilePath } = require('../utils/uploads');
      for (const post of await NeighbourPost.find({ author_identity_id: identity._id, media_url: { $type: 'string' } }).select('media_url').lean()) {
        const file = privateFilePath(post.media_url);
        if (file) await require('fs').promises.unlink(file).catch(() => null);
      }
      await NeighbourPost.updateMany({ author_identity_id: identity._id, media_url: { $type: 'string' } }, { $set: { media_url: null, media_kind: null, media_type: null } });
      await NeighbourPost.updateMany({ author_identity_id: identity._id, deleted_at: null }, { $set: { deleted_at: new Date(), body: ERASED_TEXT, service: '', search: '' } });
      // Their comments on posts go too.
      await require('../models').NeighbourPostComment.updateMany({ author_identity_id: identity._id, deleted_at: null }, { $set: { deleted_at: new Date(), body: ERASED_TEXT } });
      // Their nearby services are taken down (bookings stay for the books).
      await require('../models').NeighbourListing.updateMany({ provider_identity_id: identity._id, deleted_at: null }, { $set: { deleted_at: new Date(), status: 'removed', description: '', search: '' } });
      // So are their rental vehicles (rentals stay for the books).
      await require('../models').RentalVehicle.updateMany({ provider_identity_id: identity._id, deleted_at: null }, { $set: { deleted_at: new Date(), published: false, description: '', search: '', registration: 'ERASED', images: [] } });
      await WorkspaceMembership.deleteMany({
        identity_id: identity._id,
        $or: [{ workspace_type: 'customer', workspace_id: id }, ...(host ? [{ workspace_type: 'host', workspace_id: host._id }] : [])],
      });
      const left = await AccountIdentity.findById(identity._id).lean();
      if (left && !left.driver_id && !left.host_id && !(left.vendor_ids || []).length
        && !(await WorkspaceMembership.exists({ identity_id: identity._id }))) {
        await AccountIdentity.deleteOne({ _id: identity._id });
      }
    }

    // Last: the account itself (marks the erase as complete).
    if (customer.profile_image_url) deleteLocalUpload(customer.profile_image_url);
    await Customer.updateOne(
      { _id: id },
      {
        $set: {
          name: ERASED_NAME,
          // Unique and not a real number: the phone can sign up again as a new account.
          phone_number: `erased-${id}`,
          profile_image_url: '',
          is_active: false,
          last_location_accuracy_m: null,
          last_location_at: null,
          erased_at: now,
          erased_by: admin?._id || null,
        },
        $unset: {
          email: '', email_verified_at: '', pending_email: '', pending_phone_number: '', last_location: '',
          // Username + password sign-in and the recovery code.
          username: '', password_hash: '', password_set_at: '', recovery_code_hash: '', recovery_code_created_at: '', home_app: '',
        },
      }
    );

    await adminActionLogService.record(
      admin,
      {
        action: 'customer.erased',
        target_type: 'customer',
        target_id: String(id),
        target_label: ERASED_NAME,
        // Counts only: no personal data in the log.
        metadata: summary,
      },
      req
    );

    return { erased: true, erased_at: now, summary };
  }

  /** "Delete my account": the signed-in customer erases their own account. */
  async deleteOwn(customer, body = {}, req) {
    if (String(body.confirm || '').trim().toUpperCase() !== 'DELETE') {
      throw ApiError.badRequest('Type DELETE to confirm. This cannot be undone.', { confirm: 'expected "DELETE"' });
    }
    const result = await this.erase(customer._id, null, req);
    return { deleted: true, deleted_at: result.erased_at };
  }
}

module.exports = new CustomerErasureService();
