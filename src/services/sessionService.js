const crypto = require('crypto');
const mongoose = require('mongoose');
const config = require('../config');
const ApiError = require('../utils/ApiError');
const { signToken } = require('../utils/jwt');
const { durationMs } = require('../utils/duration');
const { describeDevice } = require('../utils/device');
const { currentRequest, queueCookie, readCookies } = require('../utils/requestContext');
const {
  revokeToken,
  revokeDeviceSession,
  revokeDeviceSessions,
  isIdle,
  recordActivity,
} = require('../utils/sessions');
const { AuthSession } = require('../models');
const { LOADERS } = require('./sessionAccounts');

/**
 * Trusted devices.
 *
 * Proving who you are (a sign-in code; an admin's password and SMS code)
 * creates a device session (AuthSession). Each access token names it (`sid`),
 * so the device can be listed, signed out on its own, or ended by "sign out
 * everywhere", and its tokens stop at once.
 *
 * Two kinds of client:
 *  - The website sends `X-Auth-Mode: cookie`. It gets a short access token
 *    (ACCESS_TOKEN_TTL, kept in memory only) and a refresh token in an
 *    HttpOnly, Secure, SameSite cookie scoped to its role's /auth path. It
 *    renews with POST …/auth/session/refresh. Every renewal replaces the
 *    refresh token (rotation). A replayed old one ends the session (the
 *    likely thief and the owner both have to sign in again with a code).
 *  - Everyone else (the mobile apps) is unchanged: one bearer token for the
 *    whole session (JWT_EXPIRES_IN, admins ADMIN_JWT_EXPIRES_IN), now also
 *    bound to a device session so it can be listed and revoked.
 *
 * A device stays trusted for TRUSTED_SESSION_DAYS (30) after its code, and
 * never longer: renewing never extends it, so a new code is due when it ends.
 * Admin sessions keep their 12 h life and 30 min idle timeout, renewal or not.
 */

const API_PREFIX = '/api/v1';
// Per role ("family"): the cookie and the routes it is sent to (and only those).
const FAMILIES = {
  customer: { cookie: 'kl_session', path: `${API_PREFIX}/auth`, types: ['customer'] },
  vendor: { cookie: 'kl_vendor_session', path: `${API_PREFIX}/vendor/auth`, types: ['vendor', 'staff'] },
  driver: { cookie: 'kl_driver_session', path: `${API_PREFIX}/driver/auth`, types: ['driver'] },
  admin: { cookie: 'kl_admin_session', path: `${API_PREFIX}/admin/auth`, types: ['admin'] },
};
const FAMILY_OF_TYPE = { customer: 'customer', vendor: 'vendor', staff: 'vendor', driver: 'driver', admin: 'admin' };
const PREVIOUS_HASHES_KEPT = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

const hashSecret = (secret) => crypto.createHmac('sha256', config.auth.jwtSecret).update(String(secret)).digest('hex');
const sameHash = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
};
const newSecret = () => crypto.randomBytes(32).toString('base64url');

const isCookieMode = (req) => String(req?.get?.('x-auth-mode') || '').toLowerCase() === 'cookie';
const clientIp = (req) => String(req?.ip || '').slice(0, 64);

/** How long a newly trusted device stays trusted. */
function sessionLifetimeMs(family) {
  if (family === 'admin') return durationMs(config.admin.jwtExpiresIn, 12 * 60 * 60 * 1000);
  return Math.max(1, config.auth.trustedSessionDays) * DAY_MS;
}
/** Lifetime of one bearer token for clients without cookies (as before). */
function appTokenTtlMs(family) {
  if (family === 'admin') return durationMs(config.admin.jwtExpiresIn, 12 * 60 * 60 * 1000);
  return durationMs(config.auth.jwtExpiresIn, 30 * DAY_MS);
}
const accessTokenTtlMs = () => durationMs(config.auth.accessTokenTtl, 15 * 60 * 1000);

const sessionExpired = () =>
  ApiError.unauthorized('Your session on this device has expired. Please sign in again.', 'SESSION_EXPIRED');
const sessionRevoked = () =>
  ApiError.unauthorized('This device was signed out. Please sign in again.', 'SESSION_REVOKED');
