const mongoose = require('mongoose');
const ApiError = require('../utils/ApiError');
const { HeroAdvert } = require('../models');
const { resolveImageUrl } = require('../utils/uploads');

/**
 * The adverts in each service's hero (Food, Groceries, Taxi, Marketplace):
 * a picture with a short title and description under it, turning every
 * INTERVAL_SECONDS. Super admins add their own; a service with no running
 * advert shows KitchenLink's default slides below (photos the website serves
 * from /images/home, the app loads them from the same origin).
 */
const SERVICES = ['food', 'grocery', 'taxi', 'marketplace'];
const INTERVAL_SECONDS = 5;
const MAX_SHOWN = 6;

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
});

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
    return { service, interval_seconds: INTERVAL_SECONDS, is_default: running.length === 0, adverts };
  },

  /** GET /admin/hero-adverts — every advert (running or not) and the default slides. */
  async adminList(query = {}) {
    const filter = { deleted_at: null };
    if (query.service) filter.service = serviceOf(query.service);
    const adverts = await HeroAdvert.find(filter).sort({ service: 1, sort_order: 1, created_at: -1 }).lean();
    return { services: SERVICES, interval_seconds: INTERVAL_SECONDS, adverts: adverts.map(view), defaults: DEFAULTS };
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
    advert.set(fields);
    await advert.save();
    return { advert: view(advert.toObject()) };
  },

  async remove(id) {
    const advert = await findOwn(id);
    advert.deleted_at = new Date();
    await advert.save();
    return { ok: true, advert: view(advert.toObject()) };
  },
};
