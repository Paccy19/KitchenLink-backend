// Preloaded with `node --require` by test/api/serverStartup.test.js, before
// src/server.js loads: the settings check throws, as a broken setting would
// if the check itself failed. No real .env value can do this today (the check
// collects problems into a list), so the test simulates it here.
const startupCheck = require('../../src/config/startupCheck');

startupCheck.startupReport = () => {
  throw new Error('broken startup setting (simulated by the test)');
};
