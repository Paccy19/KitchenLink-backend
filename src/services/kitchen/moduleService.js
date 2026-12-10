const mongoose = require('mongoose');
const ApiError = require('../../utils/ApiError');
const catalogue = require('../../config/kitchenModules');
const { KitchenModuleState, PlatformModuleSettings, Vendor } = require('../../models');
const activity = require('./activityService');

/**
 * Which optional modules a kitchen uses (KITCHEN_MODULES.md).
 *  - available = the platform allows it (not unavailable everywhere, not restricted for this kitchen)
 *  - active    = available AND (chosen on, or never chosen and on by default)
 * Turning a module off keeps its records; turning it back on shows them again.
 */

/** Per-module options a kitchen administrator can set, with their defaults. */
const SETTINGS = {
  programmes: {
    // Only one cohort of a programme may be running or taking applications at a time.
    one_active_cohort: { type: 'boolean', default: false },
  },
};

const isObjectId = (id) => mongoose.isValidObjectId(String(id || ''));

function settingsWithDefaults(key, saved = {}) {
  const spec = SETTINGS[key];
  if (!spec) return {};
  return Object.fromEntries(Object.entries(spec).map(([name, rule]) => [name, saved?.[name] ?? rule.default]));
}

function parseSettings(key, raw) {
  const spec = SETTINGS[key];
  if (!spec) throw ApiError.badRequest('This module has no settings.', { key: 'no settings' });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw ApiError.badRequest('settings must be an object.', { settings: 'expected an object' });
  const out = {};
  for (const [name, value] of Object.entries(raw)) {
    const rule = spec[name];
    if (!rule) throw ApiError.badRequest(`Unknown setting "${name}".`, { [name]: 'unknown setting' });
    if (rule.type === 'boolean') {
      if (typeof value !== 'boolean') throw ApiError.badRequest(`${name} must be true or false.`, { [name]: 'expected true or false' });
      out[name] = value;
    } else {
      const n = Number(value);
      if (!Number.isInteger(n) || n < rule.min || n > rule.max) {
        throw ApiError.badRequest(`${name} must be a whole number from ${rule.min} to ${rule.max}.`, { [name]: `expected ${rule.min}-${rule.max}` });
      }
      out[name] = n;
    }
  }
  return out;
}

async function platform() {
  return (await PlatformModuleSettings.findOne({ key: 'platform' }).lean()) || { unavailable: [] };
}

/** { key: { available, active, chosen, reason } } for one kitchen, from its state and the platform's. */
function resolve(state, platformSettings) {
  const unavailable = new Set(platformSettings?.unavailable || []);
  const restricted = new Set(state?.restricted || []);
  const enabled = new Set(state?.enabled || []);
  const disabled = new Set(state?.disabled || []);
  const out = {};
  for (const m of catalogue.MODULES) {
    const available = !unavailable.has(m.key) && !restricted.has(m.key);
    const wanted = enabled.has(m.key) ? true : disabled.has(m.key) ? false : m.default_on;
    out[m.key] = {
      available,
      active: available && wanted,
      chosen: enabled.has(m.key) ? 'on' : disabled.has(m.key) ? 'off' : null,
      reason: unavailable.has(m.key) ? 'unavailable_on_platform' : restricted.has(m.key) ? 'restricted_for_kitchen' : null,
    };
  }
  return out;
}

/**
 * Whether turning `key` on/off is allowed, given the resolved states.
 * Returns null when it is, or { code, message, details } when it is not.
 * Nothing is ever switched on or off as a side effect.
 */
function checkChange(states, key, on, modules = catalogue.MODULES) {
  const mod = modules.find((m) => m.key === key);
  if (!mod) return { code: 'MODULE_UNKNOWN', message: 'There is no such module.', details: { key: 'unknown module' } };
  if (on) {
    if (!states[key]?.available) {
      return { code: 'MODULE_UNAVAILABLE', message: `${mod.label} is not available for this kitchen. Contact KitchenLink to have it enabled.`, details: { key: states[key]?.reason || 'unavailable' } };
    }
    const missing = mod.requires.filter((r) => !states[r]?.active);
    if (missing.length) {
      const names = missing.map((r) => modules.find((m) => m.key === r)?.label || r);
      return { code: 'MODULE_REQUIRES', message: `Turn on ${names.join(' and ')} first: ${mod.label} needs ${missing.length > 1 ? 'them' : 'it'}.`, details: { requires: missing } };
    }
  } else {
    const dependents = modules.filter((m) => m.requires.includes(key) && states[m.key]?.active).map((m) => m.key);
    if (dependents.length) {
      const names = dependents.map((d) => modules.find((m) => m.key === d)?.label || d);
      return { code: 'MODULE_IN_USE', message: `Turn off ${names.join(' and ')} first: ${names.length > 1 ? 'they need' : 'it needs'} ${mod.label}.`, details: { dependents } };
    }
  }
  return null;
}

