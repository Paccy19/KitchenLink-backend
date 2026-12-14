// utils/background: work nobody waits for never fails the caller, and its
// failures are logged with a label instead of being lost.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runInBackground, logFailure, drain } = require('../../src/utils/background');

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

const later = (ms, fn = () => {}) => new Promise((resolve) => setTimeout(() => resolve(fn()), ms));

test('drain: waits for background work that is still running', async () => {
  let done = false;
  runInBackground('slow work', later(50, () => { done = true; }));
  await drain();
  assert.equal(done, true);
});

test('drain: also waits for work started while it is waiting', async () => {
  const finished = [];
  runInBackground('first', later(20, () => {
    finished.push('first');
    runInBackground('second', later(40, () => finished.push('second')));
  }));
  await drain();
  assert.deepEqual(finished, ['first', 'second']);
});

test('drain: a failed piece of work is logged and never makes drain fail', async () => {
  const logged = await capturingErrors(async () => {
    runInBackground('failing work', later(10).then(() => { throw new Error('gone'); }));
    await drain();
  });
  assert.equal(logged.length, 1);
  assert.match(logged[0], /failing work failed: gone/);
});

test('drain: outside tests nothing is tracked, so it returns at once', async () => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  let done = false;
  try {
    runInBackground('untracked', later(200, () => { done = true; }));
  } finally {
    process.env.NODE_ENV = before;
  }
  await drain();
  assert.equal(done, false, 'drain did not wait for untracked work');
  await later(250);
  assert.equal(done, true);
});
