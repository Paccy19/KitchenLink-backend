const mongoose = require('mongoose');
const ApiError = require('../utils/ApiError');
const { escapeRegex } = require('../utils/regex');
const { resolveImageUrl } = require('../utils/uploads');
const { MarketCategory, MarketAttribute, MarketCategoryRequest, Product, Vendor } = require('../models');
const { TYPES } = require('../models/MarketAttribute');

/**
 * MARKETPLACE catalogue: global categories (any depth), reusable attributes
 * and category templates (which attributes a product in a category gets,
 * inherited down the tree), and shops' requests for new categories.
 * Administrators manage it; shops read it to fill in products; customers
 * browse and filter with it. Shops' own shelves (ProductCategory) are a
 * separate, private thing and stay as they are.
 */

const { ObjectId } = mongoose.Types;
const ROLES = ['spec', 'variation', 'customization'];
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const clean = (v, max) => str(v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const oid = (raw, field) => {
  if (!ObjectId.isValid(str(raw))) throw ApiError.badRequest(`Invalid ${field}.`, { [field]: 'expected an id' });
  return new ObjectId(str(raw));
};
const slugify = (name) => str(name).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70) || 'category';
const bool = (v, field) => {
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  throw ApiError.badRequest('Choose yes or no.', { [field]: 'expected true or false' });
};

async function uniqueSlug(Model, base, exceptId = null) {
  let slug = base;
  for (let i = 2; await Model.exists({ slug, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }); i += 1) slug = `${base}-${i}`;
  return slug;
}

/* ------------------------------ value checks ------------------------------ */

const optionValues = (attr, allowed) => {
  const all = (attr.options || []).map((o) => o.value);
  return allowed?.length ? all.filter((v) => allowed.includes(v)) : all;
};

/**
 * A value for an attribute as the server stores it, or throws a 400 with the
 * field named. `allowed`: the template's subset of options.
 */
function checkValue(attr, raw, { field = attr.slug, allowed = null } = {}) {
  const bad = (msg, detail) => { throw ApiError.badRequest(msg, { [field]: detail }); };
  const num = (x) => (x === '' || x == null ? NaN : Number(x));
  switch (attr.type) {
    case 'text':
    case 'long_text': {
      const max = attr.max_length || (attr.type === 'text' ? 200 : 2000);
      const value = attr.type === 'text' ? clean(raw, max + 1) : str(raw).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
      if (!value) bad(`Fill in ${attr.name}.`, 'required');
      if (value.length > max) bad(`${attr.name} is at most ${max} characters.`, `at most ${max} characters`);
      return value;
    }
    case 'number':
    case 'decimal': {
      const n = num(raw);
      if (!Number.isFinite(n) || (attr.type === 'number' && !Number.isInteger(n))) bad(`${attr.name} must be a ${attr.type === 'number' ? 'whole ' : ''}number.`, 'a number');
      if (attr.min != null && n < attr.min) bad(`${attr.name} is at least ${attr.min}.`, `at least ${attr.min}`);
      if (attr.max != null && n > attr.max) bad(`${attr.name} is at most ${attr.max}.`, `at most ${attr.max}`);
      return n;
    }
    case 'select':
    case 'color': {
      const value = clean(raw, 60);
      const options = optionValues(attr, allowed);
      const hit = options.find((o) => o.toLowerCase() === value.toLowerCase());
      if (!hit) bad(`Choose ${attr.name} from the list.`, `one of ${options.join(', ')}`);
      return hit;
    }
    case 'multi_select': {
      const list = Array.isArray(raw) ? raw : str(raw).split(',');
      const options = optionValues(attr, allowed);
      const values = [...new Set(list.map((x) => options.find((o) => o.toLowerCase() === clean(x, 60).toLowerCase())).filter(Boolean))];
      if (!values.length || values.length !== new Set(list.map((x) => clean(x, 60).toLowerCase()).filter(Boolean)).size) bad(`Choose ${attr.name} from the list.`, `some of ${options.join(', ')}`);
      return values;
    }
    case 'boolean':
      return bool(raw, field);
    case 'date': {
      const d = new Date(str(raw));
      if (!/^\d{4}-\d{2}-\d{2}/.test(str(raw)) || Number.isNaN(d.getTime())) bad(`${attr.name} must be a date.`, 'YYYY-MM-DD');
      return str(raw).slice(0, 10);
    }
    case 'measurement': {
      const n = num(raw?.value);
      const unit = str(raw?.unit);
      if (!Number.isFinite(n) || n < 0) bad(`${attr.name} must be a number.`, 'value: a number');
      if (!(attr.units || []).includes(unit)) bad(`Choose the unit for ${attr.name}.`, `unit: one of ${(attr.units || []).join(', ')}`);
      return { value: n, unit };
    }
    case 'dimensions': {
      const [w, h, d] = ['width', 'height', 'depth'].map((k) => num(raw?.[k]));
      const unit = str(raw?.unit);
      if (![w, h, d].every((x) => Number.isFinite(x) && x > 0)) bad(`Give the width, height and depth for ${attr.name}.`, 'width, height, depth: numbers');
      if (!(attr.units || []).includes(unit)) bad(`Choose the unit for ${attr.name}.`, `unit: one of ${(attr.units || []).join(', ')}`);
      return { width: w, height: h, depth: d, unit };
    }
    case 'range': {
      const from = num(raw?.from);
      const to = num(raw?.to);
      if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) bad(`${attr.name} needs a from and a to.`, 'from ≤ to');
      return { from, to };
    }
    default:
      return bad(`${attr.name} cannot be saved.`, 'unknown type');
  }
}

/** How a stored value reads on a product page ("8 GB", "120 × 80 × 60 cm", "Yes"). */
function displayValue(attr, value) {
  if (value == null) return '';
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (attr.type === 'measurement') return `${value.value} ${value.unit}`;
  if (attr.type === 'dimensions') return `${value.width} × ${value.height} × ${value.depth} ${value.unit}`;
  if (attr.type === 'range') return `${value.from}–${value.to}`;
  return String(value);
}

/* ------------------------------- serializers ------------------------------- */

const serializeAttribute = (a) => ({
  id: String(a._id),
  slug: a.slug,
  name: a.name,
  description: a.description || '',
  type: a.type,
  options: (a.options || []).map((o) => ({ value: o.value, hex: o.hex || '' })),
  units: a.units || [],
  min: a.min ?? null,
  max: a.max ?? null,
  max_length: a.max_length ?? null,
  filterable: Boolean(a.filterable),
  searchable: Boolean(a.searchable),
  visible: a.visible !== false,
  comparable: Boolean(a.comparable),
  variation_eligible: Boolean(a.variation_eligible),
  customization: Boolean(a.customization),
  status: a.status,
});

