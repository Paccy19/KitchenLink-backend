// A browser for the trusted-device tests: its own User-Agent and cookie jar.
// Require after ./testServer (which prepares the environment).
const assert = require('node:assert/strict');
const h = require('./testServer');

const CHROME_WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const FIREFOX_LINUX = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0';
const SAFARI_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const DART_APP = 'Dart/3.5 (dart:io)';

let sequence = 0;
/** A phone number no other test file uses (prefix 073 + process id). */
const freshPhone = () => {
  sequence += 1;
  return `073${String(process.pid % 10000).padStart(4, '0')}${String(sequence).padStart(3, '0')}`;
};

/**
 * A browser on one device: cookies are only sent to their Path, like a real
 * browser. `cookieMode` sends the website's X-Auth-Mode: cookie header.
 */
class Browser {
  constructor(userAgent = CHROME_WINDOWS) {
    this.userAgent = userAgent;
    this.cookies = new Map();
  }

  cookie(name) {
    return [...this.cookies.values()].find((cookie) => cookie.name === name) || null;
  }

  /** Puts a cookie in the jar by hand (a copied or forged cookie). */
  setCookie(name, value, path) {
    this.cookies.set(`${name}|${path}`, { name, value, path, attributes: {} });
  }

  async call(method, path, { token, body, cookieMode = true, headers = {} } = {}) {
    const url = `${h.baseUrl()}${path}`;
    const urlPath = new URL(url).pathname;
    const cookieHeader = [...this.cookies.values()]
      .filter((cookie) => urlPath.startsWith(cookie.path))
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join('; ');
    const response = await fetch(url, {
      method,
      headers: {
        'User-Agent': this.userAgent,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(cookieMode ? { 'X-Auth-Mode': 'cookie' } : {}),
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookies = response.headers.getSetCookie();
    for (const raw of setCookies) this.#store(raw);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, setCookies };
  }

  #store(raw) {
    const [pair, ...attributeParts] = raw.split(';').map((part) => part.trim());
    const index = pair.indexOf('=');
    const name = pair.slice(0, index);
    const value = pair.slice(index + 1);
    const attributes = {};
    for (const part of attributeParts) {
      const [key, ...rest] = part.split('=');
      attributes[key.toLowerCase()] = rest.join('=') || true;
    }
    const path = attributes.path || '/';
    const key = `${name}|${path}`;
    const expired = attributes['max-age'] === '0' || (attributes.expires && new Date(attributes.expires).getTime() <= Date.now());
    if (expired || value === '') this.cookies.delete(key);
    else this.cookies.set(key, { name, value, path, attributes });
  }
}

/** Lets the next code for `key` be sent at once (skips the 60 s resend gap). */
async function allowNewCode(key) {
  const { OtpCode } = require('../../src/models');
  // Straight to the collection: Mongoose keeps created_at unchangeable.
  await OtpCode.collection.updateMany({ phone_number: key }, { $set: { created_at: new Date(Date.now() - 60 * 60 * 1000) } });
}

/** Signs a customer in on `browser` with a sign-in code; returns the verify-otp answer. */
async function customerSignIn(browser, phone, name = 'Trusted Customer', { cookieMode = true } = {}) {
  const { normalizePhone } = require('../../src/utils/validators');
  await allowNewCode(normalizePhone(phone));
  const sent = await browser.call('POST', '/auth/send-otp', { body: { identifier: phone, name }, cookieMode });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.ok(sent.body.dev_otp, 'a sign-in code was sent');
  const verified = await browser.call('POST', '/auth/verify-otp', {
    body: { identifier: phone, name, code: sent.body.dev_otp },
    cookieMode,
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return verified;
}

module.exports = { Browser, allowNewCode, customerSignIn, freshPhone, CHROME_WINDOWS, FIREFOX_LINUX, SAFARI_IPHONE, DART_APP };
