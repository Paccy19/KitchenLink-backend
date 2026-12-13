const ApiError = require('./ApiError');
const { DAY_MS } = require('./time');
const config = require('../config');
const { assertInRwanda } = require('./geo');

/**
 * A number from a request: only a number or a number string counts.
 * Number(true) is 1 and Number([7]) is 7, so those are NaN here.
 */
const toNumber = (raw) => (typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN);

// Rwandan mobile numbers only: MTN 078/079, Airtel 072/073, stored as +2507XXXXXXXX.
const PHONE_REGEX = /^\+2507[2389]\d{7}$/;

/** Accepts 07XXXXXXXX, 2507XXXXXXXX or +2507XXXXXXXX (spaces/dashes ignored) and returns +2507XXXXXXXX. */
function normalizePhone(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw ApiError.badRequest('phone_number is required.', {
      phone_number: 'expected a phone number',
    });
  }
  let phone = String(raw).replace(/[\s\-().]/g, '');
  if (phone.length > 13 || !/^\+?\d+$/.test(phone)) {
    throw ApiError.badRequest('phone_number is not a valid Rwandan phone number.', {
      phone_number: 'expected 07XXXXXXXX or +2507XXXXXXXX',
    });
  }
  if (/^07\d{8}$/.test(phone)) phone = `+250${phone.slice(1)}`;
  else if (/^2507\d{8}$/.test(phone)) phone = `+${phone}`;
  if (!PHONE_REGEX.test(phone)) {
    throw ApiError.badRequest('phone_number is not a valid Rwandan phone number.', {
      phone_number: 'expected an MTN or Airtel number: 07XXXXXXXX or +2507XXXXXXXX',
    });
  }
  return phone;
}

// Longest name any account (customer, kitchen, owner, delivery worker, admin) may have.
const NAME_MAX_LENGTH = 50;

/**
 * Person names start every word with a capital letter: "jean paul" → "Jean Paul",
 * "jean-pierre o'neil" → "Jean-Pierre O'Neil". The rest of each word is kept as typed.
 */