const serializeCategory = (c, counts = null) => ({
  id: String(c._id),
  name: c.name,
  slug: c.slug,
  description: c.description || '',
  image_url: c.image_url || '',
  icon: c.icon || '',
  parent_id: c.parent_id ? String(c.parent_id) : null,
  depth: c.depth || 0,
  sort_order: c.sort_order || 0,
  status: c.status,
  seo: { title: c.seo?.title || '', description: c.seo?.description || '' },
  template_version: c.template_version || 1,
  ...(counts ? { product_count: counts.get(String(c._id)) || 0 } : {}),
});

class MarketCatalogService {
  constructor() {
    this.checkValue = checkValue;
    this.displayValue = displayValue;
  }

  /* --------------------------------- seed --------------------------------- */

  /** Loads the starting taxonomy into an empty database (start-up). Never overwrites. */
  async ensureSeed() {
    const { ATTRIBUTES, TAXONOMY } = require('../config/marketTaxonomy');
    let attributes = 0;
    let categories = 0;
    if (!(await MarketAttribute.estimatedDocumentCount())) {
      const docs = ATTRIBUTES.map((a) => ({ options: [], units: [], ...a, options: (a.options || []).map((o) => ({ value: o.value, hex: o.hex || '' })) }));
      await MarketAttribute.insertMany(docs, { ordered: false }).catch((error) => { if (error?.code !== 11000) throw error; });
      attributes = docs.length;
    }
    if (await MarketCategory.estimatedDocumentCount()) return { attributes, categories };
    const bySlug = new Map((await MarketAttribute.find().lean()).map((a) => [a.slug, a]));
    const template = (entries = []) => entries
      .filter(([slug]) => bySlug.has(slug))
      .map(([slug, role, required], i) => ({ attribute_id: bySlug.get(slug)._id, role, required, sort_order: i }));
    for (const [i, [name, children, tpl]] of TAXONOMY.entries()) {
      const root = await MarketCategory.create({ name, slug: await uniqueSlug(MarketCategory, slugify(name)), sort_order: i, attributes: template(tpl) });
      categories += 1;
      for (const [j, child] of children.entries()) {
        const [childName, childTpl] = Array.isArray(child) ? child : [child, []];
        await MarketCategory.create({ name: childName, slug: await uniqueSlug(MarketCategory, slugify(childName)), parent_id: root._id, path: [root._id], depth: 1, sort_order: j, attributes: template(childTpl) });
        categories += 1;
      }
    }
    return { attributes, categories };
  }

  /* ------------------------------ tree helpers ------------------------------ */

