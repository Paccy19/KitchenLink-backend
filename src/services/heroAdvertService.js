const mongoose = require('mongoose');
const crypto = require('crypto');
const config = require('../config');
const ApiError = require('../utils/ApiError');
const { HeroAdvert, Payment, Transaction } = require('../models');
const { resolveImageUrl } = require('../utils/uploads');
const { normalizePhone } = require('../utils/validators');
const paypackService = require('./paypackService');
const notificationService = require('./notificationService');
const { runInBackground, logFailure } = require('../utils/background');

/**
 * The adverts in each service's hero (Food, Groceries, Taxi, Marketplace):
 * a picture with a short title and description under it, turning every
 * INTERVAL_SECONDS. Super admins add their own; a service with no running
 * advert shows KitchenLink's default slides below (photos the website serves
 * from /images/home, the app loads them from the same origin).
 */
const SERVICES = ['food', 'grocery', 'taxi', 'marketplace'];
const INTERVAL_SECONDS = 5;
// Paid adverts take turns with KitchenLink's own, so a few more fit.
const MAX_SHOWN = 12;
// Requests one customer may have open (waiting for review or payment) at once.
const MAX_OPEN_REQUESTS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The price customers pay to advertise (the server's, never the app's). */
const terms = () => ({
  price_per_week_rwf: config.heroAdverts.weekPriceRwf,
  max_weeks: config.heroAdverts.maxWeeks,
  interval_seconds: INTERVAL_SECONDS,
  services: SERVICES,
});

const slide = (service, n, title, text, image_url, link) => ({ id: `default-${service}-${n}`, service, title, text, image_url, link, is_default: true });

const DEFAULTS = {
  food: [
    slide('food', 1, 'Fresh from kitchens near you', 'Cooked to order and brought to your door.', '/images/home/hero-chef.jpg', '/vendors'),
    slide('food', 2, 'Pizza, burgers and more', 'Your favourites from restaurants around you.', '/images/home/promo-pizza.jpg', '/vendors'),
    slide('food', 3, 'Kitchens on the map', 'See every open kitchen near you.', '/images/home/food/spread.jpg', '/vendors?view=map'),
  ],
  grocery: [
    slide('grocery', 1, 'Fresh every day', 'Fruit, vegetables and everyday groceries from shops near you.', '/images/home/hero-groceries.jpg', '/groceries'),
    slide('grocery', 2, 'Healthy and fresh', 'Salad, fruit and greens, delivered or picked up.', '/images/home/food/salad.jpg', '/groceries'),
    slide('grocery', 3, 'Bread and breakfast', 'Bread, milk and the basics for your morning.', '/images/home/food/bread.jpg', '/groceries'),
  ],
  taxi: [
    slide('taxi', 1, 'Share a ride', 'Take a free seat with a driver going your way.', '/images/home/hero-taxi.jpg', '/taxi?service=ride'),
    slide('taxi', 2, 'A taxi just for you', 'Pick a driver near you and pay in the app.', '/images/home/hero-taxi.jpg', '/taxi?service=taxi'),
    slide('taxi', 3, 'Moving house?', 'A rifani, a pickup or a truck, priced by distance.', '/images/home/hero-taxi.jpg', '/taxi?service=move'),
  ],
  marketplace: [
    slide('marketplace', 1, 'Coffee and more', 'Coffee, tea and drinks from shops and kitchen stores.', '/images/home/food/coffee.jpg', '/marketplace'),
    slide('marketplace', 2, 'Cakes and sweets', 'Cakes and desserts to order.', '/images/home/food/cake.jpg', '/marketplace'),
    slide('marketplace', 3, 'Juices and fresh drinks', 'Pressed juices from the stores near you.', '/images/home/food/juice.jpg', '/marketplace'),
  ],
};

const serviceOf = (value) => {
  const service = String(value || '').trim().toLowerCase();
  if (!SERVICES.includes(service)) {
    throw ApiError.badRequest('Choose a service: food, grocery, taxi or marketplace.', { service: `one of ${SERVICES.join(', ')}` });
  }
  return service;
};

const view = (a) => ({
  id: String(a._id),
  service: a.service,
  title: a.title,
  text: a.text || '',
  image_url: a.image_url,
  link: a.link || '',
  sort_order: a.sort_order || 0,
  is_active: a.is_active !== false,
  starts_at: a.starts_at || null,
  ends_at: a.ends_at || null,
  is_default: false,
  created_at: a.created_at || a.createdAt || null,
  source: a.source || 'admin',
  ...(a.source === 'customer' ? {
    status: statusOf(a),
    review_status: a.review_status,
    reject_reason: a.reject_reason || '',
    weeks: a.weeks || 0,
    price_rwf: a.price_rwf || 0,
    payment_status: a.payment_status || 'unpaid',
    paid_rwf: a.paid_rwf || 0,
    paid_at: a.paid_at || null,
  } : {}),
});

