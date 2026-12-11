/**
 * GROCERIES units. A product is sold in steps: one quantity = unit_amount x
 * unit (0.5 kg, 1 litre, 1 tray…). Carts, orders and stock count steps (whole
 * numbers), so the rest of the order system is unchanged; these helpers turn
 * steps into words and per-unit prices.
 */
const UNITS = ['piece', 'kg', 'g', 'litre', 'ml', 'pack', 'tray', 'bunch', 'dozen'];
const WEIGHT_OR_VOLUME = ['kg', 'g', 'litre', 'ml'];
const PLURAL = { piece: 'pieces', pack: 'packs', tray: 'trays', bunch: 'bunches', dozen: 'dozen' };
const round = (n) => Math.round(n * 1000) / 1000;

/** "1.5 kg", "3 pieces", "1 tray". */
function quantityLabel(quantity, unit = 'piece', unitAmount = 1) {
  const amount = round((Number(quantity) || 0) * (Number(unitAmount) || 1));
  if (WEIGHT_OR_VOLUME.includes(unit)) return `${amount} ${unit}`;
  return `${amount} ${amount === 1 ? unit : PLURAL[unit] || unit}`;
}

/** The price of one whole unit (per kg, per litre, per piece). */
const unitPrice = (priceRwf, unitAmount = 1) => Math.round((Number(priceRwf) || 0) / (Number(unitAmount) || 1));

/** The grocery details of an order line (units, substitution, a replacement). */
const groceryItemFields = (item) => ({
  unit: item.unit || 'piece',
  unit_amount: item.unit_amount || 1,
  quantity_label: quantityLabel(item.quantity, item.unit || 'piece', item.unit_amount || 1),
  substitution: item.substitution || null,
  substituted_for: item.substituted_for || null,
  // 'ask': the shop offers this instead and waits for the customer's answer.
  proposed_substitute: item.proposed_substitute
    ? {
        name: item.proposed_substitute.name,
        image_url: item.proposed_substitute.image_url || '',
        price_rwf: item.proposed_substitute.price_rwf,
        subtotal_rwf: item.proposed_substitute.subtotal_rwf,
        quantity_label: quantityLabel(item.quantity, item.proposed_substitute.unit || 'piece', item.proposed_substitute.unit_amount || 1),
        proposed_at: item.proposed_substitute.proposed_at || null,
      }
    : null,
  // Sold by weight or volume and weighed by the shop.
  actual_amount: item.actual_amount ?? null,
  actual_label: item.actual_amount != null ? `${round(item.actual_amount)} ${item.unit}` : null,
  weighed: item.actual_amount != null,
  // Brought back after the order was finished (approved returns).
  returned_quantity: item.returned_quantity || 0,
});

module.exports = { UNITS, WEIGHT_OR_VOLUME, quantityLabel, unitPrice, groceryItemFields };
