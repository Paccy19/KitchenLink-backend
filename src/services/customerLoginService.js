const crypto = require('crypto');
const ApiError = require('../utils/ApiError');
const { hashPassword, comparePassword } = require('../utils/password');
const { parseName, normalizePhone } = require('../utils/validators');
const { identifierFrom } = require('../utils/identifier');
const { revokeAllSessions } = require('../utils/sessions');
const { Customer } = require('../models');
const customerRepository = require('../repositories/customerRepository');
const loginOtpService = require('./loginOtpService');
const authService = require('./authService');
const identityService = require('./identityService');
const neighbourService = require('./neighbourService');

/**
 * Customer sign-in with a username (or phone) and a password, next to the
 * phone/email code, and the ways back in:
 *  - "Forgot password": a code to the verified phone or email, then a new password.
 *  - Lost phone and password: the recovery code, shown once when the password
 *    is first set (like backup codes). It restores the same account (all its
 *    orders, chats and data), sets a new password and gives a new code; the
 *    old one is used up. The person can then change the phone in their profile.
 *
 * My Neighbour accounts sign up here (registerNeighbour): name, username,
 * password and the services they can offer; no phone needed.
 *
 * Wrong passwords or recovery codes: 5 in a row lock the account's password
 * sign-in for 15 minutes (plus the per-IP limit on the routes).
 */
const USERNAME_RE = /^[a-z0-9_][a-z0-9_.]{2,19}$/;
const RESERVED = new Set(['admin', 'administrator', 'support', 'kitchenlink', 'igikoni', 'system', 'help', 'moderator', 'staff', 'official', 'root', 'me']);
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I

const wrongCredentials = () => ApiError.unauthorized('Wrong username, phone or password.', 'INVALID_CREDENTIALS');
const locked = () => ApiError.tooMany('Too many wrong tries. Wait 15 minutes, or reset your password.', 'PASSWORD_LOCKED');

function parseUsername(raw, field = 'username') {
  const value = String(raw ?? '').trim().toLowerCase().replace(/^@/, '');
  if (!USERNAME_RE.test(value) || value.includes('..')) {
    throw ApiError.badRequest('Usernames are 3 to 20 letters, numbers, _ or dots.', { [field]: 'expected 3-20 of a-z 0-9 _ .' });
  }
  if (RESERVED.has(value) || /^\d+$/.test(value.replace(/[_.]/g, ''))) {
    throw ApiError.badRequest('Choose another username.', { [field]: 'not allowed' });
  }
  return value;
}

function parsePassword(raw, field = 'password') {
  const value = typeof raw === 'string' ? raw : '';
  if (value.length < 8 || value.length > 72) {
    throw ApiError.badRequest('Your password must be 8 to 72 characters.', { [field]: 'expected 8-72 characters' });
  }
  if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) {
    throw ApiError.badRequest('Use letters and at least one number in your password.', { [field]: 'expected letters and a number' });
  }
  return value;
}

const normalizeRecovery = (raw) => String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function newRecoveryCode() {
  const bytes = crypto.randomBytes(16);
  let code = '';
  for (let i = 0; i < 16; i += 1) code += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
  return code.match(/.{4}/g).join('-');
}

/** A phone number when it looks like one, else null (then it's a username). */
function phoneOf(raw) {
  const text = String(raw ?? '').trim();
  if (!/^[+\d][\d\s-]{6,}$/.test(text)) return null;
  try {
    return normalizePhone(text);
  } catch {
    return null;
  }
}

const withSecrets = '+password_hash +recovery_code_hash +password_failed_count +password_locked_until';

