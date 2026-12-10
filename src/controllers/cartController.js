const asyncHandler = require('../utils/asyncHandler');
const cartService = require('../services/cartService');
const { parseOptionalCoords } = require('../utils/geo');

const getCart = asyncHandler(async (req, res) => {
  // ?service=grocery for the grocery basket; food otherwise (older apps).
  res.json(await cartService.getCart(req.customer._id, parseOptionalCoords(req.query), cartService.parseService(req.query.service)));
});

const add = asyncHandler(async (req, res) => {
  // A store product (with its option), or a dish as before.
  if (req.body?.product_id) return res.json(await cartService.addProduct(req.customer._id, req.body));
  return res.json(
    await cartService.add(
      req.customer._id,
      req.body?.menu_item_id,
      req.body?.quantity
    )
  );
});

const update = asyncHandler(async (req, res) => {
  res.json(
    await cartService.updateQuantity(
      req.customer._id,
      req.params.menu_item_id,
      req.body?.quantity,
      req.body?.substitution
    )
  );
});

const remove = asyncHandler(async (req, res) => {
  res.json(await cartService.removeItem(req.customer._id, req.params.menu_item_id));
});

const clear = asyncHandler(async (req, res) => {
  res.json(await cartService.clear(req.customer._id, cartService.parseService(req.query.service)));
});

const replace = asyncHandler(async (req, res) => {
  res.json(await cartService.replace(req.customer._id, req.body?.items));
});

module.exports = { getCart, add, update, remove, clear, replace };
