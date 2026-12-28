/**
 * NEARBY SERVICES: the starting categories and their default service
 * templates (NEARBY_SERVICES_MENU.md). Loaded once into the database by
 * serviceCatalogService.ensureSeed (only what is missing, by key); super
 * admins own them after that. Prices are suggestions in RWF: every provider
 * sets their own when they add a template to their menu.
 *
 * Preferences the spec lists per category (barber, therapist) are the
 * provider's team, chosen at booking, not template options.
 */

const opt = (name, price_rwf = 0, duration_minutes = 0) => ({ name, price_rwf, duration_minutes });
const one = (name, options, extra = {}) => ({ name, kind: 'single', required: true, options, ...extra });
const extra = (name, price_rwf, duration_minutes = 0, max_quantity = 1) => ({ name, price_rwf, duration_minutes, max_quantity });

const VEHICLE = (prices) => one('Vehicle type', [
  opt('Motorbike', prices[0]),
  opt('Saloon car', prices[1]),
  opt('SUV / 4x4', prices[2], 10),
  opt('Minibus / van', prices[3], 20),
]);
const PROPERTY = one('Property type', [opt('Apartment'), opt('House', 5000, 30), opt('Villa', 15000, 60), opt('Office', 5000, 30)]);
const BEDROOMS = { name: 'Bedrooms', unit: 'room', price_rwf: 3000, included: 1, min: 1, max: 10, minutes_per_unit: 30 };
const BATHROOMS = { name: 'Bathrooms', unit: 'room', price_rwf: 2000, included: 1, min: 1, max: 8, minutes_per_unit: 20 };
const CLEANING_EXTRAS = [extra('Inside the fridge', 3000, 20), extra('Inside the oven', 3000, 20), extra('Inside windows', 5000, 40), extra('Balcony', 2000, 15)];
const NOTES = { label: 'Anything the provider should know?', kind: 'text', required: false };

const CATEGORIES = [
  { key: 'barbershop', name: 'Barbershop', icon: 'content_cut', sort: 10 },
  { key: 'beauty_salon', name: 'Beauty & Salon', icon: 'face_retouching_natural', sort: 20 },
  { key: 'laundry', name: 'Laundry Services', icon: 'local_laundry_service', sort: 30 },
  { key: 'car_wash', name: 'Car Wash', icon: 'local_car_wash', sort: 40 },
  { key: 'home_cleaning', name: 'Home Cleaning', icon: 'cleaning_services', sort: 50 },
  { key: 'spa_massage', name: 'Spa & Massage', icon: 'spa', sort: 60 },
];

