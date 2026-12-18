const mongoose = require('mongoose');
const ApiError = require('./ApiError');
const { DAY_MS } = require('./time');
const { RevokedToken, SessionActivity, AuthSession } = require('../models');

// Activity is written at most this often per session (not on every request).
const ACTIVITY_WRITE_EVERY_MS = 60 * 1000;

// Which AuthSession account_type each account model's sessions have.
const ACCOUNT_TYPE_BY_MODEL = {
  Customer: 'customer',
  Vendor: 'vendor',
  KitchenStaff: 'staff',
  Driver: 'driver',
  Admin: 'admin',
};

/**
 * Session revocation for every account type (customer, vendor, driver, admin):
 *  - every token issued since trusted devices exist names its device session
 *    (`sid`, an AuthSession): a signed-out, revoked or expired device is
 *    refused at once, whatever token it shows,
 *  - signing out also revokes that one token (by its id, `jti`),
 *  - "sign out everywhere" (and a password change) sets the account's
 *    `sessions_valid_after`: tokens issued before it are refused, except the
 *    one kept for the device that asked (`sessions_kept_jti`); and revokes
 *    every device session but that device's.
 * Tokens are signed JWTs, so these checks run on every request in the
 * requireXAuth middlewares. Tokens from before trusted devices (no `sid`)
 * keep working until they expire or are signed out.
 */
async function assertSessionActive(payload, account) {
  if (payload.jti && (await RevokedToken.exists({ jti: payload.jti }))) {
    throw ApiError.unauthorized('You signed out of this session. Please log in again.', 'SESSION_REVOKED');
  }
  const validAfter = account?.sessions_valid_after ? new Date(account.sessions_valid_after).getTime() : 0;
  const kept = payload.jti && payload.jti === account?.sessions_kept_jti;
  // Older tokens only carry whole seconds (iat).
  const issuedAt = payload.iat_ms || payload.iat * 1000;
  if (validAfter && issuedAt < validAfter && !kept) {
    throw ApiError.unauthorized('This session was signed out. Please log in again.', 'SESSION_REVOKED');
  }
  if (payload.sid !== undefined) await assertDeviceSession(payload, account);
}

/** The token's device session must exist, belong to this account and still be valid. */
async function assertDeviceSession(payload, account) {
  if (!mongoose.isValidObjectId(payload.sid)) {
    throw ApiError.unauthorized('Invalid or malformed token.', 'INVALID_TOKEN');
  }
  const session = await AuthSession.findById(payload.sid)
    .select('account_id revoked_at expires_at last_used_at')
    .lean();
  if (!session || String(session.account_id) !== String(account?._id)) {
    throw ApiError.unauthorized('Invalid or malformed token.', 'INVALID_TOKEN');
  }
  if (session.revoked_at) {
    throw ApiError.unauthorized('This device was signed out. Please log in again.', 'SESSION_REVOKED');
  }
  const now = Date.now();
  if (new Date(session.expires_at).getTime() <= now) {
    throw ApiError.unauthorized('Your session on this device has expired. Please log in again.', 'SESSION_EXPIRED');
  }
  if (now - new Date(session.last_used_at).getTime() > ACTIVITY_WRITE_EVERY_MS) {
    await AuthSession.updateOne({ _id: session._id }, { $set: { last_used_at: new Date(now) } });
  }
}

/** Ends one device session (no-op when it already ended). */
async function revokeDeviceSession(sessionId, reason) {
  if (!mongoose.isValidObjectId(sessionId)) return false;
  const result = await AuthSession.updateOne(
    { _id: sessionId, revoked_at: null },
    { $set: { revoked_at: new Date(), revoked_reason: reason } }
  );
  return result.modifiedCount > 0;
}

/** Ends every device session of an account, except `exceptSessionId`'s. */
async function revokeDeviceSessions(accountType, accountId, { exceptSessionId = null, reason = 'signed_out_everywhere' } = {}) {
  const filter = { account_type: accountType, account_id: accountId, revoked_at: null };
  if (exceptSessionId && mongoose.isValidObjectId(exceptSessionId)) filter._id = { $ne: exceptSessionId };
  const result = await AuthSession.updateMany(filter, { $set: { revoked_at: new Date(), revoked_reason: reason } });
  return result.modifiedCount;
}

/** Signs out one token (until it would have expired anyway). */
async function revokeToken(payload) {
  if (!payload?.jti) return;
  const expiresAt = payload.exp ? new Date(payload.exp * 1000) : new Date(Date.now() + 30 * DAY_MS);
  await RevokedToken.updateOne({ jti: payload.jti }, { $set: { expires_at: expiresAt } }, { upsert: true });
}

/**
 * Signs out every session of an account issued until now; `keepPayload` (the
 * token of the device asking, e.g. after a password change) keeps working,
 * and so does its device session.
 */
