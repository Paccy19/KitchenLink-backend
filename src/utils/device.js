/**
 * What device a sign-in came from, read from its User-Agent: a label people
 * recognise in "My devices" ("Chrome on Windows") and a coarse fingerprint
 * (browser family + operating system) that stays the same across browser
 * updates. Neither is proof of anything: a device is trusted only through its
 * session's secret, never through these.
 */
const BROWSERS = [
  ['Edge', /Edg(?:e|A|iOS)?\//],
  ['Opera', /OPR\/|Opera/],
  ['Samsung Internet', /SamsungBrowser\//],
  ['Firefox', /Firefox\/|FxiOS\//],
  ['Chrome', /Chrome\/|CriOS\//],
  ['Safari', /Version\/.*Safari\//],
];
const SYSTEMS = [
  ['Android', /Android/],
  ['iPhone', /iPhone/],
  ['iPad', /iPad/],
  ['Windows', /Windows/],
  ['macOS', /Mac OS X|Macintosh/],
  ['ChromeOS', /CrOS/],
  ['Linux', /Linux/],
];

const find = (list, ua) => (list.find(([, pattern]) => pattern.test(ua)) || [''])[0];

function describeDevice(userAgent) {
  const ua = typeof userAgent === 'string' ? userAgent.slice(0, 400) : '';
  if (!ua) return { label: 'Unknown device', fingerprint: '', userAgent: '' };
  // The Flutter apps (dart:io) and other non-browser clients.
  if (/^Dart\//.test(ua) || /KitchenLink/i.test(ua)) {
    return { label: 'KitchenLink app', fingerprint: 'app', userAgent: ua };
  }
  const browser = find(BROWSERS, ua);
  const system = find(SYSTEMS, ua);
  const label = browser && system ? `${browser} on ${system}` : browser || system || 'Unknown device';
  return { label, fingerprint: `${browser}|${system}`, userAgent: ua };
}

module.exports = { describeDevice };