function capitalizeName(value) {
  return String(value ?? '').replace(/(^|[\s'-])(\p{Ll})/gu, (_, separator, letter) => separator + letter.toUpperCase());
}

function parseName(raw, { required = true } = {}) {
  const name = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
  if (!name) {
    if (!required) return null;
    throw ApiError.badRequest('name is required.', {
      name: 'expected a non-empty string',
    });
  }
  if (name.length < 2 || name.length > NAME_MAX_LENGTH) {
    throw ApiError.badRequest(`name must be between 2 and ${NAME_MAX_LENGTH} characters.`, {
      name: `expected 2-${NAME_MAX_LENGTH} characters`,
    });
  }
  return capitalizeName(name);
}

function parseQuantity(raw, { required = false } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (!required) return 1;
    throw ApiError.badRequest('quantity is required.', {
      quantity: 'expected an integer between 1 and 99',
    });
  }
  const quantity = toNumber(raw);
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw ApiError.badRequest('quantity must be a positive integer.', {
      quantity: 'expected an integer between 1 and 99',
    });
  }
  if (quantity > config.limits.cartMaxQuantity) {
    throw ApiError.badRequest(
      `quantity must not exceed ${config.limits.cartMaxQuantity}.`,
      { quantity: `maximum is ${config.limits.cartMaxQuantity}` }
    );
  }
  return quantity;
}

function parsePaymentMethod(raw) {
  const allowed = config.orders.paymentMethods.map((m) => m.code);
  if (!allowed.includes(raw)) {
    throw ApiError.badRequest('payment_method is invalid.', {
      payment_method: `expected one of: ${allowed.join(', ')}`,
    });
  }
  return raw;
}

// MTN (078, 079) and Airtel (073) are the supported Mobile Money networks.
const MOBILE_MONEY_PHONE_REGEX = /^0(78|79|73)\d{7}$/;
const MOBILE_PHONE_REGEX = /^0(72|73|78|79)\d{7}$/;
const CARD_NUMBER_REGEX = /^\d{13,19}$/;
const CARD_EXPIRY_REGEX = /^(0[1-9]|1[0-2])\/\d{2}$/;

function normalizeRwandanPhone(raw) {
  let digits = String(raw ?? '').replace(/[^\d]/g, '');
  if (digits.startsWith('250')) digits = digits.slice(3);
  if (!digits.startsWith('0')) digits = `0${digits}`;
  return digits;
}

/** Luhn checksum: catches mistyped and made-up card numbers. */
function passesLuhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/** True when an MM/YY expiry is this month or later. */
function expiryNotPast(mmYy) {
  const [month, year] = mmYy.split('/').map(Number);
  const now = new Date();
  const thisMonth = (now.getFullYear() % 100) * 12 + now.getMonth() + 1;
  return year * 12 + month >= thisMonth;
}

/**
 * Validates the payer details captured at checkout. Phone-based methods accept
 * a Rwandan mobile number; cards require a number that passes the Luhn check
 * and an MM/YY expiry that hasn't passed. Only the card's last 4 digits are
 * kept (never the full number, never the CVV): whether a card is really valid
 * is only known when a payment provider charges it.
 */
function parsePaymentDetails(method, raw) {
  const details = raw && typeof raw === 'object' ? raw : {};

  if (method === 'card') {
    const cardNumber = String(details.card_number ?? '').replace(/[\s-]/g, '');
    if (!CARD_NUMBER_REGEX.test(cardNumber) || !passesLuhn(cardNumber)) {
      throw ApiError.badRequest('This card number is not valid. Check it and try again.', {
        card_number: 'expected a valid 13-19 digit card number',
      });
    }
    const cardExpiry = String(details.card_expiry ?? '').trim();
    if (!CARD_EXPIRY_REGEX.test(cardExpiry)) {
      throw ApiError.badRequest('payment_details.card_expiry is invalid.', {
        card_expiry: 'expected MM/YY',
      });
    }
    if (!expiryNotPast(cardExpiry)) {
      throw ApiError.badRequest('This card has expired.', { card_expiry: 'expiry date has passed' });
    }
    // Never store the full card number (card industry rules, PCI DSS).
    return { phone: '', card_number: `•••• ${cardNumber.slice(-4)}`, card_expiry: cardExpiry };
  }

  const phone = normalizeRwandanPhone(details.phone);
  const valid =
    method === 'mobile_money'
      ? MOBILE_MONEY_PHONE_REGEX.test(phone)
      : MOBILE_PHONE_REGEX.test(phone);
  if (!valid) {
    throw ApiError.badRequest('payment_details.phone is invalid.', {
      phone:
        method === 'mobile_money'
          ? 'expected an MTN or Airtel number (+25078, +25079 or +25073)'
          : 'expected a valid Rwandan mobile number, e.g. 0788123456',
    });
  }
  return { phone, card_number: '', card_expiry: '' };
}

function parseOrderType(raw) {
  if (raw === undefined || raw === null || raw === '') return 'immediate';
  const allowed = config.orders.orderTypes;
  if (!allowed.includes(raw)) {
    throw ApiError.badRequest('order_type is invalid.', {
      order_type: `expected one of: ${allowed.join(', ')}`,
    });
  }
  return raw;
}

/** 'delivery' (default) or 'pickup' (the customer collects at the kitchen). */
function parseFulfillment(raw) {
  if (raw === undefined || raw === null || raw === '') return 'delivery';
  const allowed = config.orders.customerFulfillmentModes;
  if (!allowed.includes(raw)) {
    throw ApiError.badRequest('fulfillment is invalid.', {
      fulfillment: `expected one of: ${allowed.join(', ')}`,
    });
  }
  return raw;
}

/**
 * Validates a customer-chosen delivery slot. Must be a real date at least
 * `minLeadMinutes` from now and no more than `maxDaysAhead` days out.
 */
function parseScheduledFor(raw, { minLeadMinutes, maxDaysAhead } = {}) {
  const value = typeof raw === 'string' || raw instanceof Date ? new Date(raw) : null;
  if (!value || Number.isNaN(value.getTime())) {
    throw ApiError.badRequest('scheduled_for is invalid.', {
      scheduled_for: 'expected an ISO date-time, e.g. 2026-05-01T12:30:00+02:00',
    });
  }
  const now = Date.now();
  const lead = Number(minLeadMinutes) || 0;
  if (value.getTime() < now + lead * 60 * 1000) {
    throw ApiError.badRequest('scheduled_for is too soon.', {
      scheduled_for: `expected at least ${lead} minutes from now`,
    });
  }
  const maxAhead = Number(maxDaysAhead) || 7;
  if (value.getTime() > now + maxAhead * DAY_MS) {
    throw ApiError.badRequest('scheduled_for is too far ahead.', {
      scheduled_for: `expected within the next ${maxAhead} days`,
    });
  }
  return value;
}

function parseDeliveryLocation(raw) {
  if (!raw || typeof raw !== 'object') {
    throw ApiError.badRequest('delivery_location is required.', {
      delivery_location: 'expected an object with address, latitude and longitude',
    });
  }
  const address = typeof raw.address === 'string' ? raw.address.trim() : '';
  if (!address || address.length > 200) {
    throw ApiError.badRequest('delivery_location.address is required.', {
      address: 'expected a non-empty string of at most 200 characters',
    });
  }
  // Blank values are missing, not 0 (Number('') is 0: a point in the ocean).
  const blank = (value) => value === undefined || value === null || String(value).trim() === '';
  const latitude = blank(raw.latitude) ? NaN : Number(raw.latitude);
  const longitude = blank(raw.longitude) ? NaN : Number(raw.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw ApiError.badRequest('delivery_location latitude and longitude must be numbers.', {
      latitude: 'expected a number between -90 and 90',
      longitude: 'expected a number between -180 and 180',
    });
  }
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    throw ApiError.badRequest('delivery_location coordinates are out of range.', {
      latitude: 'expected a number between -90 and 90',
      longitude: 'expected a number between -180 and 180',
    });
  }
  assertInRwanda(latitude, longitude, 'This address');
  const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 300) : '';
  const neighborhood =
    typeof raw.neighborhood === 'string' ? raw.neighborhood.trim().slice(0, 80) : '';

  return { address, latitude, longitude, note, neighborhood };
}

module.exports = {
  NAME_MAX_LENGTH,
  capitalizeName,
  normalizePhone,
  parseName,
  parseQuantity,
  parsePaymentMethod,
  parsePaymentDetails,
  parseDeliveryLocation,
  parseOrderType,
  parseFulfillment,
  parseScheduledFor,
  toNumber,
};
