// Nearby Services menus (Dec 26, NEARBY_SERVICES_MENU.md):
// - categories and default service templates come from the catalogue;
// - a provider adds templates to their own menu (a draft first), customises
//   prices, publishes; the menu can be switched off;
// - the server prices every selection (live preview, and again at booking);
//   totals from clients are ignored; a booking keeps a snapshot;
// - several services in one booking, a team that works in parallel, a buffer;
// - super admins manage categories, templates and switches, and review
//   services providers made themselves.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let adminToken;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const ALL_WEEK = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '06:00', close: '22:00' }));
const tomorrow = () => new Date(Date.now() + 2 * 3600000 + 86400000).toISOString().slice(0, 10);
const PLACE = { label: 'Remera, KG 11 Ave', lat: -1.95, lng: 30.11 };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function templateId(token, category, name) {
  const { templates } = ok(await h.api('GET', `/neighbour/services/templates?category=${category}`, { token }));
  const t = templates.find((x) => x.name === name);
  assert.ok(t, `${name} is a ${category} template`);
  return t;
}

async function slots(token, serviceId, query = '') {
  return ok(await h.api('GET', `/neighbour/services/${serviceId}/slots?date=${tomorrow()}${query}`, { token })).slots;
}

before(async () => {
  await h.start();
  const models = require('../../src/models');
  const { hashPassword } = require('../../src/utils/password');
  const email = `menu-admin-${process.pid}@kitchenlink.test`;
  await models.Admin.create({ name: 'Menu Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role: 'super_admin', status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

test('the catalogue: six categories with their default services, each fully configured', async () => {
  const a = await h.createCustomer('Catalogue Viewer');
  const { categories } = ok(await h.api('GET', '/neighbour/services/categories', { token: a.token }));
  assert.deepEqual(categories.map((c) => c.key), ['barbershop', 'beauty_salon', 'laundry', 'car_wash', 'home_cleaning', 'spa_massage']);
  assert.ok(categories.every((c) => c.templates_count >= 4), 'each category has its default services');
  const detailing = await templateId(a.token, 'car_wash', 'Full detailing');
  assert.equal(detailing.pricing.model, 'VARIANT');
  assert.deepEqual(detailing.option_groups[0].options.map((o) => o.name), ['Motorbike', 'Saloon car', 'SUV / 4x4', 'Minibus / van']);
  assert.equal(detailing.price_label, 'From RWF 8,000');
  const office = await templateId(a.token, 'home_cleaning', 'Office cleaning');
  assert.equal(office.pricing.model, 'QUOTATION');
  assert.ok(office.requirements.some((r) => r.kind === 'choice'));
  const massage = await templateId(a.token, 'spa_massage', 'Full body massage');
  assert.equal(massage.pricing.model, 'DURATION');
  const washing = await templateId(a.token, 'laundry', 'Washing');
  assert.equal(washing.price_label, 'RWF 1,000 per kg');
});

test('a provider adds a template as a draft, customises it, publishes it; customers see the price the server works out', async () => {
  const p = await h.createCustomer('Wash Provider');
  const c = await h.createCustomer('Wash Customer');
  const basic = await templateId(p.token, 'car_wash', 'Basic wash');
  // No earlier service: where and when must be given.
  assert.equal((await h.api('POST', '/neighbour/services/from-template', { token: p.token, body: { template_id: basic.id } })).status, 400);
  const added = ok(await h.api('POST', '/neighbour/services/from-template', { token: p.token, body: { template_id: basic.id, location: PLACE, hours: ALL_WEEK } }), 201).service;
  assert.equal(added.status, 'draft');
  assert.equal(added.template_key, 'car_wash.basic');
  assert.equal(added.option_groups[0].id, basic.option_groups[0].id, 'the template\'s ids are kept');
  const listed = (q) => h.api('GET', `/neighbour/services?category=car_wash${q || ''}`, { token: c.token }).then((r) => ok(r).services);
  assert.ok(!(await listed()).some((s) => s.id === added.id), 'drafts are not listed');

  // Customise: the saloon price, then publish.
  const groups = added.option_groups.map((g) => ({ ...g, options: g.options.map((o) => (o.name === 'Saloon car' ? { ...o, price_rwf: 3500 } : o)) }));
  const live = ok(await h.api('PUT', `/neighbour/services/${added.id}`, { token: p.token, body: { option_groups: groups, status: 'active', image_base64: PNG } })).service;
  assert.equal(live.status, 'active');
  assert.match(live.image_url, /\/uploads\//);
  assert.equal(live.price_label, 'From RWF 1,500');
  assert.ok((await listed()).some((s) => s.id === added.id && s.price_label === 'From RWF 1,500'));

  // The live price: what is missing, then the total.
  const group = live.option_groups[0];
  const saloon = group.options.find((o) => o.name === 'Saloon car');
  const shine = live.add_ons.find((a) => a.name === 'Tyre shine');
  const empty = ok(await h.api('POST', `/neighbour/services/${live.id}/price`, { token: c.token, body: {} }));
  assert.equal(empty.ready, false);
  assert.equal(empty.missing[0].field, `options.${group.id}`);
  const priced = ok(await h.api('POST', `/neighbour/services/${live.id}/price`, { token: c.token, body: { selection: { options: { [group.id]: saloon.id }, add_ons: [shine.id] } } }));
  assert.equal(priced.total_rwf, 4000);
  assert.equal(priced.ready, true);

  // Booked with a made-up total: the server's price is what counts, and the booking keeps a snapshot.
  const slot = (await slots(c.token, live.id, `&duration_minutes=${priced.duration_minutes}`))[0];
  const booked = ok(await h.api('POST', `/neighbour/services/${live.id}/bookings`, {
    token: c.token,
    body: { starts_at: slot.starts_at, phone: '0788123456', selection: { options: { [group.id]: saloon.id }, add_ons: [shine.id] }, total_rwf: 100, price_rwf: 100 },
  }), 201).booking;
  assert.equal(booked.price_rwf, 4000);
  assert.equal(booked.items[0].lines.find((l) => l.kind === 'option').name, 'Saloon car');
  assert.equal(booked.status, 'confirmed');

  // A later price change never touches the booking.
  const dearer = live.option_groups.map((g) => ({ ...g, options: g.options.map((o) => ({ ...o, price_rwf: o.price_rwf + 1000 })) }));
  ok(await h.api('PUT', `/neighbour/services/${live.id}`, { token: p.token, body: { option_groups: dearer } }));
  const again = ok(await h.api('GET', `/neighbour/bookings/${booked.id}`, { token: c.token })).booking;
  assert.equal(again.price_rwf, 4000);
  assert.equal(again.items[0].lines.find((l) => l.kind === 'option').unit_price_rwf, 3500);

  // A required choice cannot be skipped when booking.
  const later = (await slots(c.token, live.id))[5];
  const missing = await h.api('POST', `/neighbour/services/${live.id}/bookings`, { token: c.token, body: { starts_at: later.starts_at, phone: '0788123456' } });
  assert.equal(missing.status, 400);
  assert.match(missing.body.error.message, /vehicle type/i);
});

test('several services in one booking, a team that works at the same time, and a break after each booking', async () => {
  const p = await h.createCustomer('Barber Team');
  const cut = ok(await h.api('POST', '/neighbour/services/from-template', { token: p.token, body: { template_id: (await templateId(p.token, 'barbershop', 'Haircut')).id, location: PLACE, hours: ALL_WEEK, status: 'active' } }), 201).service;
  const shave = ok(await h.api('POST', '/neighbour/services/from-template', { token: p.token, body: { template_id: (await templateId(p.token, 'barbershop', 'Shaving')).id, status: 'active' } }), 201).service;
  assert.equal(shave.location.label, PLACE.label, 'where and when come from the latest service');
  const menu = ok(await h.api('PUT', '/neighbour/services/menu', { token: p.token, body: { buffer_minutes: 10, team: [{ name: 'Jean' }, { name: 'Eric' }], title: 'Kimironko Cuts' } })).menu;
  assert.equal(menu.team.length, 2);
  assert.match(menu.team[0].id, /^tm_/);

  const style = cut.option_groups[0];
  const regular = style.options.find((o) => o.name === 'Regular cut');
  const selection = { options: { [style.id]: regular.id } };
  const body = { selection, more_services: [{ service_id: shave.id }] };
  const c1 = await h.createCustomer('Team Customer One');
  const preview = ok(await h.api('POST', `/neighbour/services/${cut.id}/price`, { token: c1.token, body }));
  assert.equal(preview.items.length, 2);
  assert.equal(preview.total_rwf, 2000 + 1500);
  assert.equal(preview.duration_minutes, 30 + 20);
  assert.equal(preview.buffer_minutes, 10);

  const free = await slots(c1.token, cut.id, `&duration_minutes=${preview.duration_minutes}`);
  const first = free.find((s) => s.team_member_ids.length === 2);
  const b1 = ok(await h.api('POST', `/neighbour/services/${cut.id}/bookings`, { token: c1.token, body: { ...body, starts_at: first.starts_at, phone: '0788123456', team_member_id: menu.team[0].id } }), 201).booking;
  assert.equal(b1.team_member.name, 'Jean');
  assert.equal(b1.service.name, 'Haircut + Shaving');
  assert.equal(b1.duration_minutes, 50);

  // Eric is still free at the same time; then nobody is.
  const c2 = await h.createCustomer('Team Customer Two');
  const b2 = ok(await h.api('POST', `/neighbour/services/${cut.id}/bookings`, { token: c2.token, body: { selection, starts_at: first.starts_at, phone: '0788123457' } }), 201).booking;
  assert.equal(b2.team_member.name, 'Eric');
  const c3 = await h.createCustomer('Team Customer Three');
  const taken = await h.api('POST', `/neighbour/services/${cut.id}/bookings`, { token: c3.token, body: { selection, starts_at: first.starts_at, phone: '0788123458' } });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.error.code, 'SLOT_TAKEN');

  // Jean's next free time is after 50 minutes plus the 10-minute break.
  const jean = await slots(c3.token, cut.id, `&team_member_id=${menu.team[0].id}`);
  const start = new Date(first.starts_at).getTime();
  const next = jean.map((s) => new Date(s.starts_at).getTime()).filter((t) => t >= start)[0];
  assert.ok(next >= start + 60 * 60000, 'the booking and the break are kept free');

  // Only the same provider's services go together.
  const other = await h.createCustomer('Other Provider');
  const elsewhere = ok(await h.api('POST', '/neighbour/services', { token: other.token, body: { category: 'barbershop', name: 'Cut', price_rwf: 2000, duration_minutes: 30, location: PLACE, hours: ALL_WEEK } }), 201).service;
  const mixed = await h.api('POST', `/neighbour/services/${cut.id}/price`, { token: c3.token, body: { selection, more_services: [{ service_id: elsewhere.id }] } });
  assert.equal(mixed.status, 400);
});

test('the provider\'s menu: customers see it in sections; switching it off hides every service', async () => {
  const p = await h.createCustomer('Menu Owner');
  const c = await h.createCustomer('Menu Viewer');
  const { menu: before } = ok(await h.api('GET', '/neighbour/services/menu', { token: p.token }));
  assert.equal(before.published, true);
  const s = ok(await h.api('POST', '/neighbour/services/from-template', { token: p.token, body: { template_id: (await templateId(p.token, 'spa_massage', 'Full body massage')).id, location: PLACE, hours: ALL_WEEK, status: 'active' } }), 201).service;
  assert.equal(s.duration_minutes, 60, 'the shortest length');
  const handle = before.handle;
  assert.ok(handle, 'the provider has a My Neighbour handle');
  const shown = ok(await h.api('GET', `/neighbour/services/providers/${handle}`, { token: c.token }));
  assert.equal(shown.sections[0].label, 'Spa & Massage');
  assert.equal(shown.sections[0].services[0].pricing.durations.length, 3);

  ok(await h.api('PUT', '/neighbour/services/menu', { token: p.token, body: { published: false } }));
  assert.equal((await h.api('GET', `/neighbour/services/providers/${handle}`, { token: c.token })).status, 404);
  assert.equal((await h.api('GET', `/neighbour/services/${s.id}`, { token: c.token })).status, 404);
  const list = ok(await h.api('GET', '/neighbour/services?category=spa_massage', { token: c.token })).services;
  assert.ok(!list.some((x) => x.id === s.id));
  ok(await h.api('GET', `/neighbour/services/providers/${handle}`, { token: p.token }), 200);
});

test('a quotation service is not booked like the others (its quotation flow comes next)', async () => {
  const p = await h.createCustomer('Office Cleaner');
  const c = await h.createCustomer('Office Manager');
  const s = ok(await h.api('POST', '/neighbour/services/from-template', { token: p.token, body: { template_id: (await templateId(p.token, 'home_cleaning', 'Office cleaning')).id, location: PLACE, hours: ALL_WEEK, status: 'active' } }), 201).service;
  assert.equal(s.price_label, 'Quotation (from RWF 30,000)');
  const preview = ok(await h.api('POST', `/neighbour/services/${s.id}/price`, { token: c.token, body: {} }));
  assert.equal(preview.price_status, 'quote');
  assert.equal(preview.ready, false);
  const slot = (await slots(c.token, s.id))[0];
  const res = await h.api('POST', `/neighbour/services/${s.id}/bookings`, { token: c.token, body: { starts_at: slot.starts_at, phone: '0788123456' } });
  assert.equal(res.status, 400, 'the questions must be answered');
});

test('price previews follow every change a customer makes: they are not limited like searches', async () => {
  const p = await h.createCustomer('Busy Barber');
  const c = await h.createCustomer('Choosy Customer');
  const s = ok(await h.api('POST', '/neighbour/services/from-template', { token: p.token, body: { template_id: (await templateId(p.token, 'barbershop', 'Haircut')).id, location: PLACE, hours: ALL_WEEK, status: 'active' } }), 201).service;
  const style = s.option_groups[0];
  // More than the 30 searches a minute a person may make (the limit previews used to share).
  for (let i = 0; i < 40; i += 1) {
    const option = style.options[i % style.options.length];
    const preview = ok(await h.api('POST', `/neighbour/services/${s.id}/price`, { token: c.token, body: { selection: { options: { [style.id]: option.id } } } }));
    assert.equal(preview.ready, true);
  }
  // Searching still has its own limit, untouched by the previews above.
  ok(await h.api('GET', '/neighbour/services?category=barbershop', { token: c.token }));
});

test('super admins manage the catalogue and review services providers made themselves', async () => {
  const p = await h.createCustomer('Tailor');
  const overview = ok(await h.api('GET', '/admin/neighbour/service-catalog', { token: adminToken }));
  assert.ok(overview.templates.length >= 25);
  assert.equal(overview.settings.custom_services, true);

  // A new category with its own template.
  const cat = ok(await h.api('POST', '/admin/neighbour/service-categories', { token: adminToken, body: { key: 'tailoring', name: 'Tailoring', pricing_models: ['FIXED', 'VARIANT', 'QUOTATION'] } }), 201).category;
  assert.equal(cat.allow_custom, true);
  assert.equal((await h.api('POST', '/admin/neighbour/service-categories', { token: adminToken, body: { key: 'tailoring', name: 'Again' } })).status, 409);
  const tpl = ok(await h.api('POST', '/admin/neighbour/service-templates', {
    token: adminToken,
    body: { category: 'tailoring', name: 'Trouser hemming', duration_minutes: 30, pricing: { model: 'FIXED', price_rwf: 2000 }, add_ons: [{ name: 'Same day', price_rwf: 1000 }] },
  }), 201).template;
  assert.equal(tpl.key, 'tailoring.trouser_hemming');
  const edited = ok(await h.api('PUT', `/admin/neighbour/service-templates/${tpl.id}`, { token: adminToken, body: { pricing: { model: 'FIXED', price_rwf: 2500 } } })).template;
  assert.equal(edited.version, 2);
  assert.equal((await h.api('POST', '/admin/neighbour/service-templates', { token: adminToken, body: { category: 'tailoring', name: 'Bad', duration_minutes: 30, pricing: { model: 'PER_UNIT' } } })).status, 400);
  const cats = ok(await h.api('GET', '/neighbour/services/categories', { token: p.token })).categories;
  assert.ok(cats.some((c) => c.key === 'tailoring' && c.suggestions.includes('Trouser hemming')));
  // The category's pricing models are enforced.
  const notAllowed = await h.api('POST', '/neighbour/services', { token: p.token, body: { category: 'tailoring', name: 'Alterations', duration_minutes: 30, pricing: { model: 'DURATION', durations: [{ minutes: 30, price_rwf: 2000 }] }, location: PLACE } });
  assert.equal(notAllowed.status, 400);

  // A custom service: reviewed, paused with a reason the provider cannot override.
  const mine = ok(await h.api('POST', '/neighbour/services', { token: p.token, body: { category: 'tailoring', name: 'Wedding dress fitting', price_rwf: 20000, duration_minutes: 60, location: PLACE } }), 201).service;
  assert.equal(mine.review.status, 'pending');
  const queue = ok(await h.api('GET', '/admin/neighbour/custom-services?review=pending', { token: adminToken })).services;
  assert.ok(queue.some((s) => s.id === mine.id));
  assert.equal((await h.api('POST', `/admin/neighbour/custom-services/${mine.id}/review`, { token: adminToken, body: { decision: 'pause' } })).status, 400, 'a reason is needed');
  const paused = ok(await h.api('POST', `/admin/neighbour/custom-services/${mine.id}/review`, { token: adminToken, body: { decision: 'pause', note: 'Add real photos of your work' } })).service;
  assert.equal(paused.status, 'paused');
  const back = await h.api('PUT', `/neighbour/services/${mine.id}`, { token: p.token, body: { status: 'active' } });
  assert.equal(back.status, 403);
  assert.equal(back.body.error.code, 'SERVICE_PAUSED_BY_ADMIN');

  // Switches: no custom services, and no new categories from providers.
  ok(await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { custom_services: false } }));
  const closed = await h.api('POST', '/neighbour/services', { token: p.token, body: { category: 'barbershop', name: 'Cut', price_rwf: 2000, duration_minutes: 30, location: PLACE } });
  assert.equal(closed.status, 403);
  assert.equal(closed.body.error.code, 'CUSTOM_SERVICES_CLOSED');
  ok(await h.api('POST', '/neighbour/services/from-template', { token: p.token, body: { template_id: tpl.id, location: PLACE } }), 201);
  ok(await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { custom_services: true } }));

  // A category switched off disappears for providers and customers.
  ok(await h.api('PUT', '/admin/neighbour/service-categories/tailoring', { token: adminToken, body: { active: false } }));
  const after = ok(await h.api('GET', '/neighbour/services/categories', { token: p.token })).categories;
  assert.ok(!after.some((c) => c.key === 'tailoring'));
  assert.equal((await h.api('GET', '/neighbour/services?category=tailoring', { token: p.token })).status, 400);
});