async function revokeAllSessions(Model, accountId, { keepPayload = null, reason = 'signed_out_everywhere' } = {}) {
  const now = Date.now();
  await Model.updateOne(
    { _id: accountId },
    { $set: { sessions_valid_after: new Date(now), sessions_kept_jti: keepPayload?.jti || null } }
  );
  const accountType = ACCOUNT_TYPE_BY_MODEL[Model.modelName];
  if (accountType) {
    await revokeDeviceSessions(accountType, accountId, { exceptSessionId: keepPayload?.sid || null, reason });
  }
}

/**
 * Route handlers for one account type: `logout` signs out this device,
 * `logoutAll` every device (this one included). `reqKey` is where the auth
 * middleware put the account (req.customer, req.vendor, ...). `onSignedOut`
 * (from sessionService) also removes the website's session cookie.
 */
const sessionHandlers = (Model, reqKey, { onSignedOut = null } = {}) => ({
  logout: async (req, res, next) => {
    try {
      await revokeToken(req.tokenPayload);
      if (req.tokenPayload?.sid) await revokeDeviceSession(req.tokenPayload.sid, 'signed_out');
      if (onSignedOut) onSignedOut(req, { everywhere: false });
      res.json({ signed_out: true });
    } catch (error) {
      next(error);
    }
  },
  logoutAll: async (req, res, next) => {
    try {
      await revokeAllSessions(Model, req[reqKey]._id);
      await revokeToken(req.tokenPayload);
      if (onSignedOut) onSignedOut(req, { everywhere: true });
      res.json({ signed_out: true, all_devices: true });
    } catch (error) {
      next(error);
    }
  },
});

/**
 * Idle timeout (admin sessions): a session unused for `idleMinutes` is
 * signed out, even though its token hasn't expired: e.g. an admin who walked
 * away from a shared computer, or a tab closed and reopened later. Tracked
 * per device session when the token has one (its renewed tokens share the
 * same idle clock), else per token.
 */
async function assertNotIdle(payload, idleMinutes) {
  const key = payload?.sid || payload?.jti;
  if (!key || !idleMinutes) return;
  const now = Date.now();
  const activity = await SessionActivity.findOne({ jti: key }).lean();
  if (activity && now - new Date(activity.last_seen_at).getTime() > idleMinutes * 60 * 1000) {
    await revokeToken(payload);
    if (payload.sid) await revokeDeviceSession(payload.sid, 'idle');
    throw ApiError.unauthorized(
      `You were signed out after ${idleMinutes} minutes without activity. Please log in again.`,
      'SESSION_IDLE'
    );
  }
  if (!activity || now - new Date(activity.last_seen_at).getTime() > ACTIVITY_WRITE_EVERY_MS) {
    await SessionActivity.updateOne(
      { jti: key },
      { $set: { last_seen_at: new Date(now), expires_at: activityExpiry(payload, idleMinutes, now) } },
      { upsert: true }
    );
  }
}

/**
 * How long an activity record is kept. Per token: until the token expires.
 * Per device session: well past the short access tokens, so a renewal after
 * a long pause still finds it and is refused as idle.
 */
function activityExpiry(payload, idleMinutes, now) {
  if (payload.sid) return new Date(now + Math.max(DAY_MS, idleMinutes * 60 * 1000 * 2));
  return new Date(payload.exp ? payload.exp * 1000 : now + DAY_MS);
}

/**
 * True when the admin device session `key` (sid) was unused for longer than
 * `idleMinutes`; `fallbackLastSeen` (the session's own last use) counts when
 * there is no activity record.
 */
async function isIdle(key, idleMinutes, fallbackLastSeen = null) {
  if (!key || !idleMinutes) return false;
  const activity = await SessionActivity.findOne({ jti: String(key) }).lean();
  const lastSeen = activity?.last_seen_at || fallbackLastSeen;
  return Boolean(lastSeen && Date.now() - new Date(lastSeen).getTime() > idleMinutes * 60 * 1000);
}

/** Starts the idle clock of a new admin device session. */
async function recordActivity(key, idleMinutes) {
  if (!key || !idleMinutes) return;
  const now = Date.now();
  await SessionActivity.updateOne(
    { jti: String(key) },
    { $set: { last_seen_at: new Date(now), expires_at: activityExpiry({ sid: key }, idleMinutes, now) } },
    { upsert: true }
  );
}

module.exports = {
  assertSessionActive,
  assertNotIdle,
  isIdle,
  recordActivity,
  revokeToken,
  revokeAllSessions,
  revokeDeviceSession,
  revokeDeviceSessions,
  sessionHandlers,
  ACCOUNT_TYPE_BY_MODEL,
};
