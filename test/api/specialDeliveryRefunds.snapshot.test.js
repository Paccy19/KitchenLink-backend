// Snapshot of specialDeliveryRefunds.test.js (services/specialDeliveryService.js), recorded
// before its readability refactor (B7) so the refactor can prove nothing
// changed: that test file runs unchanged with every API call and direct
// service call recorded, plus the special delivery requests, quotations and
// their orders after each change (test/helpers/recordingSnapshot.js).
// After an intended change, re-record with:
//   UPDATE_SNAPSHOTS=1 node --test test/api/specialDeliveryRefunds.snapshot.test.js
const path = require('node:path');
const { recordingSnapshot } = require('../helpers/recordingSnapshot');

recordingSnapshot({
  name: 'specialDeliveryRefunds',
  testFile: path.join(__dirname, 'specialDeliveryRefunds.test.js'),
  servicePath: path.join(__dirname, '../../src/services/specialDeliveryService'),
  statePath: path.join(__dirname, '../helpers/specialDeliveryState'),
});