/**
 * Where a customer's advert stands: waiting for review, approved (to pay),
 * payment on the phone, running, finished or rejected.
 */
const statusOf = (a, now = new Date()) => {
  if (a.review_status === 'rejected') return 'rejected';
  if (a.review_status === 'pending') return 'pending_review';
  if (a.payment_status === 'paid') {
    if (a.ends_at && new Date(a.ends_at) <= now) return 'ended';
    return a.is_active === false ? 'paused' : 'running';
  }
  if (a.payment_status === 'pending') return 'payment_pending';
  return 'awaiting_payment';
};

/** What the advertiser sees (and what they may do). */
const mineView = (a) => {
  const v = view(a);
  const status = v.status;
  return {
    ...v,
    can_pay: status === 'awaiting_payment',
    can_withdraw: ['pending_review', 'awaiting_payment'].includes(status),
  };
};

const adminView = (a) => {
  const v = view(a);
  if (a.source !== 'customer') return v;
  const c = a.customer_id && typeof a.customer_id === 'object' && a.customer_id.name !== undefined ? a.customer_id : null;
  return { ...v, customer: c ? { id: String(c._id), name: c.name || '', phone: c.phone_number || '', email: c.email || '' } : null, payment_phone: a.payment_phone || '' };
};

const publicView = ({ id, service, title, text, image_url, link, is_default }) => ({ id, service, title, text, image_url, link, is_default });

/** A page of the site ("/groceries") or an https link; never javascript: or //other-site. */
const cleanLink = (value) => {
  const link = String(value ?? '').trim();
  if (!link) return '';
  if (link.length > 500) throw ApiError.badRequest('The link is too long.', { link: 'at most 500 characters' });
  if ((link.startsWith('/') && !link.startsWith('//')) || /^https:\/\//i.test(link)) return link;
  throw ApiError.badRequest('The link must be a page of the site (starting with /) or an https:// address.', { link: 'start with / or https://' });
};

const cleanDate = (value, field) => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw ApiError.badRequest('That date is not valid.', { [field]: 'a date' });
  return d;
};

const bool = (value) => value === true || value === 'true' || value === '1' || value === 1;

/** The fields an admin sent, checked. `creating` requires a title. */
const fieldsFrom = (body, creating) => {
  const fields = {};
  if (creating || body.service !== undefined) fields.service = serviceOf(body.service);
  if (creating || body.title !== undefined) {
    const title = String(body.title ?? '').trim();
    if (!title) throw ApiError.badRequest('Give the advert a title.', { title: 'required' });
    if (title.length > 60) throw ApiError.badRequest('The title is too long (60 letters at most).', { title: 'at most 60 characters' });
    fields.title = title;
  }
  if (body.text !== undefined) {
    const text = String(body.text ?? '').trim();
    if (text.length > 160) throw ApiError.badRequest('The description is too long (160 letters at most).', { text: 'at most 160 characters' });
    fields.text = text;
  }
  if (body.link !== undefined) fields.link = cleanLink(body.link);
  if (body.sort_order !== undefined && body.sort_order !== '') {
    const n = Number(body.sort_order);
    if (!Number.isFinite(n)) throw ApiError.badRequest('The order must be a number.', { sort_order: 'a number' });
    fields.sort_order = Math.round(n);
  }
  if (body.is_active !== undefined) fields.is_active = bool(body.is_active);
  const starts = cleanDate(body.starts_at, 'starts_at');
  const ends = cleanDate(body.ends_at, 'ends_at');
  if (starts !== undefined) fields.starts_at = starts;
  if (ends !== undefined) fields.ends_at = ends;
  return fields;
};

const findOwn = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw ApiError.notFound('That advert was not found.');
  const advert = await HeroAdvert.findOne({ _id: id, deleted_at: null });
  if (!advert) throw ApiError.notFound('That advert was not found.');
  return advert;
};

