const UNITS = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };

/**
 * A duration as written in .env ('15m', '12h', '30d', '45s', or a number of
 * seconds, as jsonwebtoken reads `expiresIn`) in milliseconds; `fallbackMs`
 * when it can't be read.
 */
function durationMs(value, fallbackMs) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value * 1000;
  const match = /^\s*(\d+(?:\.\d+)?)\s*([smhd]?)\s*$/i.exec(String(value ?? ''));
  if (!match) return fallbackMs;
  const amount = Number(match[1]);
  const unit = (match[2] || 's').toLowerCase();
  const ms = amount * UNITS[unit];
  return ms > 0 ? ms : fallbackMs;
}

module.exports = { durationMs };
