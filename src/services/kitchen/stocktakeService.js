const mongoose = require('mongoose');
const ApiError = require('../../utils/ApiError');
const { Stocktake, Product, ProductCategory, StockMovement, Counter } = require('../../models');
const { quantityLabel } = require('../../utils/productUnits');
const activity = require('./activityService');

const oid = (id, field) => {
  if (!mongoose.isValidObjectId(id)) throw ApiError.badRequest(`${field} is invalid.`, { [field]: 'expected an id' });
  return new mongoose.Types.ObjectId(String(id));
};
const actorOf = (kitchen) => kitchen.actor || { type: 'system', id: null, name: '' };
const label = (line, n) => quantityLabel(n, line.unit || 'piece', line.unit_amount || 1);

/**
 * Stocktakes of a shop's products: start a count (a snapshot of what the
 * system says is in the shop), enter what was counted, submit, and someone
 * allowed to approve applies the differences. One count open at a time.
 */
class StocktakeService {
  #serialize(st, kitchen) {
    const showCost = kitchen.can('products.view_cost_price');
    const lines = st.lines.map((l) => {
      const difference = l.counted == null ? null : l.counted - l.expected;
      return {
        id: String(l._id),
        product_id: String(l.product_id),
        variant_id: l.variant_id ? String(l.variant_id) : null,
        name: l.name,
        unit: l.unit,
        expected: l.expected,
        expected_label: label(l, l.expected),
        counted: l.counted,
        counted_label: l.counted == null ? null : label(l, l.counted),
        difference,
        difference_label: difference == null ? null : `${difference > 0 ? '+' : difference < 0 ? '-' : ''}${label(l, Math.abs(difference))}`,
        counted_by: l.counted_by?.name || '',
        applied: l.applied,
        ...(showCost ? { difference_value_rwf: difference != null && l.cost_price_rwf != null ? difference * l.cost_price_rwf : null } : {}),
      };
    });
    const counted = lines.filter((l) => l.counted != null);
    return {
      id: String(st._id),
      number: st.number,
      status: st.status,
      note: st.note,
      category_id: st.category_id ? String(st.category_id) : null,
      lines,
      summary: {
        lines: lines.length,
        counted: counted.length,
        with_difference: counted.filter((l) => l.difference !== 0).length,
        ...(showCost ? { difference_value_rwf: counted.reduce((sum, l) => sum + (l.difference_value_rwf || 0), 0) } : {}),
      },
      created_by: st.created_by?.name || '',
      created_at: st.created_at,
      submitted_by: st.submitted_by?.name || '',
      submitted_at: st.submitted_at,
      approved_by: st.approved_by?.name || '',
      approved_at: st.approved_at,
      returned_note: st.returned_note || '',
      // What this person may do next (the server checks again).
      can_count: st.status === 'counting' && kitchen.can('stock.count'),
      can_submit: st.status === 'counting' && kitchen.can('stock.count') && counted.length > 0,
      can_approve: st.status === 'submitted' && kitchen.can('stock.approve_counts') && (kitchen.isAdmin || st.submitted_by?.id !== actorOf(kitchen).id),
      can_cancel: ['counting', 'submitted'].includes(st.status) && (kitchen.can('stock.approve_counts') || st.created_by?.id === actorOf(kitchen).id),
    };
  }

  async #load(kitchen, id) {
    const st = await Stocktake.findOne({ _id: oid(id, 'stocktake_id'), vendor_id: kitchen.vendorId }).lean();
    if (!st) throw ApiError.notFound('Stocktake not found.', 'STOCKTAKE_NOT_FOUND');
    return st;
  }

  async list(kitchen) {
    const rows = await Stocktake.find({ vendor_id: kitchen.vendorId }).sort({ created_at: -1 }).limit(50).lean();
    return {
      stocktakes: rows.map((st) => {
        const { lines, ...rest } = this.#serialize(st, kitchen);
        return rest;
      }),
    };
  }

  async get(kitchen, id) {
    return this.#serialize(await this.#load(kitchen, id), kitchen);
  }

  /** POST /vendor/store/stocktakes { category_id?, note? } — snapshots every counted product (or one category). */
  async start(kitchen, body = {}) {
    const filter = { vendor_id: kitchen.vendorId, deleted_at: null, status: { $ne: 'archived' }, track_stock: { $ne: false } };
    let categoryId = null;
    if (body.category_id) {
      categoryId = oid(body.category_id, 'category_id');
      if (!(await ProductCategory.exists({ _id: categoryId, vendor_id: kitchen.vendorId, deleted_at: null }))) throw ApiError.badRequest('That category does not exist.', { category_id: 'unknown' });
      filter.category_id = categoryId;
    }
    const products = await Product.find(filter).sort({ name: 1 }).lean();
    if (!products.length) throw ApiError.badRequest('There are no products that count stock to count.', { category_id: 'no products' });
    const reserved = await require('./storeService').reservedFor(kitchen.vendorId, products.map((p) => p._id));
    const lines = [];
    for (const p of products) {
      const base = { product_id: p._id, unit: p.unit || 'piece', unit_amount: p.unit_amount || 1 };
      if ((p.variants || []).length) {
        for (const v of p.variants) {
          lines.push({ ...base, variant_id: v._id, name: `${p.name} (${v.name})`, expected: (v.stock || 0) + (reserved.get(`${p._id}:${v._id}`) || 0), cost_price_rwf: v.cost_price_rwf ?? null });
        }
      } else {
        lines.push({ ...base, variant_id: null, name: p.name, expected: (p.stock || 0) + (reserved.get(`${p._id}:`) || 0), cost_price_rwf: p.cost_price_rwf ?? null });
      }
    }
    let st;
    try {
      st = await Stocktake.create({
        vendor_id: kitchen.vendorId,
        number: `ST-${String(await Counter.next(`stocktake:${kitchen.vendorId}`)).padStart(4, '0')}`,
        category_id: categoryId,
        note: String(body.note || '').trim().slice(0, 300),
        lines,
        created_by: actorOf(kitchen),
      });
    } catch (error) {
      if (error?.code === 11000) throw ApiError.conflict('A stocktake is already open. Finish or cancel it first.', 'STOCKTAKE_OPEN');
      throw error;
    }
    await activity.record(kitchen, { action: 'store.stocktake_started', target_type: 'stocktake', target_id: st._id, summary: `Started stocktake ${st.number} (${lines.length} lines)` });
    return this.#serialize(st.toObject(), kitchen);
  }

  /** PATCH /vendor/store/stocktakes/:id/counts { counts: [{ line_id, counted }] } — counted in sale steps; null clears. */
  async count(kitchen, id, body = {}) {
    const st = await this.#load(kitchen, id);
    if (st.status !== 'counting') throw ApiError.conflict('This stocktake is not being counted any more.', 'STOCKTAKE_NOT_COUNTING');
    if (!Array.isArray(body.counts) || !body.counts.length || body.counts.length > 2000) throw ApiError.badRequest('Send the counts.', { counts: 'expected a list' });
    const set = {};
    const byId = new Map(st.lines.map((l, i) => [String(l._id), i]));
    for (const [n, entry] of body.counts.entries()) {
      const i = byId.get(String(entry?.line_id));
      if (i === undefined) throw ApiError.badRequest('A line is not on this stocktake.', { [`counts[${n}].line_id`]: 'unknown line' });
      if (entry.counted === null || entry.counted === '') {
        Object.assign(set, { [`lines.${i}.counted`]: null, [`lines.${i}.counted_at`]: null });
        continue;
      }
      const counted = Number(entry.counted);
      if (!Number.isInteger(counted) || counted < 0 || counted > 10000000) throw ApiError.badRequest('Counts are whole numbers of steps (0 or more).', { [`counts[${n}].counted`]: 'expected a whole number' });
      Object.assign(set, { [`lines.${i}.counted`]: counted, [`lines.${i}.counted_by`]: actorOf(kitchen), [`lines.${i}.counted_at`]: new Date() });
    }
    const saved = await Stocktake.findOneAndUpdate({ _id: st._id, status: 'counting' }, { $set: set }, { returnDocument: 'after' }).lean();
    if (!saved) throw ApiError.conflict('This stocktake just changed. Refresh it.', 'STOCKTAKE_CHANGED');
    return this.#serialize(saved, kitchen);
  }

  async submit(kitchen, id) {
    const st = await this.#load(kitchen, id);
    if (!st.lines.some((l) => l.counted != null)) throw ApiError.badRequest('Count at least one line first.', { counts: 'none counted' });
    const saved = await Stocktake.findOneAndUpdate(
      { _id: st._id, status: 'counting' },
      { $set: { status: 'submitted', submitted_by: actorOf(kitchen), submitted_at: new Date(), returned_note: '' } },
      { returnDocument: 'after' }
    ).lean();
    if (!saved) throw ApiError.conflict('This stocktake is not being counted any more.', 'STOCKTAKE_NOT_COUNTING');
    await activity.record(kitchen, { action: 'store.stocktake_submitted', target_type: 'stocktake', target_id: st._id, summary: `Submitted stocktake ${st.number} for approval` });
    await require('./alertService').emit(kitchen.vendorId, 'store_stock', { title: `Stocktake ${st.number} to approve`, body: `${saved.lines.filter((l) => l.counted != null && l.counted !== l.expected).length} lines differ`, link: '/vendor-dashboard/store?tab=stocktakes', permission: 'stock.approve_counts' });
    return this.#serialize(saved, kitchen);
  }

  /** POST /:id/send-back { note } — back to counting (something looks wrong). */
  async sendBack(kitchen, id, body = {}) {
    const st = await this.#load(kitchen, id);
    const note = String(body.note || '').trim().slice(0, 300);
    if (!note) throw ApiError.badRequest('Say what to recount.', { note: 'required' });
    const saved = await Stocktake.findOneAndUpdate({ _id: st._id, status: 'submitted' }, { $set: { status: 'counting', returned_note: note } }, { returnDocument: 'after' }).lean();
    if (!saved) throw ApiError.conflict('Only a submitted stocktake can be sent back.', 'STOCKTAKE_NOT_SUBMITTED');
    return this.#serialize(saved, kitchen);
  }

  /**
   * POST /:id/approve — each counted line's difference (counted − expected)
   * is applied to the stock as it is now; uncounted lines change nothing.
   * The person who submitted it can't approve it (administrators can).
   */
  async approve(kitchen, id) {
    const st = await this.#load(kitchen, id);
    if (st.status !== 'submitted') throw ApiError.conflict('Only a submitted stocktake can be approved.', 'STOCKTAKE_NOT_SUBMITTED');
    if (!kitchen.isAdmin && st.submitted_by?.id && st.submitted_by.id === actorOf(kitchen).id) {
      throw ApiError.forbidden('Someone else approves the count you submitted.', 'STOCKTAKE_SELF_APPROVAL');
    }
    const claimed = await Stocktake.findOneAndUpdate({ _id: st._id, status: 'submitted' }, { $set: { status: 'approved', is_open: false, approved_by: actorOf(kitchen), approved_at: new Date() } }, { returnDocument: 'after' }).lean();
    if (!claimed) throw ApiError.conflict('This stocktake was just approved or changed.', 'STOCKTAKE_CHANGED');
    const applied = {};
    for (const [i, line] of claimed.lines.entries()) {
      if (line.counted == null) continue;
      let delta = line.counted - line.expected;
      if (delta === 0) {
        applied[`lines.${i}.applied`] = 0;
        continue;
      }
      const path = line.variant_id ? 'variants.$.stock' : 'stock';
      const match = { _id: line.product_id, vendor_id: kitchen.vendorId, ...(line.variant_id ? { 'variants._id': line.variant_id } : {}) };
      let updated = await Product.findOneAndUpdate(
        delta < 0 ? (line.variant_id ? { ...match, variants: { $elemMatch: { _id: line.variant_id, stock: { $gte: -delta } } } } : { ...match, stock: { $gte: -delta } }) : match,
        { $inc: { [path]: delta } },
        { returnDocument: 'after' }
      ).lean();
      if (!updated && delta < 0) {
        // Less left than the count takes away (sold meanwhile): take what is there.
        const p = await Product.findOne(match).lean();
        const now = line.variant_id ? (p?.variants || []).find((v) => String(v._id) === String(line.variant_id))?.stock || 0 : p?.stock || 0;
        delta = -now;
        updated = now ? await Product.findOneAndUpdate(match, { $inc: { [path]: delta } }, { returnDocument: 'after' }).lean() : p;
      }
      applied[`lines.${i}.applied`] = updated ? delta : 0;
      if (!updated || !delta) continue;
      const after = line.variant_id ? (updated.variants || []).find((v) => String(v._id) === String(line.variant_id))?.stock ?? null : updated.stock;
      await StockMovement.create({
        vendor_id: kitchen.vendorId,
        product_id: line.product_id,
        variant_id: line.variant_id,
        delta,
        quantity_after: after,
        reason: 'stocktake',
        stocktake_id: st._id,
        note: `Stocktake ${st.number}`,
        actor: actorOf(kitchen),
      });
    }
    const saved = await Stocktake.findOneAndUpdate({ _id: st._id }, { $set: applied }, { returnDocument: 'after' }).lean();
    await activity.record(kitchen, { action: 'store.stocktake_approved', target_type: 'stocktake', target_id: st._id, summary: `Approved stocktake ${st.number}` });
    return this.#serialize(saved, kitchen);
  }

  async cancel(kitchen, id) {
    const st = await this.#load(kitchen, id);
    if (!kitchen.can('stock.approve_counts') && st.created_by?.id !== actorOf(kitchen).id) kitchen.assert('stock.approve_counts');
    const saved = await Stocktake.findOneAndUpdate({ _id: st._id, status: { $in: ['counting', 'submitted'] } }, { $set: { status: 'cancelled', is_open: false, cancelled_at: new Date() } }, { returnDocument: 'after' }).lean();
    if (!saved) throw ApiError.conflict('This stocktake is already finished.', 'STOCKTAKE_CLOSED');
    return this.#serialize(saved, kitchen);
  }
}

module.exports = new StocktakeService();