module.exports = {
  SERVICES,
  DEFAULTS,
  INTERVAL_SECONDS,

  /** GET /home/hero-adverts?service= — what one service's hero shows now. */
  async forService(query = {}) {
    const service = serviceOf(query.service);
    const now = new Date();
    const running = await HeroAdvert.find({
      service,
      deleted_at: null,
      is_active: true,
      $and: [
        { $or: [{ starts_at: null }, { starts_at: { $lte: now } }] },
        { $or: [{ ends_at: null }, { ends_at: { $gt: now } }] },
      ],
    }).sort({ sort_order: 1, created_at: -1 }).limit(MAX_SHOWN).lean();
    const adverts = running.length ? running.map((a) => publicView(view(a))) : DEFAULTS[service].map(publicView);
    return { service, interval_seconds: INTERVAL_SECONDS, is_default: running.length === 0, adverts, advertise: terms() };
  },

  terms,

  /** GET /admin/hero-adverts — every advert (running or not) and the default slides. */
  async adminList(query = {}) {
    const filter = { deleted_at: null };
    if (query.service) filter.service = serviceOf(query.service);
    if (query.source === 'customer' || query.source === 'admin') filter.source = query.source === 'admin' ? { $ne: 'customer' } : 'customer';
    const adverts = await HeroAdvert.find(filter).populate('customer_id', 'name phone_number email').sort({ service: 1, sort_order: 1, created_at: -1 }).lean();
    const requests = adverts.filter((a) => a.source === 'customer' && a.review_status === 'pending').length;
    return { services: SERVICES, interval_seconds: INTERVAL_SECONDS, adverts: adverts.map(adminView), defaults: DEFAULTS, advertise: terms(), pending_requests: requests };
  },

  async create(admin, body = {}, file = null) {
    const fields = fieldsFrom(body, true);
    const image = await resolveImageUrl({ file, image_url: body.image_url, image_base64: body.image_base64 });
    if (!image) throw ApiError.badRequest('Add a picture for the advert.', { image: 'required' });
    if (fields.starts_at && fields.ends_at && fields.ends_at <= fields.starts_at) {
      throw ApiError.badRequest('The end must be after the start.', { ends_at: 'after starts_at' });
    }
    if (fields.sort_order === undefined) fields.sort_order = await HeroAdvert.countDocuments({ service: fields.service, deleted_at: null });
    const advert = await HeroAdvert.create({ ...fields, image_url: image, created_by: admin?._id || null });
    return { advert: view(advert.toObject()) };
  },

  async update(id, body = {}, file = null) {
    const advert = await findOwn(id);
    const fields = fieldsFrom(body, false);
    const image = await resolveImageUrl({ file, image_url: body.image_url, image_base64: body.image_base64 });
    if (image) fields.image_url = image;
    const starts = fields.starts_at !== undefined ? fields.starts_at : advert.starts_at;
    const ends = fields.ends_at !== undefined ? fields.ends_at : advert.ends_at;
    if (starts && ends && ends <= starts) throw ApiError.badRequest('The end must be after the start.', { ends_at: 'after starts_at' });
    // A customer's advert shows only once approved and paid.
    if (advert.source === 'customer' && fields.is_active === true && advert.payment_status !== 'paid') {
      throw ApiError.conflict('This advert shows once it is approved and paid.', 'ADVERT_NOT_PAID');
    }
    advert.set(fields);
    await advert.save();
    return { advert: adminView(advert.toObject()) };
  },

  async remove(id) {
    const advert = await findOwn(id);
    advert.deleted_at = new Date();
    await advert.save();
    return { ok: true, advert: view(advert.toObject()) };
  },

  /* ------------------------- adverts customers pay for ------------------------- */

  /** GET /hero-adverts/mine — the price and this customer's adverts. */
  async mine(customer) {
    const adverts = await HeroAdvert.find({ customer_id: customer._id, source: 'customer', deleted_at: null }).sort({ created_at: -1 }).lean();
    return { ...terms(), adverts: adverts.map(mineView) };
  },

  /** POST /hero-adverts — a customer asks to advertise; a super admin reviews it. */
  async submit(customer, body = {}, file = null) {
    const open = await HeroAdvert.countDocuments({ customer_id: customer._id, source: 'customer', deleted_at: null, $or: [{ review_status: 'pending' }, { review_status: 'approved', payment_status: { $ne: 'paid' } }] });
    if (open >= MAX_OPEN_REQUESTS) throw ApiError.conflict(`You already have ${MAX_OPEN_REQUESTS} adverts waiting. Pay for or withdraw one first.`, 'TOO_MANY_ADVERT_REQUESTS');
    const fields = fieldsFrom({ service: body.service, title: body.title, text: body.text, link: body.link }, true);
    const weeks = Number(body.weeks ?? 1);
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > config.heroAdverts.maxWeeks) {
      throw ApiError.badRequest(`Choose between 1 and ${config.heroAdverts.maxWeeks} weeks.`, { weeks: `1 to ${config.heroAdverts.maxWeeks}` });
    }
    // A customer's picture is uploaded here (a file or a data: image), never a link to another site.
    if (!file && !(typeof body.image_base64 === 'string' && body.image_base64.startsWith('data:'))) {
      throw ApiError.badRequest('Add a picture for the advert.', { image: 'required' });
    }
    const image = await resolveImageUrl({ file, image_base64: body.image_base64 });
    const advert = await HeroAdvert.create({
      ...fields,
      image_url: image,
      source: 'customer',
      customer_id: customer._id,
      review_status: 'pending',
      is_active: false,
      weeks,
      price_rwf: weeks * config.heroAdverts.weekPriceRwf,
      payment_status: 'unpaid',
      sort_order: 100,
    });
    runInBackground('heroAdvert: notifyAdmin', notificationService.notifyAdmin({
      type: 'general',
      title: 'New advert to review',
      body: `${customer.name || 'A customer'} wants to advertise "${advert.title}" for ${weeks} week${weeks === 1 ? '' : 's'}.`,
      link: '/admin-dashboard/hero-adverts',
    }));
    return { advert: mineView(advert.toObject()) };
  },

  /** DELETE /hero-adverts/:id — withdraw a request not paid yet. */
  async withdraw(customer, id) {
    const advert = await findMine(customer, id);
    if (!mineView(advert.toObject()).can_withdraw) throw ApiError.conflict('This advert can no longer be withdrawn.', 'ADVERT_NOT_WITHDRAWABLE');
    advert.deleted_at = new Date();
    await advert.save();
    return { ok: true };
  },

  /** POST /hero-adverts/:id/pay — the mobile money prompt (instant in development). */
  async pay(customer, id, body = {}) {
    const advert = await findMine(customer, id);
    const status = statusOf(advert);
    if (status === 'payment_pending') throw ApiError.conflict('A payment is already waiting for your approval on your phone.', 'PAYMENT_PENDING');
    if (status !== 'awaiting_payment') {
      throw ApiError.conflict(status === 'pending_review' ? 'KitchenLink has not approved this advert yet.' : 'This advert cannot be paid now.', 'ADVERT_NOT_PAYABLE');
    }
    const phone = normalizePhone(body.phone || advert.payment_phone || customer.phone_number || '');
    if (!phone) throw ApiError.badRequest('Enter the mobile money number to pay with.', { phone: 'a Rwandan mobile number' });
    const amount = advert.price_rwf;
    advert.payment_phone = phone;
    await advert.save();

    if (!config.payments.simulated) {
      const pending = await Payment.create({ hero_advert_id: advert._id, customer_id: customer._id, amount_rwf: amount, method: 'mobile_money', provider: 'paypack', status: 'processing', reference: ref('PAYPACK') });
      try {
        const sent = await paypackService.cashin({ amountRwf: amount, phone });
        await Payment.updateOne({ _id: pending._id }, { $set: { provider_reference: sent.reference } });
      } catch {
        await Payment.updateOne({ _id: pending._id }, { $set: { status: 'failed', failure_reason: 'The payment prompt could not be sent.' } });
        await HeroAdvert.updateOne({ _id: advert._id }, { $set: { payment_status: 'failed' } });
        throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE', "We couldn't reach mobile money just now. Please try again in a moment.");
      }
      await HeroAdvert.updateOne({ _id: advert._id }, { $set: { payment_status: 'pending' } });
      return { payment_status: 'pending', advert: mineView((await HeroAdvert.findById(advert._id).lean())) };
    }

    const payment = await Payment.create({ hero_advert_id: advert._id, customer_id: customer._id, amount_rwf: amount, method: 'mobile_money', provider: 'momo_mock', status: 'successful', paid_at: new Date(), reference: ref('MOMO_MOCK') });
    const paid = await markPaid(advert._id, payment);
    return { payment_status: 'paid', advert: mineView(paid || (await HeroAdvert.findById(advert._id).lean())) };
  },

  /** POST /hero-adverts/:id/payment/check — asks Paypack about a payment still on the phone. */
  async checkPayment(customer, id) {
    const advert = await findMine(customer, id);
    const latest = await Payment.findOne({ hero_advert_id: advert._id }).sort({ created_at: -1 }).lean();
    if (latest?.status === 'processing' && latest.provider === 'paypack' && latest.provider_reference) {
      try {
        await module.exports.settleProviderPayment(latest.provider_reference, await paypackService.transactionStatus(latest.provider_reference));
      } catch (error) {
        console.error('[adverts] Paypack status check failed:', error.message);
      }
    }
    const fresh = await HeroAdvert.findById(advert._id).lean();
    return { payment_status: fresh.payment_status, advert: mineView(fresh) };
  },

  /** Paypack's answer (webhook or check). Null when the payment is not an advert's. */
  async settleProviderPayment(providerReference, status) {
    const known = await Payment.findOne({ provider_reference: providerReference, hero_advert_id: { $ne: null } }).lean();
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
    if (payment.status === 'successful') await markPaid(payment.hero_advert_id, payment);
    else await HeroAdvert.updateOne({ _id: payment.hero_advert_id, payment_status: 'pending' }, { $set: { payment_status: 'failed' } });
    return payment;
  },

  /** POST /admin/hero-adverts/:id/approve — the customer may now pay. */
  async approve(admin, id) {
    const advert = await findOwn(id);
    if (advert.source !== 'customer' || advert.review_status !== 'pending') throw ApiError.conflict('Only an advert waiting for review can be approved.', 'ADVERT_NOT_PENDING');
    advert.set({ review_status: 'approved', reviewed_at: new Date(), reviewed_by: admin?._id || null, reject_reason: '' });
    await advert.save();
    notifyOwner(advert, { title: 'Your advert is approved', body: `"${advert.title}" is approved. Pay ${advert.price_rwf} RWF to start it.` });
    return { advert: adminView(advert.toObject()) };
  },

  /** POST /admin/hero-adverts/:id/reject — with the reason the customer sees. */
  async reject(admin, id, body = {}) {
    const advert = await findOwn(id);
    if (advert.source !== 'customer' || advert.review_status !== 'pending') throw ApiError.conflict('Only an advert waiting for review can be rejected.', 'ADVERT_NOT_PENDING');
    const reason = String(body.reason ?? '').trim();
    if (!reason) throw ApiError.badRequest('Say why, so they can fix it.', { reason: 'required' });
    if (reason.length > 300) throw ApiError.badRequest('The reason is too long (300 letters at most).', { reason: 'at most 300 characters' });
    advert.set({ review_status: 'rejected', reviewed_at: new Date(), reviewed_by: admin?._id || null, reject_reason: reason });
    await advert.save();
    notifyOwner(advert, { title: 'Your advert was not approved', body: `"${advert.title}": ${reason}` });
    return { advert: adminView(advert.toObject()) };
  },
};

