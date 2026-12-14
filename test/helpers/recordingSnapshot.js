// Turns an existing API test file into a snapshot test: runs that file
// unchanged, as its own process, with recordCalls.js preloaded to record
// every call it makes (API calls, direct calls to one service, and the
// records `statePath` returns after each change), then compares the recording
// with a saved snapshot. Random values are masked (snapshotMask.js).
//
// Usage, in a *.snapshot.test.js file:
//   recordingSnapshot({ name, testFile, servicePath, statePath })
// Re-record with UPDATE_SNAPSHOTS=1.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

/**
 * @param {object} options
 * @param {string} options.name snapshot name (test/api/__snapshots__/<name>.snapshot.json)
 * @param {string} options.testFile the API test file to run and record
 * @param {string} [options.servicePath] a service module whose public methods the test calls directly
 * @param {string} [options.statePath] a module exporting `async () => records` saved after each change
 * @param {string} [options.notificationsPath] the notification service, to record every notification sent
 */
function recordingSnapshot({ name, testFile, servicePath, statePath, notificationsPath }) {
  const snapshotFile = path.join(__dirname, '..', 'api', '__snapshots__', `${name}.snapshot.json`);

  test(`${name}: every call matches the recorded snapshot`, () => {
    const outFile = path.join(os.tmpdir(), `kitchenlink-${name}-${process.pid}.json`);
    const run = spawnSync(process.execPath, ['--require', path.join(__dirname, 'recordCalls.js'), testFile], {
      env: { ...process.env, RECORD_CALLS_OUT: outFile, RECORD_SERVICE: servicePath || '', RECORD_STATE: statePath || '', RECORD_NOTIFICATIONS: notificationsPath || '' },
      encoding: 'utf8',
      timeout: 10 * 60 * 1000,
    });
    assert.equal(run.status, 0, `${path.basename(testFile)} failed while recording:\n${(run.stdout || '').slice(-3000)}\n${(run.stderr || '').slice(-2000)}`);
    const recorded = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    fs.rmSync(outFile, { force: true });

    const text = (value) => JSON.stringify(value, null, 2);
    if (process.env.UPDATE_SNAPSHOTS === '1') {
      fs.mkdirSync(path.dirname(snapshotFile), { recursive: true });
      fs.writeFileSync(snapshotFile, `${text(recorded)}\n`);
      return;
    }
    assert.ok(fs.existsSync(snapshotFile), 'No snapshot recorded yet: run with UPDATE_SNAPSHOTS=1 first.');
    const expected = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
    assert.deepEqual(recorded.calls.map((c) => c.call), expected.calls.map((c) => c.call), 'the list of calls changed');
    recorded.calls.forEach((actual, i) => assert.equal(text(actual), text(expected.calls[i]), `output changed at call ${i + 1} (${actual.call})`));
    assert.equal(text(recorded.notifications), text(expected.notifications), 'the notifications sent changed');
  });
}

module.exports = { recordingSnapshot };