const TEMPLATES = [
  // ---------------------------------------------------------------- Barbershop
  {
    key: 'barbershop.haircut', category_key: 'barbershop', name: 'Haircut', sort: 10, duration_minutes: 30,
    description: 'Choose the style you want.',
    pricing: { model: 'VARIANT', price_rwf: 0 },
    option_groups: [one('Style', [opt('Regular cut', 2000), opt('Fade', 3000, 10), opt('Kids cut', 1500), opt('Clean head shave', 2000)])],
    add_ons: [extra('Hair wash', 500, 10), extra('Beard trim', 1000, 10), extra('Hot towel', 500, 5)],
  },
  {
    key: 'barbershop.shaving', category_key: 'barbershop', name: 'Shaving', sort: 20, duration_minutes: 20,
    pricing: { model: 'FIXED', price_rwf: 1500 }, add_ons: [extra('Hot towel', 500, 5), extra('Aftershave balm', 500)],
  },
  {
    key: 'barbershop.beard_trim', category_key: 'barbershop', name: 'Beard trimming', sort: 30, duration_minutes: 15,
    pricing: { model: 'FIXED', price_rwf: 1000 }, add_ons: [extra('Beard line-up', 500, 5), extra('Beard oil', 500)],
  },
  {
    key: 'barbershop.hair_wash', category_key: 'barbershop', name: 'Hair washing', sort: 40, duration_minutes: 15,
    pricing: { model: 'FIXED', price_rwf: 1000 },
  },
  {
    key: 'barbershop.combo', category_key: 'barbershop', name: 'Haircut, beard and wash', sort: 50, duration_minutes: 50,
    description: 'The full grooming package.',
    pricing: { model: 'PACKAGE', price_rwf: 3500, includes: ['Haircut', 'Beard trim', 'Hair wash'] },
    add_ons: [extra('Hot towel', 500, 5)],
  },

  // ------------------------------------------------------------- Beauty & Salon
  {
    key: 'beauty_salon.hair_styling', category_key: 'beauty_salon', name: 'Hair styling', sort: 10, duration_minutes: 60,
    pricing: { model: 'VARIANT', price_rwf: 0 },
    option_groups: [
      one('Style', [opt('Blow-dry', 5000), opt('Braids', 15000, 180), opt('Twists', 12000, 150), opt('Weave install', 20000, 120)]),
      one('Hair length', [opt('Short'), opt('Medium', 2000, 30), opt('Long', 4000, 60)]),
    ],
    add_ons: [extra('Hair treatment', 5000, 20), extra('Hair wash', 1000, 15)],
  },
  {
    key: 'beauty_salon.manicure', category_key: 'beauty_salon', name: 'Manicure', sort: 20, duration_minutes: 40,
    pricing: { model: 'VARIANT', price_rwf: 0 },
    option_groups: [one('Type', [opt('Classic', 4000), opt('Gel', 8000, 15)])],
    add_ons: [extra('Nail art', 2000, 15), extra('Polish removal', 1000, 10)],
  },
  {
    key: 'beauty_salon.pedicure', category_key: 'beauty_salon', name: 'Pedicure', sort: 30, duration_minutes: 50,
    pricing: { model: 'VARIANT', price_rwf: 0 },
    option_groups: [one('Type', [opt('Classic', 5000), opt('Spa pedicure', 9000, 15), opt('Gel', 9000, 15)])],
    add_ons: [extra('Foot scrub', 2000, 10), extra('Nail art', 2000, 15)],
  },
  {
    key: 'beauty_salon.makeup', category_key: 'beauty_salon', name: 'Makeup', sort: 40, duration_minutes: 45,
    pricing: { model: 'VARIANT', price_rwf: 0 },
    option_groups: [one('Occasion', [opt('Everyday', 8000), opt('Event', 15000, 15), opt('Bridal', 40000, 60)])],
    add_ons: [extra('False lashes', 3000, 10), extra('Trial session', 10000, 45)],
  },
  {
    key: 'beauty_salon.nail_extensions', category_key: 'beauty_salon', name: 'Nail extensions', sort: 50, duration_minutes: 75,
    pricing: { model: 'VARIANT', price_rwf: 0 },
    option_groups: [one('Type', [opt('Acrylic', 12000), opt('Gel', 15000)]), one('Length', [opt('Short'), opt('Long', 2000, 15)])],
    add_ons: [extra('Nail art', 2000, 15)],
  },
  {
    key: 'beauty_salon.hair_treatment', category_key: 'beauty_salon', name: 'Hair treatment', sort: 60, duration_minutes: 45,
    pricing: { model: 'VARIANT', price_rwf: 0 },
    option_groups: [one('Treatment', [opt('Deep conditioning', 6000), opt('Protein treatment', 10000, 15), opt('Relaxer', 12000, 30)])],
  },

  // ------------------------------------------------------------------ Laundry
  {
    key: 'laundry.washing', category_key: 'laundry', name: 'Washing', sort: 10, duration_minutes: 30,
    description: 'Washed and dried, priced by weight.',
    pricing: { model: 'PER_UNIT', price_rwf: 1000, unit: 'kg', unit_label: 'kg', min_quantity: 1, max_quantity: 30, minimum_charge_rwf: 3000 },
    add_ons: [extra('Folding', 1000, 10), extra('Fabric softener', 500)],
    requirements: [{ label: 'Anything delicate or that needs care?', kind: 'text', required: false }],
  },
  {
    key: 'laundry.ironing', category_key: 'laundry', name: 'Ironing', sort: 20, duration_minutes: 15,
    pricing: { model: 'PER_UNIT', price_rwf: 300, unit: 'item', unit_label: 'item', min_quantity: 1, max_quantity: 100, minutes_per_unit: 5 },
  },
  {
    key: 'laundry.dry_cleaning', category_key: 'laundry', name: 'Dry cleaning', sort: 30, duration_minutes: 15,
    description: 'Priced per garment.',
    pricing: { model: 'VARIANT', price_rwf: 0, minimum_charge_rwf: 2000 },
    quantities: [
      { name: 'Suit (2 pieces)', unit: 'item', price_rwf: 5000, max: 10 },
      { name: 'Dress', unit: 'item', price_rwf: 4000, max: 10 },
      { name: 'Coat / jacket', unit: 'item', price_rwf: 4500, max: 10 },
      { name: 'Shirt or blouse', unit: 'item', price_rwf: 1500, max: 30 },
      { name: 'Trousers or skirt', unit: 'item', price_rwf: 2000, max: 20 },
    ],
  },
  {
    key: 'laundry.collection', category_key: 'laundry', name: 'Clothes collection', sort: 40, duration_minutes: 30,
    description: 'We collect your clothes and bring them back clean.',
    pricing: { model: 'FIXED', price_rwf: 1500 },
    option_groups: [one('Back to you', [opt('Within 48 hours'), opt('Same day', 2000)])],
    requirements: [{ label: 'Where do we collect from?', kind: 'text', required: true }],
  },
  {
    key: 'laundry.folding', category_key: 'laundry', name: 'Folding', sort: 50, duration_minutes: 15,
    pricing: { model: 'PER_UNIT', price_rwf: 300, unit: 'kg', unit_label: 'kg', min_quantity: 1, max_quantity: 30 },
  },

  // ----------------------------------------------------------------- Car Wash
  {
    key: 'car_wash.basic', category_key: 'car_wash', name: 'Basic wash', sort: 10, duration_minutes: 30,
    description: 'Outside wash and dry.',
    pricing: { model: 'VARIANT', price_rwf: 0 }, option_groups: [VEHICLE([1500, 3000, 4000, 6000])],
    add_ons: [extra('Tyre shine', 500, 5), extra('Air freshener', 500)],
  },
  {
    key: 'car_wash.premium', category_key: 'car_wash', name: 'Premium wash', sort: 20, duration_minutes: 60,
    description: 'Outside wash, wax and a quick vacuum.',
    pricing: { model: 'VARIANT', price_rwf: 0 }, option_groups: [VEHICLE([2500, 5000, 7000, 10000])],
    add_ons: [extra('Engine wash', 3000, 20), extra('Tyre shine', 500, 5)],
  },
  {
    key: 'car_wash.interior', category_key: 'car_wash', name: 'Interior cleaning', sort: 30, duration_minutes: 60,
    pricing: { model: 'VARIANT', price_rwf: 0 }, option_groups: [VEHICLE([1500, 5000, 7000, 10000])],
    add_ons: [extra('Seat shampoo', 5000, 30), extra('Leather treatment', 4000, 20)],
  },
  {
    key: 'car_wash.detailing', category_key: 'car_wash', name: 'Full detailing', sort: 40, duration_minutes: 180,
    description: 'Inside and out, polished.',
    pricing: { model: 'VARIANT', price_rwf: 0 }, option_groups: [VEHICLE([8000, 20000, 30000, 45000])],
    add_ons: [extra('Engine wash', 3000, 20), extra('Headlight restoration', 5000, 30), extra('Ceramic coating', 40000, 120)],
  },
  {
    key: 'car_wash.wash_and_interior', category_key: 'car_wash', name: 'Wash and interior package', sort: 50, duration_minutes: 75,
    pricing: { model: 'PACKAGE', price_rwf: 8000, includes: ['Basic wash', 'Interior vacuum', 'Tyre shine'] },
    add_ons: [extra('Engine wash', 3000, 20)],
  },

  // ------------------------------------------------------------ Home Cleaning
  {
    key: 'home_cleaning.house', category_key: 'home_cleaning', name: 'House cleaning', sort: 10, duration_minutes: 120,
    description: 'Regular cleaning of the whole home. The final price is confirmed on site.',
    pricing: { model: 'STARTING_FROM', price_rwf: 15000 },
    option_groups: [PROPERTY], quantities: [BEDROOMS, BATHROOMS], add_ons: CLEANING_EXTRAS, requirements: [NOTES],
  },
  {
    key: 'home_cleaning.office', category_key: 'home_cleaning', name: 'Office cleaning', sort: 20, duration_minutes: 180,
    description: 'Tell us about the office and get a quotation.',
    pricing: { model: 'QUOTATION', price_from_rwf: 30000 },
    requirements: [
      { label: 'Office size (square metres)', kind: 'number', required: true },
      { label: 'Number of rooms', kind: 'number', required: true },
      { label: 'How often?', kind: 'choice', choices: ['Once', 'Every week', 'Every day'], required: true },
      NOTES,
    ],
  },
  {
    key: 'home_cleaning.deep', category_key: 'home_cleaning', name: 'Deep cleaning', sort: 30, duration_minutes: 240,
    description: 'Top to bottom, inside cupboards and appliances. The final price is confirmed on site.',
    pricing: { model: 'STARTING_FROM', price_rwf: 30000 },
    option_groups: [PROPERTY], quantities: [{ ...BEDROOMS, price_rwf: 5000, minutes_per_unit: 45 }, { ...BATHROOMS, price_rwf: 4000, minutes_per_unit: 30 }],
    add_ons: CLEANING_EXTRAS, requirements: [NOTES],
  },
  {
    key: 'home_cleaning.kitchen', category_key: 'home_cleaning', name: 'Kitchen cleaning', sort: 40, duration_minutes: 90,
    pricing: { model: 'FIXED', price_rwf: 8000 },
    add_ons: [extra('Inside the fridge', 3000, 20), extra('Inside the oven', 3000, 20), extra('Cupboards inside', 3000, 30)],
  },
  {
    key: 'home_cleaning.bathroom', category_key: 'home_cleaning', name: 'Bathroom cleaning', sort: 50, duration_minutes: 15,
    pricing: { model: 'PER_UNIT', price_rwf: 5000, unit: 'room', unit_label: 'bathroom', min_quantity: 1, max_quantity: 6, minutes_per_unit: 45 },
    add_ons: [extra('Descaling', 2000, 15)],
  },

  // ------------------------------------------------------------ Spa & Massage
  {
    key: 'spa_massage.full_body', category_key: 'spa_massage', name: 'Full body massage', sort: 10, duration_minutes: 60,
    pricing: { model: 'DURATION', durations: [{ minutes: 60, price_rwf: 20000 }, { minutes: 90, price_rwf: 28000 }, { minutes: 120, price_rwf: 35000 }] },
    option_groups: [one('Massage type', [opt('Swedish'), opt('Deep tissue', 3000), opt('Hot stone', 5000), opt('Aromatherapy', 3000)])],
    add_ons: [extra('Scalp massage', 3000, 15), extra('Foot scrub', 4000, 15)],
  },
  {
    key: 'spa_massage.facial', category_key: 'spa_massage', name: 'Facial', sort: 20, duration_minutes: 60,
    pricing: { model: 'VARIANT', price_rwf: 0 },
    option_groups: [one('Treatment', [opt('Basic facial', 10000), opt('Deep cleansing', 15000, 15), opt('Anti-ageing', 20000, 15)])],
    add_ons: [extra('Eye treatment', 4000, 15), extra('Face mask', 3000, 10)],
  },
  {
    key: 'spa_massage.body_treatment', category_key: 'spa_massage', name: 'Body treatment', sort: 30, duration_minutes: 60,
    pricing: { model: 'VARIANT', price_rwf: 0 },
    option_groups: [one('Treatment', [opt('Body scrub', 15000), opt('Body wrap', 20000, 30), opt('Scrub and wrap', 30000, 60)])],
  },
  {
    key: 'spa_massage.massage_facial', category_key: 'spa_massage', name: 'Massage and facial', sort: 40, duration_minutes: 120,
    pricing: { model: 'PACKAGE', price_rwf: 30000, includes: ['60-minute massage', 'Basic facial'] },
    add_ons: [extra('Scalp massage', 3000, 15)],
  },
];