class ModuleService {
  async #state(vendorId) {
    return KitchenModuleState.findOne({ vendor_id: vendorId }).lean();
  }

  /** Resolved module states for a kitchen: { store: { available, active, ... }, ... }. */
  async statesFor(vendorId) {
    const [state, settings] = await Promise.all([this.#state(vendorId), platform()]);
    return resolve(state, settings);
  }

  async isActive(vendorId, key) {
    if (!isObjectId(vendorId)) return false;
    return Boolean((await this.statesFor(vendorId))[key]?.active);
  }

  /**
   * Refuses when the module is off for the kitchen. `audience` 'public'
   * (customers): the kitchen simply doesn't offer it (404); 'kitchen' (staff):
   * 403 naming the module, so the dashboard can say how to turn it on.
   */
  async assertActive(vendorId, key, { audience = 'kitchen' } = {}) {
    if (await this.isActive(vendorId, key)) return;
    const mod = catalogue.get(key);
    if (audience === 'public') throw ApiError.notFound(`This kitchen does not offer ${mod ? mod.label.toLowerCase() : 'this'}.`, 'MODULE_DISABLED');
    throw new ApiError(403, 'MODULE_DISABLED', `${mod ? mod.label : 'This module'} is turned off for this kitchen. A kitchen administrator can turn it on in Settings → Modules.`, { module: key });
  }

  /**
   * A Mongo filter on vendors' `_id` keeping only kitchens with `key` active,
   * for lists (e.g. Big Event kitchens) so paging and totals stay right.
   * Returns null when every kitchen may have it (nothing to filter).
   */
  async vendorIdFilter(key) {
    const mod = catalogue.get(key);
    if (!mod) return { $in: [] };
    const settings = await platform();
    if ((settings.unavailable || []).includes(key)) return { $in: [] };
    if (mod.default_on) {
      const off = await KitchenModuleState.find({ $or: [{ disabled: key }, { restricted: key }] }).select('vendor_id').lean();
      return off.length ? { $nin: off.map((s) => s.vendor_id) } : null;
    }
    const on = await KitchenModuleState.find({ enabled: key, restricted: { $ne: key } }).select('vendor_id').lean();
    return { $in: on.map((s) => s.vendor_id) };
  }

  async settingsFor(vendorId, key) {
    const state = await this.#state(vendorId);
    return settingsWithDefaults(key, state?.settings?.[key]);
  }

  #serialize(states, state) {
    return {
      modules: catalogue.MODULES.map((m) => ({
        key: m.key,
        label: m.label,
        description: m.description,
        areas: m.areas,
        requires: m.requires,
        default_on: m.default_on,
        ...states[m.key],
        settings: settingsWithDefaults(m.key, state?.settings?.[m.key]),
        has_settings: Boolean(SETTINGS[m.key]),
      })),
      core: catalogue.CORE,
      active: catalogue.KEYS.filter((k) => states[k].active),
    };
  }

  /** GET /vendor/modules: any signed-in kitchen session (the dashboard needs it to build its menu). */
  async listForKitchen(kitchen) {
    const [state, settings] = await Promise.all([this.#state(kitchen.vendorId), platform()]);
    return this.#serialize(resolve(state, settings), state);
  }

  /** PUT /vendor/modules/:key — kitchen administrators: { enabled?, settings? }. */
  async updateForKitchen(kitchen, key, body = {}) {
    if (!catalogue.get(key)) throw ApiError.notFound('There is no such module.', 'MODULE_UNKNOWN');
    const [state, settings] = await Promise.all([this.#state(kitchen.vendorId), platform()]);
    const states = resolve(state, settings);
    const update = {};
    const label = catalogue.get(key).label;
    let action = null;
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw ApiError.badRequest('enabled must be true or false.', { enabled: 'expected true or false' });
      if (body.enabled !== states[key].active) {
        // A grocery shop sells through its store: it can't switch it off.
        if (key === 'store' && body.enabled === false) {
          const { Vendor } = require('../../models');
          const { serviceOf } = require('../../config/vendorTypes');
          const vendor = await Vendor.findById(kitchen.vendorId).select('vendor_type').lean();
          if (vendor && serviceOf(vendor.vendor_type) === 'grocery') {
            throw ApiError.conflict('A grocery shop sells through its store, so the store stays on.', 'MODULE_REQUIRED');
          }
        }
        const refusal = checkChange(states, key, body.enabled);
        if (refusal) throw new ApiError(409, refusal.code, refusal.message, refusal.details);
        action = body.enabled ? 'on' : 'off';
        update.$addToSet = { [body.enabled ? 'enabled' : 'disabled']: key };
        update.$pull = { [body.enabled ? 'disabled' : 'enabled']: key };
        update.$push = { history: { key, action, by: kitchen.actor, at: new Date() } };
      }
    }
    if (body.settings !== undefined) {
      const parsed = parseSettings(key, body.settings);
      update.$set = Object.fromEntries(Object.entries(parsed).map(([name, value]) => [`settings.${key}.${name}`, value]));
    }
    if (update.$addToSet || update.$set) {
      await KitchenModuleState.updateOne({ vendor_id: kitchen.vendorId }, update, { upsert: true });
      await activity.record(kitchen, {
        action: action ? `module.${action}` : 'module.settings',
        target_type: 'module',
        target_id: key,
        summary: action ? `Turned ${label} ${action}` : `Changed ${label} settings`,
        details: { key, ...(update.$set ? { settings: body.settings } : {}) },
      });
      // Turning a module on gives the kitchen its starting roles (Store Manager, Programmes Manager...).
      if (action === 'on') await require('./staffService').roleService.ensureModuleRoles(kitchen.vendorId, kitchen.service).catch((error) => console.error('[modules] roles:', error.message));
    }
    return this.listForKitchen(kitchen);
  }

  /* ------------------------------------------------------------ platform administrators */

  async adminOverview() {
    const [settings, states, vendorCount] = await Promise.all([
      platform(),
      KitchenModuleState.find({}).select('vendor_id enabled disabled restricted').lean(),
      Vendor.countDocuments({}),
    ]);
    const unavailable = new Set(settings.unavailable || []);
    // Kitchens with no saved state follow the defaults.
    const withState = states.length;
    return {
      kitchens: vendorCount,
      modules: catalogue.MODULES.map((m) => {
        let active = 0;
        let restricted = 0;
        for (const s of states) {
          const r = resolve(s, settings)[m.key];
          if (r.active) active += 1;
          if ((s.restricted || []).includes(m.key)) restricted += 1;
        }
        if (m.default_on && !unavailable.has(m.key)) active += Math.max(0, vendorCount - withState);
        return { key: m.key, label: m.label, description: m.description, requires: m.requires, default_on: m.default_on, available: !unavailable.has(m.key), kitchens_using: active, kitchens_restricted: restricted };
      }),
    };
  }

  async setPlatformAvailability(admin, key, available) {
    if (!catalogue.get(key)) throw ApiError.notFound('There is no such module.', 'MODULE_UNKNOWN');
    if (typeof available !== 'boolean') throw ApiError.badRequest('available must be true or false.', { available: 'expected true or false' });
    await PlatformModuleSettings.updateOne(
      { key: 'platform' },
      { [available ? '$pull' : '$addToSet']: { unavailable: key }, $set: { updated_by: String(admin?._id || '') } },
      { upsert: true }
    );
    return this.adminOverview();
  }

  async forVendor(vendorId) {
    if (!isObjectId(vendorId)) throw ApiError.notFound('Vendor not found.', 'VENDOR_NOT_FOUND');
    const vendor = await Vendor.findById(vendorId).select('name').lean();
    if (!vendor) throw ApiError.notFound('Vendor not found.', 'VENDOR_NOT_FOUND');
    const [state, settings] = await Promise.all([this.#state(vendorId), platform()]);
    const states = resolve(state, settings);
    return {
      vendor: { id: String(vendor._id), name: vendor.name },
      ...this.#serialize(states, state),
      restricted: state?.restricted || [],
      history: (state?.history || []).slice(-50).reverse(),
    };
  }

  /** PUT /admin/modules/vendors/:vendorId/:key { allowed } — restrict or allow one module for one kitchen. */
  async setForVendor(admin, vendorId, key, allowed) {
    if (!catalogue.get(key)) throw ApiError.notFound('There is no such module.', 'MODULE_UNKNOWN');
    if (typeof allowed !== 'boolean') throw ApiError.badRequest('allowed must be true or false.', { allowed: 'expected true or false' });
    const current = await this.forVendor(vendorId);
    if (!allowed) {
      // Restricting a module others depend on would switch them off silently.
      const states = Object.fromEntries(current.modules.map((m) => [m.key, m]));
      const refusal = checkChange(states, key, false);
      if (refusal && refusal.code === 'MODULE_IN_USE') throw new ApiError(409, refusal.code, refusal.message, refusal.details);
    }
    await KitchenModuleState.updateOne(
      { vendor_id: vendorId },
      {
        [allowed ? '$pull' : '$addToSet']: { restricted: key },
        $push: { history: { key, action: allowed ? 'allowed' : 'restricted', by: { type: 'admin', id: String(admin?._id || ''), name: admin?.name || 'KitchenLink' }, at: new Date() } },
      },
      { upsert: true }
    );
    return this.forVendor(vendorId);
  }
}

module.exports = new ModuleService();
Object.assign(module.exports, { resolve, checkChange, SETTINGS, settingsWithDefaults });
