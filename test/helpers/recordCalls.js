// Preloaded (node --require) into an API test file run by
// recordingSnapshot.js: records every call the test makes through the test
// server's `api` helper and, when RECORD_SERVICE names one, every call it
// makes straight to that service, plus the records RECORD_STATE returns after
// each change. Written to RECORD_CALLS_OUT (JSON) when the process ends.
// The test file itself runs unchanged, as its own entry point.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { AsyncLocalStorage } = require('node:async_hooks');
const { mask, masked } = require('./snapshotMask');

const out = process.env.RECORD_CALLS_OUT;
const servicePath = process.env.RECORD_SERVICE ? require.resolve(process.env.RECORD_SERVICE) : null;
const stateModule = process.env.RECORD_STATE || null;
const notificationsPath = process.env.RECORD_NOTIFICATIONS ? require.resolve(process.env.RECORD_NOTIFICATIONS) : null;
const testServerPath = path.join(__dirname, 'testServer.js');

const calls = [];
// Notifications are sent in the background, so they are recorded when sent
// and compared as one sorted list at the end (not per call).
const notifications = [];
const inside = new AsyncLocalStorage();
const wrapped = new Set();

/** The records after a change, once background writes have settled (the same answer four reads running). */
const state = async () => {
  if (!stateModule) return undefined;
  let last = null;
  // Under full-suite load background writes can lag: three identical reads, 150 ms apart.
  for (let same = 0, tries = 0; same < 3 && tries < 40; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const now = masked(await require(stateModule)());
    same = last !== null && JSON.stringify(now) === JSON.stringify(last) ? same + 1 : 0;
    last = now;
  }
  return last;
};
const record = async (entry, changed) => {
  calls.push({ ...entry, records: changed ? await state() : undefined });
};

function wrapApi(h) {
  const realApi = h.api;
  h.api = async (method, p, options = {}) => {
    const res = await realApi(method, p, options);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await record({ call: `${method} ${mask(p)}`, request: masked(options.body), status: res.status, response: masked(res.body) }, method !== 'GET');
    return res;
  };
}

/** Records calls into the service from outside it (not the service calling itself). */
function wrapService(service) {
  const proto = Object.getPrototypeOf(service);
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === 'constructor' || typeof proto[key] !== 'function') continue;
    const original = service[key].bind(service);
    const call = `service.${key}`;
    const failed = (failure) => ({ call, status: 'error', response: { code: failure.code, status: failure.status, message: failure.message } });
    // Synchronous methods stay synchronous (callers may use the result at once).
    service[key] = (...args) => {
      if (inside.getStore()) return original(...args);
      let result;
      try {
        result = inside.run(true, () => original(...args));
      } catch (failure) {
        calls.push(failed(failure));
        throw failure;
      }
      if (!result || typeof result.then !== 'function') {
        calls.push({ call, status: 'ok', response: masked(result) });
        return result;
      }
      return result.then(
        async (value) => {
          await record({ call, status: 'ok', response: masked(value) }, true);
          return value;
        },
        async (failure) => {
          await record(failed(failure), true);
          throw failure;
        }
      );
    };
  }
}

/** Records every notification sent: the method and its arguments (masked). */
function wrapNotifications(service) {
  const proto = Object.getPrototypeOf(service);
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (!key.startsWith('notify') || typeof proto[key] !== 'function') continue;
    const original = service[key].bind(service);
    service[key] = (...args) => {
      notifications.push(JSON.stringify(masked({ notify: key, args })));
      return original(...args);
    };
  }
}

const load = Module._load;
Module._load = function recordingLoad(request, parent, isMain) {
  const exported = load.apply(this, arguments);
  let file;
  try {
    file = Module._resolveFilename(request, parent, isMain);
  } catch {
    return exported;
  }
  if (!wrapped.has(file)) {
    if (file === testServerPath) {
      wrapped.add(file);
      wrapApi(exported);
    } else if (servicePath && file === servicePath) {
      wrapped.add(file);
      wrapService(exported);
    } else if (notificationsPath && file === notificationsPath) {
      wrapped.add(file);
      wrapNotifications(exported);
    }
  }
  return exported;
};

process.on('exit', () => {
  if (out) fs.writeFileSync(out, JSON.stringify({ calls, notifications: notifications.sort().map((n) => JSON.parse(n)) }));
});