test('the simple service form: each category\'s words, and types that each keep their own time and price', async () => {
  const p = await h.createCustomer('Simple Form Provider');
  const c = await h.createCustomer('Simple Form Customer');
  const res = ok(await h.api('GET', '/neighbour/services/categories', { token: p.token }));
  const wash = res.categories.find((x) => x.key === 'car_wash');
  assert.equal(wash.form_words.types, 'vehicle types');
  assert.equal(wash.form_words.type_name, 'e.g. Saloon car, SUV');
  assert.equal(res.categories.find((x) => x.key === 'barbershop').form_words.service_name, 'e.g. Haircut');
  assert.ok(res.categories.every((x) => ['service_name', 'types', 'type_group', 'type_name', 'extra_name', 'description'].every((k) => x.form_words[k])));
  assert.equal(res.other_form_words.types, 'types', 'a category of the provider\'s own gets the plain words');

  // What the form sends for types: 30 min / RWF 2,000 and 50 min / RWF 4,500 (shortest as the base, the rest added).
  const created = ok(await h.api('POST', '/neighbour/services', {
    token: p.token,
    body: {
      category: 'car_wash', name: 'Hand wash', location: PLACE, hours: ALL_WEEK, status: 'active',
      duration_minutes: 30,
      pricing: { model: 'VARIANT', price_rwf: 0 },
      option_groups: [{ name: 'Vehicle type', kind: 'single', required: true, options: [{ name: 'Saloon car', price_rwf: 2000, duration_minutes: 0 }, { name: 'SUV', price_rwf: 4500, duration_minutes: 20 }] }],
      add_ons: [{ name: 'Engine wash', price_rwf: 1500, duration_minutes: 0, max_quantity: 1 }],
    },
  }), 201).service;
  assert.equal(created.price_label, 'From RWF 2,000');
  const g = created.option_groups[0];
  const suv = g.options.find((o) => o.name === 'SUV');
  const priced = ok(await h.api('POST', `/neighbour/services/${created.id}/price`, { token: c.token, body: { selection: { options: { [g.id]: suv.id }, add_ons: [created.add_ons[0].id] } } }));
  assert.equal(priced.total_rwf, 6000);
  assert.equal(priced.duration_minutes, 50);

  // Without types: one price and one time.
  const plain = ok(await h.api('POST', '/neighbour/services', { token: p.token, body: { category: 'car_wash', name: 'Quick rinse', location: PLACE, hours: ALL_WEEK, status: 'active', duration_minutes: 20, pricing: { model: 'FIXED', price_rwf: 1500 }, option_groups: [], add_ons: [] } }), 201).service;
  assert.equal(plain.price_label, 'RWF 1,500');
});

