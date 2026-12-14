// Guard: tests never see the developer's .env (BUGS_FOUND #27). npm test
// preloads test/helpers/testEnv.js into every test file's process; without
// that --require this file fails. Failures name variables, never values.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const envFile = path.join(__dirname, '../../.env');

test('the test process runs with NODE_ENV=test (testEnv.js was preloaded)', () => {
  assert.ok(process.env.NODE_ENV === 'test', 'NODE_ENV is not "test": run tests with npm test or --require ./test/helpers/testEnv.js');
});

test('loading the config does not bring in anything from .env', { skip: !fs.existsSync(envFile) && 'no .env here (as in CI): nothing could leak' }, () => {
  require('../../src/config');
  // Only the names are read; NODE_ENV is set by the preload itself.
  const names = Object.keys(require('dotenv').parse(fs.readFileSync(envFile))).filter((name) => name !== 'NODE_ENV');
  assert.ok(names.includes('JWT_SECRET'), 'expected .env to set JWT_SECRET (only set there, not in code defaults)');
  const leaked = names.filter((name) => process.env[name] !== undefined);
  assert.deepEqual(leaked, [], `.env values reached the test process: ${leaked.join(', ')}`);
});