class CustomerLoginService {
  async #findForLogin(identifier) {
    const phone = phoneOf(identifier);
    if (phone) {
      const byPhone = await customerRepository.findByPhone(phone);
      return byPhone ? Customer.findById(byPhone._id).select(withSecrets).lean() : null;
    }
    const username = String(identifier ?? '').trim().toLowerCase().replace(/^@/, '');
    if (!username || username.length > 40) return null;
    return Customer.findOne({ username }).select(withSecrets).lean();
  }

  async #checkLock(customer) {
    if (customer.password_locked_until && new Date(customer.password_locked_until) > new Date()) throw locked();
  }

  async #failed(customer) {
    const count = (customer.password_failed_count || 0) + 1;
    await Customer.updateOne(
      { _id: customer._id },
      { $set: { password_failed_count: count >= MAX_FAILS ? 0 : count, ...(count >= MAX_FAILS ? { password_locked_until: new Date(Date.now() + LOCK_MS) } : {}) } }
    );
    if (count >= MAX_FAILS) throw locked();
  }

  async #newRecovery(customerId) {
    const code = newRecoveryCode();
    await Customer.updateOne(
      { _id: customerId },
      { $set: { recovery_code_hash: await hashPassword(normalizeRecovery(code)), recovery_code_created_at: new Date() } }
    );
    return code;
  }

  async #setPassword(customerId, password) {
    await Customer.updateOne(
      { _id: customerId },
      { $set: { password_hash: await hashPassword(password), password_set_at: new Date(), password_failed_count: 0, password_locked_until: null } }
    );
  }

  /** POST /auth/neighbour/register: a My Neighbour account (no phone needed). */
  async registerNeighbour(body = {}) {
    const name = parseName(body.name);
    const username = parseUsername(body.username);
    const password = parsePassword(body.password);
    const services = neighbourService.parseServices(body.services);
    let customer;
    try {
      const created = await Customer.create({ name, username, home_app: 'neighbour', is_verified: true, last_login_at: new Date() });
      customer = created.toObject();
    } catch (error) {
      if (error?.code === 11000) throw ApiError.conflict('Someone already has this username. Choose another one.', 'USERNAME_TAKEN');
      throw error;
    }
    await this.#setPassword(customer._id, password);
    const recoveryCode = await this.#newRecovery(customer._id);
    customer = await Customer.findById(customer._id).lean();
    const session = await authService.signedInWith(customer, 'password');
    // Their My Neighbour profile: name, the same username when free, services.
    const identity = await identityService.ensureCustomer(customer);
    await neighbourService.setupNeighbourAccount(identity, { name, username, services });
    return { ...session, recovery_code: recoveryCode };
  }

  /** POST /auth/password-login { identifier: username or phone, password }. */
  async passwordLogin(body = {}) {
    if (typeof body.password !== 'string' || !body.password) {
      throw ApiError.badRequest('Enter your password.', { password: 'expected a non-empty string' });
    }
    const customer = await this.#findForLogin(body.identifier ?? body.username);
    if (!customer || !customer.password_hash) throw wrongCredentials();
    await this.#checkLock(customer);
    if (!(await comparePassword(body.password, customer.password_hash))) {
      await this.#failed(customer);
      throw wrongCredentials();
    }
    await Customer.updateOne({ _id: customer._id }, { $set: { password_failed_count: 0, password_locked_until: null, last_login_at: new Date() } });
    return authService.signedInWith(await customerRepository.findById(customer._id), 'password');
  }

  /**
   * PUT /auth/me/login: the signed-in customer sets or changes their username
   * and password. Changing an existing password needs the current one. The
   * first password also gives the recovery code (shown once).
   */
  async updateLogin(customerDoc, body = {}, tokenPayload = null) {
    const customer = await Customer.findById(customerDoc._id).select(withSecrets).lean();
    const $set = {};
    const changingPassword = body.password !== undefined;
    const changingUsername = body.username !== undefined;
    if (!changingPassword && !changingUsername) throw ApiError.badRequest('Nothing to change.', { password: 'expected a username or a password' });
    if (customer.password_hash && changingPassword) {
      if (typeof body.current_password !== 'string' || !(await comparePassword(body.current_password, customer.password_hash))) {
        throw ApiError.badRequest('Your current password is not right.', { current_password: 'wrong password' });
      }
    }
    if (changingUsername) {
      if (body.username === null || body.username === '') {
        if (!customer.phone_number && !customer.email_verified_at) {
          throw ApiError.badRequest('Keep a username: your account has no phone or email to sign in with.', { username: 'required' });
        }
        $set.username = undefined;
      } else {
        $set.username = parseUsername(body.username);
      }
    }
    if (changingPassword && !customer.username && !$set.username && !customer.phone_number) {
      throw ApiError.badRequest('Choose a username too.', { username: 'required with a password' });
    }
    const password = changingPassword ? parsePassword(body.password) : null;
    try {
      if ('username' in $set) {
        await Customer.updateOne({ _id: customer._id }, $set.username ? { $set: { username: $set.username } } : { $unset: { username: 1 } });
      }
    } catch (error) {
      if (error?.code === 11000) throw ApiError.conflict('Someone already has this username. Choose another one.', 'USERNAME_TAKEN');
      throw error;
    }
    let recoveryCode = null;
    if (password) {
      await this.#setPassword(customer._id, password);
      if (!customer.recovery_code_hash) recoveryCode = await this.#newRecovery(customer._id);
      // A changed password signs out the other devices.
      if (customer.password_hash) {
        await revokeAllSessions(Customer, customer._id, { keepPayload: tokenPayload, reason: 'password_changed' });
      }
    }
    const fresh = await customerRepository.findById(customer._id);
    return { customer: (await authService.me(fresh)).customer, ...(recoveryCode ? { recovery_code: recoveryCode } : {}) };
  }

  /** POST /auth/me/recovery-code { password }: a new recovery code; the old one stops working. */
  async regenerateRecovery(customerDoc, body = {}) {
    const customer = await Customer.findById(customerDoc._id).select(withSecrets).lean();
    if (!customer.password_hash) throw ApiError.badRequest('Set a password first.', { password: 'no password yet' });
    if (typeof body.password !== 'string' || !(await comparePassword(body.password, customer.password_hash))) {
      throw ApiError.badRequest('Your password is not right.', { password: 'wrong password' });
    }
    return { recovery_code: await this.#newRecovery(customer._id) };
  }

  /** POST /auth/password-reset/send-code { identifier: phone or email }. */
  async sendResetCode(body = {}) {
    const identifier = identifierFrom(body, 'phone_number', 'email');
    const customer = identifier.type === 'phone'
      ? await customerRepository.findByPhone(identifier.value)
      : await customerRepository.findByEmail(identifier.value);
    if (!customer || (identifier.type === 'email' && !customer.email_verified_at)) {
      throw ApiError.notFound('No account uses this phone or email. Check it, or use your recovery code.', 'ACCOUNT_NOT_FOUND');
    }
    const sent = await loginOtpService.send({ identifier, purpose: 'customer', context: 'password_reset', label: 'password reset' });
    return { identifier: identifier.value, ...sent };
  }

  /** POST /auth/password-reset { identifier, code, new_password }: signs in with the new password. */
  async resetPassword(body = {}) {
    const identifier = identifierFrom(body, 'phone_number', 'email');
    const password = parsePassword(body.new_password, 'new_password');
    await loginOtpService.verify({ identifier, purpose: 'customer', context: 'password_reset', code: body.code });
    const found = identifier.type === 'phone'
      ? await customerRepository.findByPhone(identifier.value)
      : await customerRepository.findByEmail(identifier.value);
    if (!found) throw ApiError.notFound('No account uses this phone or email.', 'ACCOUNT_NOT_FOUND');
    const customer = await Customer.findById(found._id).select(withSecrets).lean();
    await this.#setPassword(customer._id, password);
    // A phone-only account gets a username suggestion later; password sign-in works with the phone.
    const recoveryCode = customer.recovery_code_hash ? null : await this.#newRecovery(customer._id);
    await revokeAllSessions(Customer, customer._id, { reason: 'password_reset' });
    const session = await authService.signedInWith(await customerRepository.findById(customer._id), 'otp');
    return { ...session, ...(recoveryCode ? { recovery_code: recoveryCode } : {}) };
  }

  /**
   * POST /auth/recover { identifier: username or phone, recovery_code, new_password }:
   * back into the same account without the phone. Every other device is
   * signed out and a new recovery code replaces the used one.
   */
  async recover(body = {}) {
    const password = parsePassword(body.new_password, 'new_password');
    const code = normalizeRecovery(body.recovery_code);
    if (code.length !== 16) throw ApiError.badRequest('Enter the 16-character recovery code.', { recovery_code: 'expected 16 characters' });
    const customer = await this.#findForLogin(body.identifier ?? body.username);
    const bad = () => ApiError.unauthorized('Wrong username or recovery code.', 'INVALID_RECOVERY_CODE');
    if (!customer || !customer.recovery_code_hash) throw bad();
    await this.#checkLock(customer);
    if (!(await comparePassword(code, customer.recovery_code_hash))) {
      await this.#failed(customer);
      throw bad();
    }
    if (customer.is_active === false) throw ApiError.forbidden('This account is switched off. Contact support.', 'ACCOUNT_INACTIVE');
    await this.#setPassword(customer._id, password);
    const recoveryCode = await this.#newRecovery(customer._id);
    await revokeAllSessions(Customer, customer._id, { reason: 'account_recovered' });
    await Customer.updateOne({ _id: customer._id }, { $set: { last_login_at: new Date() } });
    const session = await authService.signedInWith(await customerRepository.findById(customer._id), 'recovery_code');
    return { ...session, recovery_code: recoveryCode };
  }
}

module.exports = new CustomerLoginService();
module.exports.parseUsername = parseUsername;
module.exports.newRecoveryCode = newRecoveryCode;
