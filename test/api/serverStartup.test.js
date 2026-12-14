// A boot that fails outside start()'s own try ends with exit code 1 and a
// "[startup] failed" log, so a process manager sees a failed start, not a
// normal stop (BUGS_FOUND #25: it used to exit 0).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '../..');

test('a failed boot exits with code 1 and logs "[startup] failed"', () => {
  const result = spawnSync(process.execPath, ['--require', path.join(root, 'test/helpers/failStartupCheck.js'), path.join(root, 'src/server.js')], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      // Nothing listens on port 1: even if the simulated failure stopped
      // working, this boot could never reach a real database.
      MONGODB_URI: 'mongodb://127.0.0.1:1/kitchenlink_startup_test',
      PG_URI: 'postgres://127.0.0.1:1/kitchenlink_startup_test',
      SMS_ENABLED: 'false',
      EMAIL_PROVIDER: '',
    },
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 1, `exit code ${result.status}; stderr:\n${result.stderr.slice(-2000)}`);
  assert.match(result.stderr, /\[startup\] failed: Error: broken startup setting \(simulated by the test\)/);
});