  async #all({ activeOnly = false } = {}) {
    const list = await MarketCategory.find({ deleted_at: null }).sort({ sort_order: 1, name: 1 }).lean();
    if (!activeOnly) return list;
    // An inactive category hides everything under it.
    const inactive = new Set(list.filter((c) => c.status !== 'active').map((c) => String(c._id)));
    return list.filter((c) => !inactive.has(String(c._id)) && !(c.path || []).some((p) => inactive.has(String(p))));
  }

  /** Published products per category, counting everything under it. */
  async #counts(list) {
    const direct = await Product.aggregate([
      { $match: { market_category_id: { $ne: null }, status: 'published', deleted_at: null } },
      { $group: { _id: '$market_category_id', n: { $sum: 1 } } },
    ]);
    const byId = new Map(list.map((c) => [String(c._id), c]));
    const counts = new Map();
    for (const row of direct) {
      const c = byId.get(String(row._id));
      if (!c) continue;
      for (const id of [...(c.path || []), c._id].map(String)) counts.set(id, (counts.get(id) || 0) + row.n);
    }
    return counts;
  }

  #nest(list, counts) {
    const nodes = new Map(list.map((c) => [String(c._id), { ...serializeCategory(c, counts), children: [] }]));
    const roots = [];
    for (const c of list) {
      const node = nodes.get(String(c._id));
      const parent = c.parent_id ? nodes.get(String(c.parent_id)) : null;
      if (parent) parent.children.push(node);
      else if (!c.parent_id) roots.push(node);
    }
    return roots;
  }

  async #category(idOrSlug, { activeOnly = false } = {}) {
    const key = str(idOrSlug);
    const filter = ObjectId.isValid(key) && key.length === 24 ? { _id: new ObjectId(key) } : { slug: key.toLowerCase() };
    const c = await MarketCategory.findOne({ ...filter, deleted_at: null }).lean();
    if (!c) throw ApiError.notFound('Category not found.', 'CATEGORY_NOT_FOUND');
    if (activeOnly) {
      const chain = await MarketCategory.find({ _id: { $in: c.path || [] } }).select('status').lean();
      if (c.status !== 'active' || chain.some((p) => p.status !== 'active')) throw ApiError.notFound('Category not found.', 'CATEGORY_NOT_FOUND');
    }
    return c;
  }

  /**
   * The template a product in this category gets: its ancestors' entries,
   * root first, each overridden by a deeper one for the same attribute;
   * switched-off entries left out (unless `withDisabled`).
   */
  async effectiveTemplate(category, { withDisabled = false } = {}) {
    const chain = [...(await MarketCategory.find({ _id: { $in: category.path || [] } }).lean()).sort((a, b) => (a.depth || 0) - (b.depth || 0)), category];
    const merged = new Map();
    chain.forEach((c, level) => {
      for (const e of c.attributes || []) {
        const key = String(e.attribute_id);
        const prev = merged.get(key);
        merged.set(key, {
          ...(prev || {}),
          ...Object.fromEntries(Object.entries(e).filter(([, value]) => value !== null && value !== undefined)),
          inherited_from: prev?.inherited_from ?? (level < chain.length - 1 ? String(c._id) : null),
          level,
        });
      }
    });
    const attrs = new Map((await MarketAttribute.find({ _id: { $in: [...merged.keys()] } }).lean()).map((a) => [String(a._id), a]));
    return [...merged.values()]
      .filter((e) => attrs.get(String(e.attribute_id))?.status === 'active' && (withDisabled || !e.disabled))
      .sort((a, b) => a.level - b.level || (a.sort_order || 0) - (b.sort_order || 0))
      .map((e) => {
        const a = attrs.get(String(e.attribute_id));
        return {
          attribute: serializeAttribute(a),
          role: e.role || 'spec',
          required: Boolean(e.required),
          sort_order: e.sort_order || 0,
          default_value: e.default_value ?? null,
          options: e.options?.length ? e.options : null,
          filterable: e.filterable ?? Boolean(a.filterable),
          visible: e.visible ?? a.visible !== false,
          disabled: Boolean(e.disabled),
          inherited: e.inherited_from !== null && e.level < chain.length - 1,
        };
      });
  }

  /* -------------------------------- public -------------------------------- */

  /** GET /marketplace/categories — the active tree with product counts. */
  async publicTree() {
    const list = await this.#all({ activeOnly: true });
    return { categories: this.#nest(list, await this.#counts(list)) };
  }

  /** GET /marketplace/categories/:id_or_slug — one category, where it sits, and its filters. */
  async publicCategory(idOrSlug) {
    const c = await this.#category(idOrSlug, { activeOnly: true });
    const all = await this.#all({ activeOnly: true });
    const counts = await this.#counts(all);
    const byId = new Map(all.map((x) => [String(x._id), x]));
    const template = await this.effectiveTemplate(c);
    return {
      category: serializeCategory(c, counts),
      breadcrumb: (c.path || []).map((id) => byId.get(String(id))).filter(Boolean).map((x) => ({ id: String(x._id), name: x.name, slug: x.slug })),
      children: all.filter((x) => String(x.parent_id) === String(c._id)).map((x) => serializeCategory(x, counts)),
      specifications: template.filter((e) => e.visible && e.role !== 'customization').map((e) => ({ attribute: e.attribute, role: e.role })),
      filters: template
        .filter((e) => e.filterable && e.role !== 'customization')
        .map((e) => ({ slug: e.attribute.slug, name: e.attribute.name, type: e.attribute.type, options: (e.options || e.attribute.options.map((o) => o.value)).map((value) => ({ value, hex: e.attribute.options.find((o) => o.value === value)?.hex || '' })), units: e.attribute.units })),
    };
  }

  /* -------------------------------- admins -------------------------------- */

  async adminTree() {
    const list = await this.#all();
    return { categories: this.#nest(list, await this.#counts(list)) };
  }

  async #parse(body, current = null) {
    const out = {};
    const has = (k) => body[k] !== undefined;
    if (!current || has('name')) {
      const name = clean(body.name, 80);
      if (name.length < 2) throw ApiError.badRequest('Give the category a name.', { name: '2-80 characters' });
      out.name = name;
    }
    if (has('description')) out.description = clean(body.description, 500);
    if (has('icon')) out.icon = clean(body.icon, 40);
    if (has('sort_order')) {
      const n = Number(body.sort_order);
      if (!Number.isInteger(n)) throw ApiError.badRequest('Order must be a whole number.', { sort_order: 'integer' });
      out.sort_order = n;
    }
    if (has('status')) {
      if (!['active', 'inactive'].includes(body.status)) throw ApiError.badRequest('Choose active or inactive.', { status: 'active or inactive' });
      out.status = body.status;
    }
    const seo = typeof body.seo === 'string' ? (() => { try { return JSON.parse(body.seo); } catch { return null; } })() : body.seo;
    if (seo && typeof seo === 'object') out.seo = { title: clean(seo.title, 120), description: clean(seo.description, 300) };
    if (has('slug') && str(body.slug).trim()) out.slug = await uniqueSlug(MarketCategory, slugify(body.slug), current?._id);
    else if (!current) out.slug = await uniqueSlug(MarketCategory, slugify(out.name));
    if (!current || has('parent_id')) {
      const raw = str(body.parent_id).trim();
      if (!raw || raw === 'null') Object.assign(out, { parent_id: null, path: [], depth: 0 });
      else {
        const parent = await MarketCategory.findOne({ _id: oid(raw, 'parent_id'), deleted_at: null }).lean();
        if (!parent) throw ApiError.badRequest('That parent category does not exist.', { parent_id: 'unknown' });
        if (current && (String(parent._id) === String(current._id) || (parent.path || []).some((p) => String(p) === String(current._id)))) {
          throw ApiError.badRequest('A category cannot go inside itself.', { parent_id: 'a descendant or itself' });
        }
        Object.assign(out, { parent_id: parent._id, path: [...(parent.path || []), parent._id], depth: (parent.depth || 0) + 1 });
      }
    }
    return out;
  }

  async createCategory(body = {}, file = null) {
    const fields = await this.#parse(body);
    const image = await resolveImageUrl({ file, image_url: body.image_url });
    if (fields.sort_order === undefined) fields.sort_order = await MarketCategory.countDocuments({ parent_id: fields.parent_id, deleted_at: null });
    const c = await MarketCategory.create({ ...fields, ...(image ? { image_url: image } : {}) });
    return { category: serializeCategory(c.toObject()) };
  }

  async updateCategory(id, body = {}, file = null) {
    const current = await this.#category(id);
    const fields = await this.#parse(body, current);
    const image = await resolveImageUrl({ file, image_url: body.image_url });
    if (image) fields.image_url = image;
    if (body.image_url === '' || body.remove_image === true || body.remove_image === 'true') fields.image_url = '';
    const updated = await MarketCategory.findByIdAndUpdate(current._id, { $set: fields }, { returnDocument: 'after' }).lean();
    // Moved: everything under it moves with it.
    if (fields.path && String(current.parent_id || '') !== String(updated.parent_id || '')) {
      const descendants = await MarketCategory.find({ path: current._id }).lean();
      for (const d of descendants) {
        const tail = (d.path || []).slice((d.path || []).findIndex((p) => String(p) === String(current._id)));
        const path = [...updated.path, ...tail];
        await MarketCategory.updateOne({ _id: d._id }, { $set: { path, depth: path.length } });
      }
    }
    return { category: serializeCategory(updated) };
  }

  /** Puts the categories under one parent in this order. */
  async reorder(body = {}) {
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => oid(x, 'ids')) : null;
    if (!ids?.length) throw ApiError.badRequest('Send the categories in their new order.', { ids: 'a list of ids' });
    const parent = str(body.parent_id).trim() ? oid(body.parent_id, 'parent_id') : null;
    const siblings = await MarketCategory.find({ _id: { $in: ids }, parent_id: parent, deleted_at: null }).select('_id').lean();
    if (siblings.length !== ids.length) throw ApiError.badRequest('Only categories with the same parent can be ordered together.', { ids: 'siblings only' });
    await MarketCategory.bulkWrite(ids.map((_id, i) => ({ updateOne: { filter: { _id }, update: { $set: { sort_order: i } } } })));
    return { reordered: ids.length };
  }

  async getTemplate(id) {
    const c = await this.#category(id);
    const own = new Set((c.attributes || []).map((e) => String(e.attribute_id)));
    const effective = await this.effectiveTemplate(c, { withDisabled: true });
    return {
      category: serializeCategory(c),
      // Each entry says whether it comes from a parent and whether this category changes it.
      attributes: effective.map((e) => ({ ...e, own: own.has(e.attribute.id) })),
    };
  }

  /**
   * PUT the category's own template entries (inherited ones stay unless an
   * entry here overrides or switches them off). Products already saved keep
   * their values: a new required field is asked for the next time they are edited.
   */
  async setTemplate(id, body = {}) {
    const c = await this.#category(id);
    if (!Array.isArray(body.attributes) || body.attributes.length > 80) throw ApiError.badRequest('Send the template as a list.', { attributes: 'a list of up to 80 entries' });
    const ids = body.attributes.map((e, i) => oid(e?.attribute_id, `attributes[${i}].attribute_id`));
    if (new Set(ids.map(String)).size !== ids.length) throw ApiError.badRequest('Each attribute can be in the template once.', { attributes: 'no repeats' });
    const attrs = new Map((await MarketAttribute.find({ _id: { $in: ids } }).lean()).map((a) => [String(a._id), a]));
    const entries = body.attributes.map((e, i) => {
      const field = `attributes[${i}]`;
      const a = attrs.get(String(ids[i]));
      if (!a) throw ApiError.badRequest('That attribute does not exist.', { [`${field}.attribute_id`]: 'unknown' });
      const role = e.role === undefined ? 'spec' : e.role;
      if (!ROLES.includes(role)) throw ApiError.badRequest('Choose how the attribute is used.', { [`${field}.role`]: ROLES.join(', ') });
      if (role === 'variation' && !a.variation_eligible) throw ApiError.badRequest(`${a.name} cannot be a buying option.`, { [`${field}.role`]: 'attribute is not variation-eligible' });
      if (role === 'variation' && !['select', 'color', 'number', 'measurement'].includes(a.type)) throw ApiError.badRequest(`${a.name} cannot be a buying option.`, { [`${field}.role`]: 'needs a select, colour, number or measurement type' });
      if ((role === 'customization') !== Boolean(a.customization)) throw ApiError.badRequest(role === 'customization' ? `${a.name} is not something customers type in.` : `${a.name} is typed in by customers: use it as customization.`, { [`${field}.role`]: 'must match the attribute' });
      const options = Array.isArray(e.options) && e.options.length ? e.options.map((o) => clean(o, 60)) : undefined;
      if (options && !options.every((o) => (a.options || []).some((x) => x.value === o))) throw ApiError.badRequest(`Choose ${a.name} options from its list.`, { [`${field}.options`]: 'unknown option' });
      const entry = {
        attribute_id: a._id,
        role,
        required: e.required === undefined ? false : bool(e.required, `${field}.required`),
        sort_order: Number.isInteger(Number(e.sort_order)) ? Number(e.sort_order) : i,
        options,
        filterable: e.filterable === undefined || e.filterable === null ? null : bool(e.filterable, `${field}.filterable`),
        visible: e.visible === undefined || e.visible === null ? null : bool(e.visible, `${field}.visible`),
        disabled: e.disabled === undefined ? false : bool(e.disabled, `${field}.disabled`),
        default_value: null,
      };
      if (e.default_value !== undefined && e.default_value !== null && e.default_value !== '') {
        entry.default_value = checkValue(a, e.default_value, { field: `${field}.default_value`, allowed: options });
      }
      return entry;
    });
    const updated = await MarketCategory.findByIdAndUpdate(c._id, { $set: { attributes: entries }, $inc: { template_version: 1 } }, { returnDocument: 'after' }).lean();
    return this.getTemplate(updated._id);
  }

  async listAttributes(query = {}) {
    const filter = {};
    const q = clean(query.q, 60);
    if (q) filter.name = new RegExp(escapeRegex(q), 'i');
    if (query.status) filter.status = query.status === 'inactive' ? 'inactive' : 'active';
    return { attributes: (await MarketAttribute.find(filter).sort({ name: 1 }).lean()).map(serializeAttribute) };
  }

  #parseAttribute(body, current = null) {
    const out = {};
    const has = (k) => body[k] !== undefined;
    if (!current || has('name')) {
      const name = clean(body.name, 60);
      if (name.length < 2) throw ApiError.badRequest('Give the attribute a name.', { name: '2-60 characters' });
      out.name = name;
    }
    if (!current || has('type')) {
      if (!TYPES.includes(body.type)) throw ApiError.badRequest('Choose a type.', { type: TYPES.join(', ') });
      // Changing the type of an attribute products already use would make their values wrong.
      if (current && current.type !== body.type) throw ApiError.conflict('The type of an existing attribute cannot change. Make a new attribute instead.', 'ATTRIBUTE_TYPE_LOCKED');
      out.type = body.type;
    }
    const type = out.type || current.type;
    if (has('description')) out.description = clean(body.description, 300);
    if (has('options')) {
      if (!Array.isArray(body.options) || body.options.length > 200) throw ApiError.badRequest('Options must be a list.', { options: 'up to 200' });
      const options = body.options.map((o) => (typeof o === 'string' ? { value: clean(o, 60), hex: '' } : { value: clean(o?.value, 60), hex: /^#[0-9a-f]{6}$/i.test(str(o?.hex)) ? str(o.hex) : '' })).filter((o) => o.value);
      if (new Set(options.map((o) => o.value.toLowerCase())).size !== options.length) throw ApiError.badRequest('Each option can be listed once.', { options: 'no repeats' });
      // Options products may already use are never removed silently.
      if (current?.options?.length) {
        const kept = new Set(options.map((o) => o.value));
        const dropped = current.options.filter((o) => !kept.has(o.value)).map((o) => o.value);
        if (dropped.length && body.allow_removing_options !== true) throw new ApiError(409, 'OPTION_IN_USE', `Removing ${dropped.join(', ')} may leave products with an unknown value. Send allow_removing_options: true to do it anyway.`, { removed: dropped });
      }
      out.options = options;
    }
    if (['select', 'multi_select', 'color'].includes(type) && !(out.options || current?.options || []).length) throw ApiError.badRequest('Add the options people choose from.', { options: 'at least one' });
    if (has('units')) out.units = (Array.isArray(body.units) ? body.units : str(body.units).split(',')).map((u) => clean(u, 20)).filter(Boolean).slice(0, 10);
    if (['measurement', 'dimensions'].includes(type) && !(out.units || current?.units || []).length) throw ApiError.badRequest('Add at least one unit.', { units: 'at least one' });
    for (const k of ['min', 'max', 'max_length']) {
      if (!has(k)) continue;
      out[k] = body[k] === null || body[k] === '' ? null : Number(body[k]);
      if (out[k] !== null && !Number.isFinite(out[k])) throw ApiError.badRequest('Enter a number.', { [k]: 'a number' });
    }
    for (const k of ['filterable', 'searchable', 'visible', 'comparable', 'variation_eligible', 'customization']) if (has(k)) out[k] = bool(body[k], k);
    if (has('status')) {
      if (!['active', 'inactive'].includes(body.status)) throw ApiError.badRequest('Choose active or inactive.', { status: 'active or inactive' });
      out.status = body.status;
    }
    const merged = { ...(current || {}), ...out };
    if (merged.customization && merged.variation_eligible) throw ApiError.badRequest('An attribute customers type in cannot also be a buying option.', { customization: 'not with variation_eligible' });
    return out;
  }

  async createAttribute(body = {}) {
    const fields = this.#parseAttribute(body);
    const slug = await uniqueSlug(MarketAttribute, slugify(body.slug || fields.name));
    const a = await MarketAttribute.create({ ...fields, slug });
    return { attribute: serializeAttribute(a.toObject()) };
  }

  async updateAttribute(id, body = {}) {
    const current = await MarketAttribute.findById(oid(id, 'id')).lean();
    if (!current) throw ApiError.notFound('Attribute not found.', 'ATTRIBUTE_NOT_FOUND');
    const fields = this.#parseAttribute(body, current);
    const updated = await MarketAttribute.findByIdAndUpdate(current._id, { $set: fields }, { returnDocument: 'after' }).lean();
    return { attribute: serializeAttribute(updated) };
  }

  /* --------------------------- category requests --------------------------- */

  #serializeRequest(r, vendors = new Map(), categories = new Map()) {
    const v = vendors.get(String(r.vendor_id));
    const parent = r.parent_id ? categories.get(String(r.parent_id)) : null;
    const result = r.category_id ? categories.get(String(r.category_id)) : null;
    return {
      id: String(r._id),
      name: r.name,
      reason: r.reason || '',
      parent: parent ? { id: String(parent._id), name: parent.name } : null,
      status: r.status,
      admin_note: r.admin_note || '',
      category: result ? { id: String(result._id), name: result.name, slug: result.slug } : null,
      shop: v ? { id: String(v._id), name: v.name } : null,
      created_at: r.created_at,
      reviewed_at: r.reviewed_at,
    };
  }

  async #requestsView(list) {
    const [vendors, categories] = await Promise.all([
      Vendor.find({ _id: { $in: list.map((r) => r.vendor_id) } }).select('name').lean(),
      MarketCategory.find({ _id: { $in: list.flatMap((r) => [r.parent_id, r.category_id].filter(Boolean)) } }).select('name slug').lean(),
    ]);
    const vm = new Map(vendors.map((v) => [String(v._id), v]));
    const cm = new Map(categories.map((c) => [String(c._id), c]));
    return list.map((r) => this.#serializeRequest(r, vm, cm));
  }

  async requestCategory(vendorId, body = {}) {
    const name = clean(body.name, 80);
    if (name.length < 2) throw ApiError.badRequest('Name the category you need.', { name: '2-80 characters' });
    let parentId = null;
    if (str(body.parent_id).trim()) {
      const parent = await MarketCategory.findOne({ _id: oid(body.parent_id, 'parent_id'), deleted_at: null }).lean();
      if (!parent) throw ApiError.badRequest('That parent category does not exist.', { parent_id: 'unknown' });
      parentId = parent._id;
    }
    const open = await MarketCategoryRequest.countDocuments({ vendor_id: vendorId, status: { $in: ['pending', 'clarify'] } });
    if (open >= 10) throw ApiError.conflict('You already have 10 requests waiting. Wait for an answer first.', 'TOO_MANY_REQUESTS');
    const dup = await MarketCategoryRequest.findOne({ vendor_id: vendorId, status: { $in: ['pending', 'clarify'] }, name: new RegExp(`^${escapeRegex(name)}$`, 'i') }).lean();
    if (dup) throw ApiError.conflict('You already asked for this category.', 'REQUEST_EXISTS');
    const r = await MarketCategoryRequest.create({ vendor_id: vendorId, name, parent_id: parentId, reason: clean(body.reason, 500) });
    const { runInBackground } = require('../utils/background');
    runInBackground('marketCatalog: notifyAdmin', require('./notificationService').notifyAdmin({
      type: 'general',
      title: 'New marketplace category requested',
      body: `A shop asks for "${name}".`,
      link: '/admin-dashboard/marketplace/requests',
    }));
    return { request: (await this.#requestsView([r.toObject()]))[0] };
  }

  async myRequests(vendorId) {
    const list = await MarketCategoryRequest.find({ vendor_id: vendorId }).sort({ created_at: -1 }).limit(100).lean();
    return { requests: await this.#requestsView(list) };
  }

  async adminRequests(query = {}) {
    const filter = {};
    if (query.status) {
      if (!['pending', 'approved', 'mapped', 'rejected', 'clarify'].includes(query.status)) throw ApiError.badRequest('Unknown status.', { status: 'unknown' });
      filter.status = query.status;
    }
    const list = await MarketCategoryRequest.find(filter).sort({ created_at: -1 }).limit(200).lean();
    return { requests: await this.#requestsView(list) };
  }

  /**
   * An administrator answers: approve (creates the category, optionally with
   * another name or parent), map (to an existing category), clarify (asks the
   * shop for more) or reject.
   */
  async reviewRequest(admin, id, body = {}) {
    const r = await MarketCategoryRequest.findById(oid(id, 'id')).lean();
    if (!r) throw ApiError.notFound('Request not found.', 'REQUEST_NOT_FOUND');
    if (!['pending', 'clarify'].includes(r.status)) throw ApiError.conflict('This request was already answered.', 'REQUEST_CLOSED');
    const action = str(body.action);
    const note = clean(body.note, 500);
    const set = { admin_note: note, reviewed_by: admin?._id || null, reviewed_at: new Date() };
    if (action === 'approve') {
      const { category } = await this.createCategory({ name: body.name || r.name, parent_id: body.parent_id !== undefined ? body.parent_id : r.parent_id ? String(r.parent_id) : '', description: r.reason });
      Object.assign(set, { status: 'approved', category_id: new ObjectId(category.id) });
    } else if (action === 'map') {
      const target = await this.#category(body.category_id);
      Object.assign(set, { status: 'mapped', category_id: target._id });
    } else if (action === 'reject' || action === 'clarify') {
      if (!note) throw ApiError.badRequest(action === 'reject' ? 'Say why, so the shop knows.' : 'Say what you need to know.', { note: 'required' });
      set.status = action === 'reject' ? 'rejected' : 'clarify';
    } else {
      throw ApiError.badRequest('Choose approve, map, clarify or reject.', { action: 'approve, map, clarify or reject' });
    }
    const updated = await MarketCategoryRequest.findOneAndUpdate({ _id: r._id, status: r.status }, { $set: set }, { returnDocument: 'after' }).lean();
    if (!updated) throw ApiError.conflict('This request was just answered by someone else.', 'REQUEST_CLOSED');
    const view = (await this.#requestsView([updated]))[0];
    const { runInBackground } = require('../utils/background');
    runInBackground('marketCatalog: notifyVendor', require('./notificationService').notifyVendor(r.vendor_id, {
      type: 'general',
      title: { approved: 'Category added', mapped: 'Use an existing category', rejected: 'Category request declined', clarify: 'More detail needed' }[updated.status],
      body: updated.status === 'approved' || updated.status === 'mapped'
        ? `For "${r.name}", use the category "${view.category?.name}".${note ? ` ${note}` : ''}`
        : `"${r.name}": ${note}`,
      link: '/vendor-dashboard/store',
    }));
    return { request: view };
  }

  /* ------------------------------- products ------------------------------- */

  /**
   * The catalogue part of saving a shop product (storeService.#parseProduct
   * calls it last, with what is being saved so far in `out`). Products with no
   * marketplace category are left exactly as they are. With one:
   * - specs are checked against the category's template (unknown fields
   *   refused, required ones needed before publishing, defaults filled in);
   * - each option's attributes must be the template's buying options, with a
   *   value from their list, the same ones on every option, and no two options
   *   the same (so only real combinations exist);
   * - customizations are what the template lets customers type in.
   * Writes the fields into `out`.
   */
  async applyToProduct(body, current, out) {
    const parseJson = (raw, field) => {
      if (typeof raw !== 'string') return raw;
      try {
        return JSON.parse(raw);
      } catch {
        throw ApiError.badRequest(`${field} must be JSON.`, { [field]: 'expected JSON' });
      }
    };
    const rawSpecs = parseJson(body.specs, 'specs');
    const rawCustom = parseJson(body.customizations, 'customizations');
    let categoryId = current?.market_category_id ? String(current.market_category_id) : null;
    if (body.market_category_id !== undefined) categoryId = str(body.market_category_id).trim() && body.market_category_id !== 'null' ? str(body.market_category_id).trim() : null;
    const changed = categoryId !== (current?.market_category_id ? String(current.market_category_id) : null);

    if (!categoryId) {
      if ((rawSpecs && Object.keys(rawSpecs).length) || rawCustom?.length) throw ApiError.badRequest('Choose a marketplace category first.', { market_category_id: 'required for specifications' });
      if (changed) Object.assign(out, { market_category_id: null, specs: null, customizations: null, template_version: null });
      return out;
    }
    const category = await MarketCategory.findOne({ _id: oid(categoryId, 'market_category_id'), deleted_at: null }).lean();
    if (!category) throw ApiError.badRequest('That marketplace category does not exist.', { market_category_id: 'unknown category' });
    if (changed) {
      // A new category must be one customers can see (an old one that was switched off stays usable).
      await this.#category(category._id, { activeOnly: true }).catch(() => {
        throw ApiError.badRequest('That marketplace category is not available.', { market_category_id: 'inactive category' });
      });
    }
    const template = await this.effectiveTemplate(category);
    const bySlug = new Map(template.map((e) => [e.attribute.slug, e]));
    const after = { ...(current || {}), ...out };
    const attrs = new Map((await MarketAttribute.find({ _id: { $in: template.map((e) => e.attribute.id) } }).lean()).map((a) => [a.slug, a]));

    // Specifications.
    if (rawSpecs !== undefined && rawSpecs !== null && (typeof rawSpecs !== 'object' || Array.isArray(rawSpecs))) throw ApiError.badRequest('specs must be an object of field: value.', { specs: 'expected an object' });
    const source = rawSpecs ?? current?.specs ?? {};
    const specs = {};
    for (const [slug, value] of Object.entries(source)) {
      const entry = bySlug.get(slug);
      if (!entry || entry.role !== 'spec') {
        if (rawSpecs) throw ApiError.badRequest(`${slug} is not a field of ${category.name}.`, { [`specs.${slug}`]: 'not in this category' });
        continue; // An old value the new category doesn't have: dropped.
      }
      if (value === '' || value === null || value === undefined || (Array.isArray(value) && !value.length)) continue;
      try {
        specs[slug] = checkValue(attrs.get(slug), value, { field: `specs.${slug}`, allowed: entry.options });
      } catch (error) {
        if (rawSpecs) throw error;
      }
    }
    for (const e of template) {
      if (e.role === 'spec' && specs[e.attribute.slug] === undefined && e.default_value != null && (changed || !current)) specs[e.attribute.slug] = e.default_value;
    }
    // Required fields are asked when it is made, published, or its catalogue
    // fields change (a field added to the template later never blocks other edits).
    const strict = after.status === 'published' && (!current || current.status !== 'published' || changed || rawSpecs !== undefined || out.variants !== undefined);
    if (strict) {
      const missing = template.find((e) => e.role === 'spec' && e.required && specs[e.attribute.slug] === undefined);
      if (missing) throw ApiError.badRequest(`Fill in ${missing.attribute.name} before showing it in the store.`, { [`specs.${missing.attribute.slug}`]: 'required' });
    }

    // Buying options (variants).
    const variation = template.filter((e) => e.role === 'variation');
    const variants = (out.variants ?? current?.variants ?? []).filter((v) => v.is_active !== false);
    if (variants.length && (out.variants !== undefined || changed)) {
      const plain = (v) => (v.attributes instanceof Map ? Object.fromEntries(v.attributes) : v.attributes || {});
      let keys = null;
      const combos = new Set();
      for (const [i, v] of (out.variants ?? current.variants).entries()) {
        if (v.is_active === false) continue;
        const given = plain(v);
        const normalized = {};
        for (const [slug, value] of Object.entries(given)) {
          const entry = variation.find((e) => e.attribute.slug === slug);
          if (!entry) throw ApiError.badRequest(`${slug} is not a buying option in ${category.name}.`, { [`variants[${i}].attributes.${slug}`]: `use ${variation.map((e) => e.attribute.slug).join(', ') || 'no options'}` });
          const attr = attrs.get(slug);
          let val = value;
          if (attr.type === 'measurement' && typeof value === 'string') {
            const m = value.trim().match(/^([\d.]+)\s*(\S+)$/);
            val = m ? { value: m[1], unit: m[2] } : value;
          }
          normalized[slug] = displayValue(attr, checkValue(attr, val, { field: `variants[${i}].attributes.${slug}`, allowed: entry.options }));
        }
        const set = Object.keys(normalized).sort().join('|');
        if (!set) throw ApiError.badRequest(`Choose the ${variation.map((e) => e.attribute.name.toLowerCase()).join(' and ') || 'option'} of ${v.name}.`, { [`variants[${i}].attributes`]: 'required' });
        if (keys !== null && set !== keys) throw ApiError.badRequest('Every option needs the same choices (for example size and colour on each).', { [`variants[${i}].attributes`]: `same as the others: ${keys.split('|').join(', ')}` });
        keys = set;
        const combo = Object.keys(normalized).sort().map((k) => `${k}=${normalized[k].toLowerCase()}`).join('|');
        if (combos.has(combo)) throw ApiError.badRequest(`Two options are ${Object.values(normalized).join(' / ')}.`, { [`variants[${i}].attributes`]: 'duplicate combination' });
        combos.add(combo);
        if (out.variants !== undefined) out.variants[i].attributes = normalized;
      }
      const used = (keys || '').split('|');
      const needed = variation.find((e) => e.required && !used.includes(e.attribute.slug));
      if (needed && strict) throw ApiError.badRequest(`Each option needs a ${needed.attribute.name.toLowerCase()}.`, { variants: `${needed.attribute.slug} required` });
    }

    // What customers type in.
    const customization = template.filter((e) => e.role === 'customization');
    let custom = rawCustom ?? (changed ? [] : current?.customizations || []);
    if (!Array.isArray(custom)) throw ApiError.badRequest('customizations must be a list.', { customizations: 'expected a list' });
    custom = [...new Set(custom.map(str))];
    for (const slug of custom) {
      if (!customization.some((e) => e.attribute.slug === slug)) {
        if (rawCustom) throw ApiError.badRequest(`${slug} cannot be asked on ${category.name} products.`, { customizations: `${slug} not in this category` });
      }
    }
    custom = custom.filter((slug) => customization.some((e) => e.attribute.slug === slug));
    for (const e of customization) if (e.required && !custom.includes(e.attribute.slug)) custom.push(e.attribute.slug);

    Object.assign(out, { market_category_id: category._id, specs, customizations: custom, template_version: category.template_version || 1 });
    // A brand given as a specification also fills the product's own Brand when that is empty (cards and search use it).
    if (typeof specs.brand === 'string' && out.brand === undefined && !current?.brand) out.brand = specs.brand;
    return out;
  }

  /**
   * Browsing products by the catalogue (GET /marketplace/products and
   * /grocery/products): `market_category` (id or slug, everything under it
   * too) and `filter_<attribute slug>=a,b` for lists (`filter_<slug>_min` /
   * `_max` for numbers and measurements, `true`/`false` for yes-no). A filter
   * matches the product's specifications or any of its available options.
   * Returns the conditions to add ($and) and the category's filters, or null
   * when the query uses none of this (nothing changes then).
   */
  async browseQuery(query = {}) {
    const key = str(query.market_category).trim();
    const filterKeys = Object.keys(query).filter((k) => k.startsWith('filter_'));
    if (!key && !filterKeys.length) return null;
    const and = [];
    let category = null;
    let filters = [];
    if (key) {
      category = await this.#category(key, { activeOnly: true });
      const under = await MarketCategory.find({ path: category._id, deleted_at: null, status: 'active' }).select('_id').lean();
      and.push({ market_category_id: { $in: [category._id, ...under.map((c) => c._id)] } });
      filters = (await this.publicCategory(category._id)).filters;
    }
    const attrs = new Map((await MarketAttribute.find({ slug: { $in: filterKeys.map((k) => k.slice(7).replace(/_(min|max)$/, '')) }, status: 'active' }).lean()).map((a) => [a.slug, a]));
    const seen = new Set();
    for (const k of filterKeys) {
      const slug = k.slice(7).replace(/_(min|max)$/, '');
      const attr = attrs.get(slug);
      if (!attr) throw ApiError.badRequest('Unknown filter.', { [k]: 'unknown attribute' });
      if (seen.has(slug)) continue;
      seen.add(slug);
      const spec = `specs.${slug}`;
      const option = `attributes.${slug}`;
      const either = (specCond, optionCond) => and.push({ $or: [{ [spec]: specCond }, { variants: { $elemMatch: { is_active: { $ne: false }, [option]: optionCond } } }] });
      if (['number', 'decimal', 'measurement'].includes(attr.type)) {
        const range = {};
        for (const [end, op] of [['min', '$gte'], ['max', '$lte']]) {
          const raw = query[`filter_${slug}_${end}`] ?? (end === 'min' ? query[`filter_${slug}`] : undefined);
          if (raw === undefined || raw === '') continue;
          const n = Number(raw);
          if (!Number.isFinite(n)) throw ApiError.badRequest(`${attr.name} must be a number.`, { [`filter_${slug}_${end}`]: 'a number' });
          range[op] = n;
        }
        if (!Object.keys(range).length) continue;
        // Options store "250 ml"/"8": matched by the number they start with.
        const optionValues = (await Product.distinct(`variants.${option}`, { [`variants.${option}`]: { $exists: true } })).filter((v) => {
          const n = parseFloat(v);
          return Number.isFinite(n) && (range.$gte === undefined || n >= range.$gte) && (range.$lte === undefined || n <= range.$lte);
        });
        and.push({ $or: [{ [spec]: range }, { [`${spec}.value`]: range }, { variants: { $elemMatch: { is_active: { $ne: false }, [option]: { $in: optionValues } } } }] });
      } else if (attr.type === 'boolean') {
        const v = str(query[k]);
        if (v !== 'true' && v !== 'false') throw ApiError.badRequest(`Choose yes or no for ${attr.name}.`, { [k]: 'true or false' });
        and.push({ [spec]: v === 'true' });
      } else {
        const values = str(query[k]).split(',').map((v) => clean(v, 60)).filter(Boolean).slice(0, 20);
        if (!values.length) continue;
        const canonical = values.map((v) => (attr.options || []).find((o) => o.value.toLowerCase() === v.toLowerCase())?.value || v);
        const res = canonical.map((v) => new RegExp(`^${escapeRegex(v)}$`, 'i'));
        either({ $in: res }, { $in: res });
      }
    }
    return { and, category, filters };
  }

  /** How many of these products have each value of the category's filters (the filter panel). */
  async facets(filters, products) {
    const plain = (v) => (v.attributes instanceof Map ? Object.fromEntries(v.attributes) : v.attributes || {});
    return filters.map((f) => {
      if (!['select', 'multi_select', 'color', 'text', 'boolean'].includes(f.type)) return f;
      const counts = new Map();
      for (const p of products) {
        const have = new Set();
        const spec = p.specs?.[f.slug];
        for (const v of Array.isArray(spec) ? spec : spec !== undefined ? [spec] : []) have.add(String(v));
        for (const v of (p.variants || []).filter((x) => x.is_active !== false)) if (plain(v)[f.slug] !== undefined) have.add(String(plain(v)[f.slug]));
        for (const v of have) counts.set(v, (counts.get(v) || 0) + 1);
      }
      const options = f.options.length ? f.options : [...counts.keys()].sort().map((value) => ({ value, hex: '' }));
      return { ...f, options: options.map((o) => ({ ...o, count: counts.get(o.value) || 0 })).filter((o) => o.count > 0 || f.options.length <= 12) };
    });
  }

  /** Extra places a search looks in catalogue products: model and searchable specifications, SKUs. */
  async searchConditions(re) {
    const searchable = await MarketAttribute.find({ searchable: true, status: 'active', type: { $in: ['text', 'long_text', 'select'] } }).select('slug').lean();
    return [{ sku: re }, { 'variants.sku': re }, ...searchable.map((a) => ({ [`specs.${a.slug}`]: re }))];
  }

  /**
   * For a product page: where the product sits, its specifications as they
   * read, the buying options in the order of their lists (only values some
   * option really has), and what the customer may type in.
   */
  async describeProduct(p) {
    if (!p.market_category_id) return null;
    const category = await MarketCategory.findById(p.market_category_id).lean();
    if (!category) return null;
    const [template, chain] = await Promise.all([
      this.effectiveTemplate(category),
      MarketCategory.find({ _id: { $in: category.path || [] } }).select('name slug depth').lean(),
    ]);
    const attrs = new Map((await MarketAttribute.find({ _id: { $in: template.map((e) => e.attribute.id) } }).lean()).map((a) => [a.slug, a]));
    const specs = p.specs || {};
    const variants = (p.variants || []).filter((v) => v.is_active !== false);
    const plain = (v) => (v.attributes instanceof Map ? Object.fromEntries(v.attributes) : v.attributes || {});
    const options = template
      .filter((e) => e.role === 'variation' && variants.some((v) => plain(v)[e.attribute.slug] !== undefined))
      .map((e) => {
        const used = new Set(variants.map((v) => plain(v)[e.attribute.slug]).filter(Boolean));
        const listed = e.attribute.options.filter((o) => used.has(o.value));
        const rest = [...used].filter((u) => !listed.some((o) => o.value === u)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        return { slug: e.attribute.slug, name: e.attribute.name, type: e.attribute.type, values: [...listed, ...rest.map((value) => ({ value, hex: '' }))] };
      });
    return {
      category: { id: String(category._id), name: category.name, slug: category.slug },
      breadcrumb: [...chain.sort((a, b) => (a.depth || 0) - (b.depth || 0)), category].map((c) => ({ id: String(c._id), name: c.name, slug: c.slug })),
      specifications: template
        .filter((e) => e.role === 'spec' && e.visible && specs[e.attribute.slug] !== undefined)
        .map((e) => ({ slug: e.attribute.slug, name: e.attribute.name, value: specs[e.attribute.slug], display: displayValue(attrs.get(e.attribute.slug), specs[e.attribute.slug]) })),
      options,
      customizations: template
        .filter((e) => e.role === 'customization' && (p.customizations || []).includes(e.attribute.slug))
        .map((e) => ({ slug: e.attribute.slug, name: e.attribute.name, type: e.attribute.type, required: e.required, max_length: e.attribute.max_length ?? null, options: e.attribute.options.map((o) => o.value) })),
    };
  }

  /**
   * A customer's customization answers for a product in the cart: only the
   * product's fields, required ones filled, each value checked. {} when none.
   */
  async checkCustomization(p, raw) {
    const asked = p.customizations || [];
    if (!asked.length) {
      if (raw && Object.keys(raw).length) throw ApiError.badRequest('This product has nothing to fill in.', { customization: 'not accepted' });
      return {};
    }
    if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) throw ApiError.badRequest('customization must be an object of field: value.', { customization: 'expected an object' });
    const category = await MarketCategory.findById(p.market_category_id).lean();
    const template = category ? await this.effectiveTemplate(category) : [];
    const attrs = new Map((await MarketAttribute.find({ slug: { $in: asked } }).lean()).map((a) => [a.slug, a]));
    const out = {};
    for (const slug of Object.keys(raw || {})) {
      if (!asked.includes(slug)) throw ApiError.badRequest(`${slug} is not asked on this product.`, { [`customization.${slug}`]: 'not accepted' });
    }
    for (const slug of asked) {
      const attr = attrs.get(slug);
      if (!attr) continue;
      const entry = template.find((e) => e.attribute.slug === slug);
      const value = raw?.[slug];
      if (value === undefined || value === null || value === '') {
        if (entry?.required) throw ApiError.badRequest(`Fill in ${attr.name}.`, { [`customization.${slug}`]: 'required' });
        continue;
      }
      out[slug] = displayValue(attr, checkValue(attr, value, { field: `customization.${slug}` }));
    }
    return out;
  }

  /* -------------------------------- shops -------------------------------- */

  /** The active tree for the product form. */
  async vendorTree() {
    return { categories: this.#nest(await this.#all({ activeOnly: true }), null) };
  }

  /** The fields a product in this category gets (the product form). */
  async vendorTemplate(id) {
    const c = await this.#category(id, { activeOnly: true });
    return { category: serializeCategory(c), attributes: await this.effectiveTemplate(c) };
  }
}

module.exports = new MarketCatalogService();
