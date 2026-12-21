const mongoose = require('mongoose');
const timestamps = require('./timestamps');

/**
 * One signed-in device (a "trusted device"): created when someone proves who
 * they are (a sign-in code, or an admin's password), and valid until it
 * expires, is signed out, or is revoked. Every access token carries its id
 * (`sid`), so signing a device out stops its tokens at once.
 *
 * The website also gets a refresh token in an HttpOnly cookie
 * (`<session id>.<secret>`). Only a keyed hash of the secret is stored; it
 * changes on every renewal, and the last few hashes are kept so a replayed
 * old token is recognised (and ends the session). See services/sessionService.js.
 */
const ACCOUNT_TYPES = ['customer', 'vendor', 'staff', 'driver', 'admin'];

const authSessionSchema = new mongoose.Schema(
  {
    // 'staff' is a kitchen employee (account_id is the KitchenStaff id).
    account_type: { type: String, enum: ACCOUNT_TYPES, required: true },
    account_id: { type: mongoose.Schema.Types.ObjectId, required: true },
    // The claims every access token of this session carries (sub, role,
    // staff_id, phone): never secrets.
    claims: { type: mongoose.Schema.Types.Mixed, required: true },
    // How the person proved who they were when this device was trusted.
    verified_with: {
      type: String,
      enum: ['otp', 'password', 'password_2fa', 'phone_otp_password', 'recovery_code', 'workspace_switch', 'session_upgrade'],
      required: true,
    },
    // 'web': renewed through the HttpOnly cookie; 'app': one long bearer token (mobile apps).
    client: { type: String, enum: ['web', 'app'], required: true },
    refresh_token_hash: { type: String, default: null },
    previous_refresh_hashes: { type: [String], default: [] },
    rotated_at: { type: Date, default: null },
    device_label: { type: String, default: '' },
    device_fingerprint: { type: String, default: '' },
    user_agent: { type: String, default: '' },
    created_ip: { type: String, default: '' },
    last_ip: { type: String, default: '' },
    last_used_at: { type: Date, required: true },
    expires_at: { type: Date, required: true },
    revoked_at: { type: Date, default: null },
    revoked_reason: { type: String, default: null },
  },
  { timestamps }
);

// "My devices" and "sign out everywhere" look sessions up by account.
authSessionSchema.index({ account_type: 1, account_id: 1, revoked_at: 1, expires_at: -1 });
// Kept a week after they expire (a late replay is still recognised), then deleted.
authSessionSchema.index({ expires_at: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

module.exports = mongoose.model('AuthSession', authSessionSchema);
module.exports.ACCOUNT_TYPES = ACCOUNT_TYPES;