/**
 * The words a provider's service form uses for each category: the examples in
 * its fields and what its types are called. The form keeps four things: the
 * service, its types (each with its own time and price), extras and, without
 * types, one price and one time. Categories a super admin adds by one of
 * these keys get the same words; any other gets FORM_WORDS_DEFAULT.
 *   service_name: example service name
 *   types:        what the types are called, plural ("vehicle types")
 *   type_group:   the heading customers see over them ("Vehicle type")
 *   type_name:    example types
 *   extra_name:   example extras
 *   description:  example description
 */
const FORM_WORDS_DEFAULT = {
  service_name: 'e.g. Standard service',
  types: 'types',
  type_group: 'Type',
  type_name: 'e.g. Small, Large',
  extra_name: 'e.g. Something customers can add',
  description: 'What customers get',
};

const FORM_WORDS = {
  barbershop: { service_name: 'e.g. Haircut', types: 'styles', type_group: 'Style', type_name: 'e.g. Fade, Kids cut', extra_name: 'e.g. Beard trim, Hot towel', description: 'e.g. Clean cuts for all ages' },
  beauty_salon: { service_name: 'e.g. Manicure', types: 'styles', type_group: 'Style', type_name: 'e.g. Classic, Gel', extra_name: 'e.g. Nail art', description: 'e.g. Neat nails that last' },
  laundry: { service_name: 'e.g. Washing and ironing', types: 'clothes', type_group: 'Clothes', type_name: 'e.g. Shirt, Suit, Duvet', extra_name: 'e.g. Same-day service', description: 'e.g. Washed, ironed and folded' },
  car_wash: { service_name: 'e.g. Full car wash', types: 'vehicle types', type_group: 'Vehicle type', type_name: 'e.g. Saloon car, SUV', extra_name: 'e.g. Engine wash, Waxing', description: 'e.g. Outside and inside, by hand' },
  home_cleaning: { service_name: 'e.g. House cleaning', types: 'home sizes', type_group: 'Home size', type_name: 'e.g. Studio, 3-bedroom house', extra_name: 'e.g. Inside the fridge, Windows', description: 'e.g. Floors, kitchen and bathrooms' },
  spa_massage: { service_name: 'e.g. Full body massage', types: 'massage types', type_group: 'Massage type', type_name: 'e.g. Swedish, Deep tissue', extra_name: 'e.g. Hot stones, Scented oil', description: 'e.g. Relaxing massage in a quiet room' },
  tailoring: { service_name: 'e.g. Dress making', types: 'garments', type_group: 'Garment', type_name: 'e.g. Shirt, Dress, Suit', extra_name: 'e.g. Express finish, Lining', description: 'e.g. Made to your measurements' },
  plumbing: { service_name: 'e.g. Fix a leak', types: 'jobs', type_group: 'Job', type_name: 'e.g. Tap, Toilet, Water tank', extra_name: 'e.g. New parts, Evening visit', description: 'e.g. Leaks, taps and pipes fixed' },
  electrical: { service_name: 'e.g. Wiring repair', types: 'jobs', type_group: 'Job', type_name: 'e.g. Socket, Lights, Meter', extra_name: 'e.g. New switch, Evening visit', description: 'e.g. Safe repairs at home' },
  photography: { service_name: 'e.g. Photo shoot', types: 'shoot types', type_group: 'Shoot type', type_name: 'e.g. Portrait, Wedding, Event', extra_name: 'e.g. Printed photos, Extra hour', description: 'e.g. Edited photos within a week' },
  tutoring: { service_name: 'e.g. Maths lessons', types: 'levels', type_group: 'Level', type_name: 'e.g. Primary, Secondary', extra_name: 'e.g. Exam practice papers', description: 'e.g. One-to-one lessons at home' },
  phone_repair: { service_name: 'e.g. Screen replacement', types: 'phone models', type_group: 'Phone model', type_name: 'e.g. Samsung A15, iPhone 12', extra_name: 'e.g. Screen protector', description: 'e.g. Repaired the same day' },
};

const formWordsFor = (key) => ({ ...FORM_WORDS_DEFAULT, ...(FORM_WORDS[key] || {}) });

module.exports = { CATEGORIES, TEMPLATES, FORM_WORDS, FORM_WORDS_DEFAULT, formWordsFor };