test('several services from the list become one service: each is a type with its own time and price', async () => {
  const p = await h.createCustomer('Combo Provider');
  const c = await h.createCustomer('Combo Customer');
  const basic = await templateId(p.token, 'car_wash', 'Basic wash');
  const premium = await templateId(p.token, 'car_wash', 'Premium wash');
  const interior = await templateId(p.token, 'car_wash', 'Interior cleaning');
  const haircut = await templateId(p.token, 'barbershop', 'Haircut');
  const add = (body) => h.api('POST', '/neighbour/services/from-template', { token: p.token, body: { location: PLACE, hours: ALL_WEEK, ...body } });
  assert.equal((await add({ template_ids: [basic.id] })).status, 400, 'two or more');
  assert.equal((await add({ template_ids: [basic.id, haircut.id] })).status, 400, 'one category');

  const made = ok(await add({ template_ids: [basic.id, premium.id, interior.id], status: 'active' }), 201).service;
  assert.equal(made.name, 'Car Wash');
  assert.equal(made.category, 'car_wash');
  assert.equal(made.pricing.model, 'VARIANT');
  const g = made.option_groups[0];
  assert.equal(made.option_groups.length, 1);
  assert.equal(g.required, true);
  assert.deepEqual(g.options.map((o) => [o.name, o.price_rwf, made.duration_minutes + o.duration_minutes]), [
    ['Basic wash', basic.from_price_rwf, basic.duration_minutes],
    ['Premium wash', premium.from_price_rwf, premium.duration_minutes],
    ['Interior cleaning', interior.from_price_rwf, interior.duration_minutes],
  ]);
  const extraNames = made.add_ons.map((a) => a.name.toLowerCase());
  assert.equal(new Set(extraNames).size, extraNames.length, 'extras merged by name');
  const premiumOption = g.options.find((o) => o.name === 'Premium wash');
  const priced = ok(await h.api('POST', `/neighbour/services/${made.id}/price`, { token: c.token, body: { selection: { options: { [g.id]: premiumOption.id } } } }));
  assert.equal(priced.total_rwf, premium.from_price_rwf);
  assert.equal(priced.duration_minutes, premium.duration_minutes);

  // What the provider changed in the form is what is saved.
  const own = ok(await add({
    template_ids: [basic.id, premium.id], name: 'Kimironko car wash', duration_minutes: 30,
    pricing: { model: 'VARIANT', price_rwf: 0 },
    option_groups: [{ name: 'Service', kind: 'single', required: true, options: [{ name: 'Basic wash', price_rwf: 2000, duration_minutes: 0 }, { name: 'Premium wash', price_rwf: 6000, duration_minutes: 30 }] }],
    add_ons: [],
  }), 201).service;
  assert.equal(own.name, 'Kimironko car wash');
  assert.equal(own.price_label, 'From RWF 2,000');
  assert.equal(own.template_key, 'car_wash.basic');
});
