/**
 * What an order brings the customer, so messages name it rightly: dishes
 * ('food'), store products ('products') or both ('mixed').
 */
const contentsOf = (order) => {
  const items = (order?.items || []).filter((i) => i.service_status !== 'cancelled');
  const products = items.some((i) => i.item_type === 'product');
  const food = items.some((i) => i.item_type !== 'product');
  if (products && food) return 'mixed';
  return products ? 'products' : 'food';
};

const WORDS = {
  food: { goods: 'your food', enjoy: 'Enjoy your meal!', preparing: 'preparing' },
  products: { goods: 'your products', enjoy: 'Enjoy your purchase!', preparing: 'packing' },
  mixed: { goods: 'your order', enjoy: 'Enjoy!', preparing: 'preparing' },
};
const wordsFor = (orderOrContents) => WORDS[typeof orderOrContents === 'string' ? orderOrContents : contentsOf(orderOrContents)] || WORDS.food;

/** The words for an order known only by id (notifications that carry just the id). */
async function wordsForOrderId(orderId) {
  if (!orderId) return WORDS.food;
  // eslint-disable-next-line global-require
  const { Order } = require('../models');
  const order = await Order.findById(orderId).select('items.item_type items.service_status').lean().catch(() => null);
  return wordsFor(order);
}

module.exports = { contentsOf, wordsFor, wordsForOrderId };
