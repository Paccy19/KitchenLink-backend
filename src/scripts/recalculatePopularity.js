/* eslint-disable no-console */
/**
 * Recalculates every dish's popularity score and badges now (the server also
 * does it every POPULARITY_INTERVAL_MINUTES). Safe while the server runs: a
 * lock lets only one recalculation run at a time.
 *
 * Usage: npm run popularity:recalculate
 */
const mongoose = require('mongoose');
const config = require('../config');
const popularityService = require('../services/popularityService');

async function main() {
  await mongoose.connect(config.mongoUri);
  const result = await popularityService.recalculate({ source: 'manual (script)' });
  if (result.skipped) {
    console.log('Another recalculation is running. Try again in a few minutes.');
    process.exitCode = 2;
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error('Popularity recalculation failed:', error.message);
  await mongoose.disconnect();
  process.exit(1);
});
