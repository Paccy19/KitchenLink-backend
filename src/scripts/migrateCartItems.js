const { CartItem } = require('../models');

/**
 * Run at start-up (idempotent): the cart now holds store products as well as
 * dishes. The old unique { customer_id, menu_item_id } index would refuse a
 * second product line (both have no dish), so it is replaced by the partial
 * `one_line_per_dish` index plus `one_line_per_product_option`. Existing
 * lines are dishes.
 */
async function migrateCartItems() {
  const result = { droppedOldIndex: false, typed: 0 };
  const indexes = await CartItem.collection.indexes().catch(() => []);
  if (indexes.some((index) => index.name === 'customer_id_1_menu_item_id_1')) {
    await CartItem.collection.dropIndex('customer_id_1_menu_item_id_1');
    result.droppedOldIndex = true;
  }
  const typed = await CartItem.updateMany({ item_type: { $exists: false } }, { $set: { item_type: 'menu' } });
  result.typed = typed.modifiedCount || 0;
  await CartItem.createIndexes();
  return result;
}

module.exports = migrateCartItems;
