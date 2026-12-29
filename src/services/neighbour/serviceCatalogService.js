const ApiError = require('../../utils/ApiError');
const { parseObjectId } = require('../../utils/adminValidators');
const { ServiceCategory, ServiceTemplate, ServiceCatalogSettings } = require('../../models');
const { parseCurrencies } = require('./serviceCurrencies');
const adminActionLogService = require('../adminActionLogService');
const { parseServiceConfig, MODELS } = require('./serviceConfig');
const { fromPrice, priceLabel } = require('./servicePricing');
const defaults = require('./defaultServiceCatalogue');

/**
 * NEARBY SERVICES catalogue: categories, default service templates and the
 * platform switches (NEARBY_SERVICES_MENU.md). The starting set is seeded
 * once (only what is missing, by key); super admins own it after that.
 */

const KEY_RE = /^[a-z][a-z0-9_]{1,39}$/;
const str = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const clean = (value, max) => str(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const SETTINGS_FIELDS = ['custom_services', 'quotations', 'multi_service', 'teams', 'discounts', 'car_rental', 'car_rental_review'];
// Switches that start off (the rest start on).
const OFF_BY_DEFAULT = new Set(['car_rental_review']);

/** A template's configuration, validated like a provider's service. */
function templateConfig(body, existing = null) {
  const config = parseServiceConfig(
    {
      pricing: body.pricing ?? (existing ? undefined : null),
      option_groups: body.option_groups,
      add_ons: body.add_ons,
      quantities: body.quantities,
      requirements: body.requirements,
      duration_minutes: body.duration_minutes ?? existing?.duration_minutes,
    },
    existing
  );
  if (config.pricing === null) delete config.pricing;
  return config;
}

function minutesOf(value, existing) {
  if (value === undefined) return existing;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 10 || n > 600 || n % 5 !== 0) throw ApiError.badRequest('Say how long it takes: 10 minutes to 10 hours, in steps of 5.', { duration_minutes: '10-600, steps of 5' });
  return n;
}

class ServiceCatalogService {
  #seeded = null;