const noSession = () => ApiError.unauthorized('You are not signed in on this device.', 'SESSION_MISSING');

/** The public view of a device session (never its hashes or full user agent). */
const serializeSession = (session, currentId = null) => ({
  id: String(session._id),
  device: session.device_label || 'Unknown device',
  client: session.client,
  verified_with: session.verified_with,
  created_at: session.created_at,
  last_used_at: session.last_used_at,
  expires_at: session.expires_at,
  current: currentId !== null && String(session._id) === String(currentId),
});

class SessionService {
  /** The website's cookie settings for a family (path-scoped, HttpOnly). */
  #cookieOptions(family, maxAgeMs) {
    const sameSite = ['lax', 'none', 'strict'].includes(config.auth.cookie.sameSite) ? config.auth.cookie.sameSite : 'strict';
    return {
      httpOnly: true,
      // SameSite=None is only accepted by browsers together with Secure.
      secure: config.auth.cookie.secure || sameSite === 'none',
      sameSite,
      path: FAMILIES[family].path,
      ...(maxAgeMs !== undefined ? { maxAge: Math.max(0, Math.floor(maxAgeMs)) } : {}),
    };
  }

  #setCookie(family, session, secret) {
    const remaining = new Date(session.expires_at).getTime() - Date.now();
    queueCookie({
      name: FAMILIES[family].cookie,
      value: `${session._id}.${secret}`,
      options: this.#cookieOptions(family, remaining),
    });
  }

  /** Removes the website's cookie for this family from the current answer. */
  clearCookie(family) {
    queueCookie({ name: FAMILIES[family].cookie, clear: true, options: this.#cookieOptions(family) });
  }

  /**
   * After a bearer sign-out: removes the cookie only if it is this session's
   * (or every session ended), so a newer sign-in's cookie on the same browser
   * is never wiped by signing out an older token.
   */
  clearCookieAfterSignOut(family, req, { everywhere = false } = {}) {
    if (everywhere) return this.clearCookie(family);
    const cookie = this.#readCookie(family, req);
    if (cookie && cookie.id === String(req.tokenPayload?.sid || '')) this.clearCookie(family);
  }

  #signAccess(session, { cookieMode }) {
    const family = FAMILY_OF_TYPE[session.account_type];
    const remaining = new Date(session.expires_at).getTime() - Date.now();
    const ttl = Math.min(cookieMode ? accessTokenTtlMs() : appTokenTtlMs(family), remaining);
    const token = signToken({ ...session.claims, sid: String(session._id) }, { expiresIn: Math.max(1, Math.floor(ttl / 1000)) });
    return { token, ttlSeconds: Math.max(1, Math.floor(ttl / 1000)) };
  }

  /**
   * Latest moment a session started from an existing one may last: a
   * workspace switch (no new code) never outlives the session it came from.
   */
  async #parentExpiry(req) {
    const payload = req?.tokenPayload;
    if (!payload) return null;
    if (payload.sid && mongoose.isValidObjectId(payload.sid)) {
      const parent = await AuthSession.findById(payload.sid).select('expires_at').lean();
      if (parent) return new Date(parent.expires_at).getTime();
    }
    return payload.exp ? payload.exp * 1000 : null;
  }

  /**
   * Trusts the current device for an account that just proved who it is, and
   * returns the session part of the sign-in answer:
   * `{ token, token_type, expires_in[, session] }`. The website (cookie mode)
   * also gets the refresh cookie; `expires_in` stays the configured text for
   * the apps, exactly as before.
   *
   * @param {{ accountType: 'customer'|'vendor'|'staff'|'driver'|'admin',
   *           accountId: *, claims: object, verifiedWith: string }} options
   */
  async issue({ accountType, accountId, claims, verifiedWith }) {
    const req = currentRequest();
    const family = FAMILY_OF_TYPE[accountType];
    const cookieMode = isCookieMode(req);
    const now = Date.now();
    let expiresAt = now + sessionLifetimeMs(family);
    const parentExpiry = await this.#parentExpiry(req);
    if (parentExpiry) expiresAt = Math.min(expiresAt, parentExpiry);
    if (expiresAt <= now) throw sessionExpired();

    const device = describeDevice(req?.get?.('user-agent'));
    const secret = cookieMode ? newSecret() : null;
    const session = await AuthSession.create({
      account_type: accountType,
      account_id: accountId,
      claims,
      verified_with: req?.tokenPayload ? 'workspace_switch' : verifiedWith,
      client: cookieMode ? 'web' : 'app',
      refresh_token_hash: secret ? hashSecret(secret) : null,
      device_label: device.label,
      device_fingerprint: device.fingerprint,
      user_agent: device.userAgent,
      created_ip: clientIp(req),
      last_ip: clientIp(req),
      last_used_at: new Date(now),
      expires_at: new Date(expiresAt),
    });
    if (family === 'admin') await recordActivity(session._id, config.admin.idleTimeoutMinutes);

    const { token } = this.#signAccess(session, { cookieMode });
    if (!cookieMode) {
      return {
        token,
        token_type: 'Bearer',
        expires_in: family === 'admin' ? config.admin.jwtExpiresIn : config.auth.jwtExpiresIn,
      };
    }
    this.#setCookie(family, session, secret);
    return {
      token,
      token_type: 'Bearer',
      expires_in: config.auth.accessTokenTtl,
      session: serializeSession(session, session._id),
    };
  }

  /** `{ session, secret }` from this family's cookie, or null. */
  #readCookie(family, req) {
    const raw = readCookies(req)[FAMILIES[family].cookie];
    if (typeof raw !== 'string') return null;
    const [id, secret, extra] = raw.split('.');
    if (extra !== undefined || !mongoose.isValidObjectId(id) || !secret || secret.length > 100) return null;
    return { id, secret };
  }

  #assertCookieMode(req) {
    if (!isCookieMode(req)) {
      throw ApiError.badRequest('This request needs the X-Auth-Mode: cookie header.', { 'x-auth-mode': 'expected "cookie"' });
    }
  }

  /**
   * The website renews its access token with the refresh cookie (no code):
   * valid, unexpired, not revoked, same kind of device, account still allowed.
   * The refresh token is replaced each time; showing an old one again (after
   * the short grace for two tabs renewing together) ends the session.
   */
  async refresh(family, req) {
    this.#assertCookieMode(req);
    const cookie = this.#readCookie(family, req);
    if (!cookie) {
      this.clearCookie(family);
      throw noSession();
    }
    const session = await AuthSession.findOne({ _id: cookie.id, account_type: { $in: FAMILIES[family].types } }).lean();
    if (!session) {
      this.clearCookie(family);
      throw noSession();
    }
    try {
      return await this.#renew(family, session, cookie.secret, req);
    } catch (error) {
      if (error instanceof ApiError && [401, 403].includes(error.statusCode)) {
        this.clearCookie(family);
      }
      throw error;
    }
  }

  async #renew(family, session, secret, req) {
    const now = Date.now();
    if (session.revoked_at) throw sessionRevoked();
    if (new Date(session.expires_at).getTime() <= now) throw sessionExpired();

    const presented = hashSecret(secret);
    const isCurrent = sameHash(presented, session.refresh_token_hash);
    const previousIndex = (session.previous_refresh_hashes || []).findIndex((hash) => sameHash(presented, hash));
    if (!isCurrent && previousIndex === -1) {
      // Not a token this session ever issued: refused, the session itself untouched.
      throw ApiError.unauthorized('You are not signed in on this device.', 'INVALID_SESSION');
    }
    const lastIndex = (session.previous_refresh_hashes || []).length - 1;
    const withinGrace = !isCurrent
      && previousIndex === lastIndex
      && session.rotated_at
      && now - new Date(session.rotated_at).getTime() <= config.auth.refreshReuseGraceSeconds * 1000;
    if (!isCurrent && !withinGrace) {
      // A refresh token that was already replaced came back: it was copied.
      await revokeDeviceSession(session._id, 'refresh_token_reuse');
      console.warn(`[sessions] refresh token reused for session ${session._id}; session revoked`);
      throw sessionRevoked();
    }

    // The cookie was made for another kind of device (browser or system).
    const device = describeDevice(req.get('user-agent'));
    if (session.device_fingerprint && device.fingerprint !== session.device_fingerprint) {
      await revokeDeviceSession(session._id, 'device_changed');
      console.warn(`[sessions] session ${session._id} presented from a different device; session revoked`);
      throw sessionRevoked();
    }

    if (family === 'admin' && (await isIdle(session._id, config.admin.idleTimeoutMinutes, session.last_used_at))) {
      await revokeDeviceSession(session._id, 'idle');
      throw ApiError.unauthorized(
        `You were signed out after ${config.admin.idleTimeoutMinutes} minutes without activity. Please log in again.`,
        'SESSION_IDLE'
      );
    }

    // The account must still be allowed in (suspended, deleted, deactivated ...).
    const { account } = await LOADERS[family](session.claims);
    if (String(account._id) !== String(session.account_id)) throw sessionRevoked();
    // ("Sign out everywhere" and password changes mark the sessions they end
    // revoked, so `revoked_at` above already covers them.)

    if (withinGrace) {
      // The other tab already renewed: a token for this one, cookie unchanged.
      return this.#renewalAnswer(session);
    }
    const nextSecret = newSecret();
    const rotated = await AuthSession.findOneAndUpdate(
      { _id: session._id, refresh_token_hash: session.refresh_token_hash, revoked_at: null },
      {
        $set: { refresh_token_hash: hashSecret(nextSecret), rotated_at: new Date(now), last_used_at: new Date(now), last_ip: clientIp(req) },
        $push: { previous_refresh_hashes: { $each: [session.refresh_token_hash], $slice: -PREVIOUS_HASHES_KEPT } },
      },
      { returnDocument: 'after' }
    ).lean();
    if (!rotated) {
      // Another request renewed it a moment ago: judged again as a repeat.
      const latest = await AuthSession.findById(session._id).lean();
      if (!latest) throw noSession();
      return this.#renew(family, latest, secret, req);
    }
    this.#setCookie(family, rotated, nextSecret);
    return this.#renewalAnswer(rotated);
  }

  #renewalAnswer(session) {
    const { token } = this.#signAccess(session, { cookieMode: true });
    return {
      token,
      token_type: 'Bearer',
      expires_in: config.auth.accessTokenTtl,
      session: serializeSession(session, session._id),
    };
  }

  /**
   * The website signs this device out with its cookie alone (its access token
   * may have expired already): the session ends and the cookie is removed.
   */
  async signOutWithCookie(family, req) {
    this.#assertCookieMode(req);
    const cookie = this.#readCookie(family, req);
    this.clearCookie(family);
    if (!cookie) return { signed_out: true };
    const session = await AuthSession.findOne({ _id: cookie.id, account_type: { $in: FAMILIES[family].types } })
      .select('refresh_token_hash previous_refresh_hashes')
      .lean();
    const presented = hashSecret(cookie.secret);
    const known = session && [session.refresh_token_hash, ...(session.previous_refresh_hashes || [])].some((hash) => sameHash(presented, hash));
    if (known) await revokeDeviceSession(session._id, 'signed_out');
    return { signed_out: true };
  }

  /**
   * Moves a website session from before trusted devices (a long bearer token
   * kept in the browser's storage) to the cookie: same expiry, no new code.
   * The old token is signed out.
   */
  async upgrade(family, req, { accountType, accountId }) {
    this.#assertCookieMode(req);
    const payload = req.tokenPayload;
    const now = Date.now();
    const tokenExpiry = payload.exp ? payload.exp * 1000 : now;
    const device = describeDevice(req.get('user-agent'));
    const secret = newSecret();
    let session = null;
    if (payload.sid && mongoose.isValidObjectId(payload.sid)) {
      session = await AuthSession.findOneAndUpdate(
        { _id: payload.sid, account_id: accountId, revoked_at: null },
        { $set: { client: 'web', refresh_token_hash: hashSecret(secret), rotated_at: new Date(now), last_used_at: new Date(now) } },
        { returnDocument: 'after' }
      ).lean();
    }
    if (!session) {
      const { jti, iat, iat_ms: iatMs, exp, sid, ...claims } = payload;
      const expiresAt = Math.min(tokenExpiry, now + sessionLifetimeMs(family));
      if (expiresAt <= now) throw sessionExpired();
      session = (await AuthSession.create({
        account_type: accountType,
        account_id: accountId,
        claims,
        verified_with: 'session_upgrade',
        client: 'web',
        refresh_token_hash: hashSecret(secret),
        device_label: device.label,
        device_fingerprint: device.fingerprint,
        user_agent: device.userAgent,
        created_ip: clientIp(req),
        last_ip: clientIp(req),
        last_used_at: new Date(now),
        expires_at: new Date(expiresAt),
      })).toObject();
      if (family === 'admin') await recordActivity(session._id, config.admin.idleTimeoutMinutes);
    }
    await revokeToken(payload);
    this.#setCookie(family, session, secret);
    return this.#renewalAnswer(session);
  }

  /** The account's devices that are still signed in, newest use first. */
  async list(accountType, accountId, currentSessionId = null) {
    const sessions = await AuthSession.find({
      account_type: accountType,
      account_id: accountId,
      revoked_at: null,
      expires_at: { $gt: new Date() },
    })
      .sort({ last_used_at: -1 })
      .limit(100)
      .lean();
    return { sessions: sessions.map((session) => serializeSession(session, currentSessionId)) };
  }

  /** Signs out one of the account's own devices (another account's id is "not found"). */
  async revokeOne(accountType, accountId, sessionId, currentSessionId = null) {
    if (!mongoose.isValidObjectId(sessionId)) throw ApiError.notFound('That device was not found.', 'SESSION_NOT_FOUND');
    const result = await AuthSession.updateOne(
      { _id: sessionId, account_type: accountType, account_id: accountId, revoked_at: null },
      { $set: { revoked_at: new Date(), revoked_reason: 'revoked_by_user' } }
    );
    if (result.modifiedCount === 0) throw ApiError.notFound('That device was not found.', 'SESSION_NOT_FOUND');
    const current = currentSessionId !== null && String(sessionId) === String(currentSessionId);
    if (current) this.clearCookie(FAMILY_OF_TYPE[accountType]);
    return { revoked: true, current };
  }

  /**
   * An administrator ends every session of an account (all its devices and
   * older tokens): it must sign in again with a code. Super admins only (route).
   */
  async revokeAccountByAdmin(admin, body = {}, req = null) {
    const MODELS = { customer: 'Customer', vendor: 'Vendor', staff: 'KitchenStaff', driver: 'Driver', admin: 'Admin' };
    const accountType = String(body.account_type || '');
    if (!MODELS[accountType]) {
      throw ApiError.badRequest('Choose which kind of account to sign out.', { account_type: `one of ${Object.keys(MODELS).join(', ')}` });
    }
    if (!mongoose.isValidObjectId(body.account_id)) {
      throw ApiError.badRequest('account_id is not a valid account.', { account_id: 'expected an account id' });
    }
    const Model = mongoose.model(MODELS[accountType]);
    const account = await Model.findById(body.account_id).select('_id').lean();
    if (!account) throw ApiError.notFound('That account was not found.', 'ACCOUNT_NOT_FOUND');
    // Before the sessions end: the admin's own sessions included, if it is them.
    const count = await AuthSession.countDocuments({ account_type: accountType, account_id: account._id, revoked_at: null });
    const { revokeAllSessions } = require('../utils/sessions');
    await revokeAllSessions(Model, account._id, { reason: 'revoked_by_admin' });
    const adminActionLogService = require('./adminActionLogService');
    await adminActionLogService.record(
      admin,
      { action: 'security.sessions_revoked', target_type: accountType, target_id: account._id, metadata: { sessions: count } },
      req
    );
    return { revoked: count, account_type: accountType, account_id: String(account._id) };
  }

  /** Signs out every other device of the account; this one stays. */
  async revokeOthers(accountType, accountId, currentSessionId) {
    const count = await revokeDeviceSessions(accountType, accountId, {
      exceptSessionId: currentSessionId,
      reason: 'revoked_by_user',
    });
    return { revoked: count };
  }
}

module.exports = new SessionService();
module.exports.FAMILIES = FAMILIES;
module.exports.FAMILY_OF_TYPE = FAMILY_OF_TYPE;
module.exports.serializeSession = serializeSession;
