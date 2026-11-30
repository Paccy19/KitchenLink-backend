/**
 * Gives every kitchen's starting role of one kind a permission the default
 * role gained later (new kitchens get it already). Roles a kitchen made itself
 * are never touched. Shows what it would do unless --apply is given.
 *
 *   npm run roles:add-permission -- kitchen_manager service.view_assigned            # preview
 *   npm run roles:add-permission -- kitchen_manager service.view_assigned --apply
 */
const mongoose = require('mongoose');
const config = require('../config');
const access = require('../config/kitchenAccess');

const args = process.argv.slice(2).filter((a) => a !== '--apply');
const apply = process.argv.includes('--apply');
const [templateKey, permission] = args;

(async () => {
  if (!access.DEFAULT_ROLES.some((r) => r.key === templateKey)) throw new Error(`Unknown starting role "${templateKey}".`);
  if (!access.PERMISSION_KEYS.includes(permission)) throw new Error(`Unknown permission "${permission}".`);
  await mongoose.connect(config.mongoUri, { autoIndex: false });
  const roles = mongoose.connection.db.collection('kitchenroles');
  const filter = { deleted_at: null, template_key: templateKey, permissions: { $ne: permission } };
  const missing = await roles.find(filter).project({ name: 1, vendor_id: 1 }).toArray();
  for (const role of missing) console.log(`${role.name} (kitchen …${String(role.vendor_id).slice(-6)}) + ${permission}`);
  if (!missing.length) console.log('Every such role has it already.');
  else if (apply) {
    const { modifiedCount } = await roles.updateMany(filter, { $addToSet: { permissions: permission } });
    console.log(`Done: ${modifiedCount} role${modifiedCount === 1 ? '' : 's'}.`);
  } else console.log('Preview only. Run again with --apply.');
  await mongoose.disconnect();
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