  /** Adds the starting categories and templates that are missing. */
  async ensureSeed() {
    if (!this.#seeded) {
      this.#seeded = (async () => {
        let categories = 0;
        let templates = 0;
        for (const c of defaults.CATEGORIES) {
          const res = await ServiceCategory.updateOne({ key: c.key }, { $setOnInsert: { ...c, active: true, allow_custom: true } }, { upsert: true });
          categories += res.upsertedCount || 0;
        }
        for (const t of defaults.TEMPLATES) {
          if (await ServiceTemplate.exists({ key: t.key })) continue;
          const config = parseServiceConfig({ ...t });
          await ServiceTemplate.updateOne(
            { key: t.key },
            { $setOnInsert: { key: t.key, category_key: t.category_key, name: t.name, description: t.description || '', duration_minutes: t.duration_minutes, sort: t.sort || 100, active: true, version: 1, option_groups: [], add_ons: [], quantities: [], requirements: [], ...config } },
            { upsert: true }
          );
          templates += 1;
        }
        return { categories, templates };
      })().catch((error) => {
        this.#seeded = null;
        throw error;
      });
    }
    return this.#seeded;
  }

  /* -------------------------------- reading -------------------------------- */

  async settings() {
    const row = await ServiceCatalogSettings.findOne({ key: 'primary' }).lean();
    return {
      ...Object.fromEntries(SETTINGS_FIELDS.map((f) => [f, OFF_BY_DEFAULT.has(f) ? row?.[f] === true : row ? row[f] !== false : true])),
      currencies: (row?.currencies || []).map((c) => ({ code: c.code, rwf_per_unit: c.rwf_per_unit, active: c.active !== false, updated_at: c.updated_at || null })),
    };
  }

  /** Active categories (all of them for admins), in their order. */
  async categories({ all = false } = {}) {
    await this.ensureSeed();
    return ServiceCategory.find(all ? {} : { active: true }).sort({ sort: 1, name: 1 }).lean();
  }

  /** key → category, active only: what providers may use. */
  async categoryMap() {
    const list = await this.categories();
    return new Map(list.map((c) => [c.key, c]));
  }

  async templates({ category, all = false } = {}) {
    await this.ensureSeed();
    const filter = all ? {} : { active: true };
    if (category) filter.category_key = str(category);
    const list = await ServiceTemplate.find(filter).sort({ category_key: 1, sort: 1, name: 1 }).lean();
    if (all) return list;
    const active = new Set((await this.categories()).map((c) => c.key));
    return list.filter((t) => active.has(t.category_key));
  }

  async template(id) {
    await this.ensureSeed();
    const t = await ServiceTemplate.findOne({ _id: parseObjectId(id, 'template_id'), active: true }).lean();
    if (!t) throw ApiError.notFound('This template is not available.');
    const category = await ServiceCategory.findOne({ key: t.category_key, active: true }).lean();
    if (!category) throw ApiError.notFound('This template is not available.');
    return { template: t, category };
  }

  serializeCategory(c, { count } = {}) {
    return {
      key: c.key,
      name: c.name,
      icon: c.icon || '',
      description: c.description || '',
      sort: c.sort,
      active: c.active !== false,
      pricing_models: c.pricing_models?.length ? c.pricing_models : MODELS,
      allow_custom: c.allow_custom !== false,
      // The examples and names the provider's service form uses (defaultServiceCatalogue.FORM_WORDS).
      form_words: defaults.formWordsFor(c.key),
      ...(count !== undefined ? { count } : {}),
    };
  }

  serializeTemplate(t) {
    return {
      id: String(t._id),
      key: t.key,
      category: t.category_key,
      name: t.name,
      description: t.description || '',
      duration_minutes: t.duration_minutes,
      pricing: t.pricing,
      option_groups: t.option_groups || [],
      add_ons: t.add_ons || [],
      quantities: t.quantities || [],
      requirements: t.requirements || [],
      price_label: priceLabel(t),
      from_price_rwf: fromPrice(t),
      version: t.version || 1,
      sort: t.sort,
      active: t.active !== false,
    };
  }

  /* ------------------------------ administration ------------------------------ */

  async adminOverview() {
    const [categories, templates, settings] = await Promise.all([this.categories({ all: true }), this.templates({ all: true }), this.settings()]);
    return {
      categories: categories.map((c) => this.serializeCategory(c)),
      templates: templates.map((t) => this.serializeTemplate(t)),
      settings,
      pricing_models: MODELS,
    };
  }

  #categoryFields(body, existing) {
    const out = {};
    const has = (k) => body[k] !== undefined;
    if (!existing) {
      const key = str(body.key).trim();
      if (!KEY_RE.test(key)) throw ApiError.badRequest('Give the category a short key: small letters, numbers and _ (for example tailoring).', { key: 'a-z, 0-9, _; 2-40' });
      out.key = key;
    }
    if (!existing || has('name')) {
      const name = clean(body.name, 40);
      if (name.length < 2) throw ApiError.badRequest('Name the category.', { name: '2-40 characters' });
      out.name = name;
    }
    if (has('icon')) out.icon = clean(body.icon, 40);
    if (has('description')) out.description = clean(body.description, 200);
    if (has('sort')) {
      const sort = Number(body.sort);
      if (!Number.isInteger(sort) || sort < 0 || sort > 10000) throw ApiError.badRequest('The order is a whole number.', { sort: '0-10000' });
      out.sort = sort;
    }
    if (has('active')) out.active = Boolean(body.active);
    if (has('allow_custom')) out.allow_custom = Boolean(body.allow_custom);
    if (has('pricing_models')) {
      const models = Array.isArray(body.pricing_models) ? [...new Set(body.pricing_models.map(str))] : [];
      if (!models.length || models.some((m) => !MODELS.includes(m))) throw ApiError.badRequest('Choose at least one pricing model.', { pricing_models: MODELS.join(', ') });
      out.pricing_models = models;
    }
    return out;
  }

  async adminCreateCategory(admin, body = {}, req) {
    await this.ensureSeed();
    const fields = this.#categoryFields(body, null);
    if (fields.key === 'other' || (await ServiceCategory.exists({ key: fields.key }))) throw ApiError.conflict('A category with this key already exists.', 'CATEGORY_EXISTS');
    const created = await ServiceCategory.create({ ...fields, updated_by: admin?._id || null });
    await this.#log(admin, 'neighbour.service_category_created', created.key, { name: created.name }, req);
    return { category: this.serializeCategory(created.toObject()) };
  }

  async adminUpdateCategory(admin, key, body = {}, req) {
    await this.ensureSeed();
    const existing = await ServiceCategory.findOne({ key: str(key) }).lean();
    if (!existing) throw ApiError.notFound('Category not found.');
    const fields = this.#categoryFields(body, existing);
    const updated = await ServiceCategory.findOneAndUpdate({ _id: existing._id }, { $set: { ...fields, updated_by: admin?._id || null } }, { returnDocument: 'after' }).lean();
    await this.#log(admin, 'neighbour.service_category_updated', existing.key, fields, req);
    return { category: this.serializeCategory(updated) };
  }

  async #templateFields(body, existing) {
    const out = {};
    const has = (k) => body[k] !== undefined;
    if (!existing || has('category')) {
      const category = await ServiceCategory.findOne({ key: str(body.category) }).lean();
      if (!category) throw ApiError.badRequest('Choose the template\'s category.', { category: 'an existing category key' });
      out.category_key = category.key;
    }
    if (!existing || has('name')) {
      const name = clean(body.name, 60);
      if (name.length < 2) throw ApiError.badRequest('Name the service.', { name: '2-60 characters' });
      out.name = name;
    }
    if (has('description')) out.description = clean(body.description, 300);
    const duration = minutesOf(body.duration_minutes, existing?.duration_minutes);
    if (duration === undefined) throw ApiError.badRequest('Say how long it takes.', { duration_minutes: 'required' });
    if (has('duration_minutes')) out.duration_minutes = duration;
    else if (!existing) out.duration_minutes = duration;
    if (has('sort')) out.sort = Number.isInteger(Number(body.sort)) ? Number(body.sort) : 100;
    if (has('active')) out.active = Boolean(body.active);
    Object.assign(out, templateConfig({ ...body, duration_minutes: duration }, existing));
    if (!existing && !out.pricing) throw ApiError.badRequest('Choose how the service is priced.', { 'pricing.model': MODELS.join(', ') });
    return out;
  }

  async adminCreateTemplate(admin, body = {}, req) {
    await this.ensureSeed();
    const fields = await this.#templateFields(body, null);
    const base = `${fields.category_key}.${fields.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')}`.slice(0, 50);
    let key = base;
    for (let i = 2; await ServiceTemplate.exists({ key }); i += 1) key = `${base}_${i}`;
    const created = await ServiceTemplate.create({ option_groups: [], add_ons: [], quantities: [], requirements: [], ...fields, key, version: 1, updated_by: admin?._id || null });
    await this.#log(admin, 'neighbour.service_template_created', created.key, { name: created.name }, req);
    return { template: this.serializeTemplate(created.toObject()) };
  }

  /** Editing a template bumps its version; services already made from it keep their copy. */
  async adminUpdateTemplate(admin, id, body = {}, req) {
    await this.ensureSeed();
    const existing = await ServiceTemplate.findById(parseObjectId(id, 'id')).lean();
    if (!existing) throw ApiError.notFound('Template not found.');
    const fields = await this.#templateFields(body, existing);
    const configChanged = ['pricing', 'option_groups', 'add_ons', 'quantities', 'requirements', 'duration_minutes', 'name'].some((k) => fields[k] !== undefined);
    const updated = await ServiceTemplate.findOneAndUpdate(
      { _id: existing._id },
      { $set: { ...fields, updated_by: admin?._id || null }, ...(configChanged ? { $inc: { version: 1 } } : {}) },
      { returnDocument: 'after' }
    ).lean();
    await this.#log(admin, 'neighbour.service_template_updated', existing.key, { fields: Object.keys(fields) }, req);
    return { template: this.serializeTemplate(updated) };
  }

  async adminUpdateSettings(admin, body = {}, req) {
    const set = {};
    for (const f of SETTINGS_FIELDS) {
      if (body[f] === undefined) continue;
      if (typeof body[f] !== 'boolean') throw ApiError.badRequest('Switches are true or false.', { [f]: 'true or false' });
      set[f] = body[f];
    }
    if (body.currencies !== undefined) {
      const parsed = parseCurrencies(body.currencies, (await this.settings()).currencies);
      if (parsed.error) throw ApiError.badRequest('Check the currencies.', parsed.error);
      set.currencies = parsed.value;
    }
    await ServiceCatalogSettings.findOneAndUpdate({ key: 'primary' }, { $set: { ...set, updated_by: admin?._id || null }, $setOnInsert: { key: 'primary' } }, { upsert: true });
    await this.#log(admin, 'neighbour.service_settings_updated', 'primary', set, req);
    return { settings: await this.settings() };
  }

  async #log(admin, action, target, details, req) {
    await adminActionLogService.record(admin, { action, target_type: 'service_catalog', target_id: String(target), target_label: String(target), metadata: details }, req).catch(() => null);
  }
}

module.exports = new ServiceCatalogService();