function ref(prefix) {
  return `${prefix}-${Date.now()}-${crypto.randomInt(100000, 999999)}`;
}

function notifyOwner(advert, { title, body }) {
  if (!advert.customer_id) return;
  runInBackground('heroAdvert: notifyCustomers', notificationService.notifyCustomers([advert.customer_id], { type: 'advert_update', title, body, link: '/advertise' }).catch(logFailure('heroAdvertService: notifyCustomers', 0)));
}

async function findMine(customer, id) {
  if (!mongoose.isValidObjectId(id)) throw ApiError.notFound('That advert was not found.');
  const advert = await HeroAdvert.findOne({ _id: id, customer_id: customer._id, source: 'customer', deleted_at: null });
  if (!advert) throw ApiError.notFound('That advert was not found.');
  return advert;
}

/** Money received: the advert starts now for the weeks paid, and the money is KitchenLink's. */
async function markPaid(advertId, payment) {
  const now = new Date();
  const current = await HeroAdvert.findById(advertId).lean();
  if (!current) return null;
  const advert = await HeroAdvert.findOneAndUpdate(
    { _id: advertId, payment_status: { $in: ['unpaid', 'pending', 'failed'] } },
    { $set: { payment_status: 'paid', paid_rwf: payment.amount_rwf, paid_at: now, is_active: true, starts_at: now, ends_at: new Date(now.getTime() + (current.weeks || 1) * 7 * DAY_MS) } },
    { returnDocument: 'after' }
  ).lean();
  if (!advert) return null;
  await Transaction.create({
    type: 'advert_payment',
    direction: 'credit',
    status: 'settled',
    amount_rwf: payment.amount_rwf,
    customer_id: advert.customer_id,
    hero_advert_id: advert._id,
    reference: payment.reference,
    description: `Hero advert "${advert.title}" for ${advert.weeks} week${advert.weeks === 1 ? '' : 's'}`,
  });
  notifyOwner(advert, { title: 'Your advert is on', body: `"${advert.title}" now shows in the ${advert.service === 'grocery' ? 'Groceries' : advert.service} hero until ${advert.ends_at.toISOString().slice(0, 10)}.` });
  return advert;
}
