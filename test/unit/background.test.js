// utils/background: work nobody waits for never fails the caller, and its
// failures are logged with a label instead of being lost.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runInBackground, logFailure } = require('../../src/utils/background');

function capturingErrors(fn) {
  const original = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(' '));
  return Promise.resolve(fn()).finally(() => { console.error = original; }).then(() => logged);
}

test('runInBackground: a failure is logged with its label and never thrown', async () => {
  const logged = await capturingErrors(async () => {
    runInBackground('orders: notify admin', Promise.reject(new Error('mail server down')));
    await new Promise((resolve) => setImmediate(resolve));
  });
  assert.equal(logged.length, 1);
  assert.match(logged[0], /\[background\] orders: notify admin failed: mail server down/);
});

test('runInBackground: success logs nothing', async () => {
  const logged = await capturingErrors(async () => {
    runInBackground('quiet', Promise.resolve('ok'));
    await new Promise((resolve) => setImmediate(resolve));
  });
  assert.deepEqual(logged, []);
});

test('logFailure: logs and resolves to the fallback (null by default)', async () => {
  let value;
  const logged = await capturingErrors(async () => {
    value = await Promise.reject(new Error('boom')).catch(logFailure('taxi: notify', 0));
    assert.equal(await Promise.reject(new Error('x')).catch(logFailure('other')), null);
  });
  assert.equal(value, 0);
  assert.equal(logged.length, 2);
  assert.match(logged[0], /taxi: notify failed: boom/);
});
