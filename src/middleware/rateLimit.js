const ApiError = require('../utils/ApiError');

/**
 * Minimal in-memory fixed-window rate limiter keyed by client IP: the overall
 * API limit (app.js), sign-in endpoints, and endpoints that call paid or
 * fair-use third-party services. Suitable for a single instance; swap for a
 * shared store if the API scales out. Behind a proxy, set TRUST_PROXY so the
 * IP is the visitor's.
 *
 * `keyBy(req)` narrows the bucket further: table ordering counts per table on
 * each network, since every guest on a restaurant's Wi-Fi shares one address.
 */
function rateLimit({ windowMs, max, code = 'RATE_LIMITED', message = 'Too many requests. Please slow down.', keyBy = null }) {
  const buckets = new Map();

  return (req, res, next) => {
    const now = Date.now();
    if (buckets.size >= 5000) {
      for (const [key, bucket] of buckets.entries()) {
        if (now - bucket.start >= windowMs) buckets.delete(key);
      }
    }

    const key = `${req.ip || 'anonymous'}${keyBy ? `|${String(keyBy(req) || '').slice(0, 80)}` : ''}`;
    let bucket = buckets.get(key);
    if (!bucket || now - bucket.start >= windowMs) {
      bucket = { start: now, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;

    if (bucket.count > max) return next(ApiError.tooMany(message, code));
    return next();
  };
}

module.exports = rateLimit;
