const { AsyncLocalStorage } = require('async_hooks');

/**
 * The request being answered, available to services without passing `req`
 * through every sign-in flow: sessionService reads the device (User-Agent,
 * IP), whether the website asked for cookie sessions, and the session a
 * workspace switch starts from; and queues the refresh cookie it issues.
 *
 * Queued cookies are written just before the JSON answer. A failed request
 * (status 400 or more) only ever clears cookies, never sets one, so a
 * sign-in that went wrong halfway can't leave a working cookie behind.
 */
const storage = new AsyncLocalStorage();

function requestContext(req, res, next) {
  const context = { req, cookies: [] };
  const json = res.json.bind(res);
  res.json = (body) => {
    const failed = res.statusCode >= 400;
    for (const cookie of context.cookies.splice(0)) {
      if (cookie.clear) res.clearCookie(cookie.name, cookie.options);
      else if (!failed) res.cookie(cookie.name, cookie.value, cookie.options);
    }
    return json(body);
  };
  storage.run(context, next);
}

const currentRequest = () => storage.getStore()?.req || null;

/** Sets (or, with `clear: true`, removes) a cookie on the current answer. */
function queueCookie(cookie) {
  const context = storage.getStore();
  if (!context) return false;
  // One value per cookie: the latest wins.
  context.cookies = context.cookies.filter((queued) => queued.name !== cookie.name);
  context.cookies.push(cookie);
  return true;
}

/** The request's cookies by name (no cookie-parser needed for a few values). */
function readCookies(req) {
  const header = req?.headers?.cookie;
  const cookies = {};
  if (typeof header !== 'string' || !header) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

module.exports = { requestContext, currentRequest, queueCookie, readCookies };
