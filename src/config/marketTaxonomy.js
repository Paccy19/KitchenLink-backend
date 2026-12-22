/**
 * MARKETPLACE starting taxonomy: loaded once into an empty database
 * (marketCatalogService.ensureSeed). After that administrators own it and
 * change it from the admin panel; this file is never read again.
 *
 * Templates: `t` lists [attribute slug, role, required] on a category;
 * children inherit them (and may override or switch one off).
 */

const COLOURS = [
  ['Black', '#111111'], ['White', '#ffffff'], ['Grey', '#8a8a8a'], ['Silver', '#c0c0c0'], ['Gold', '#d4af37'],
  ['Blue', '#1e5bd8'], ['Navy', '#1b2a4a'], ['Red', '#d32f2f'], ['Pink', '#e91e8c'], ['Purple', '#7b3fb5'],
  ['Green', '#2e7d32'], ['Yellow', '#f4c20d'], ['Orange', '#f57c00'], ['Brown', '#6d4c41'], ['Beige', '#d9c7a7'],
  ['Multicolour', ''],
];

const ATTRIBUTES = [
  { slug: 'brand', name: 'Brand', type: 'text', filterable: true, searchable: true },
  { slug: 'model', name: 'Model', type: 'text', searchable: true },
  { slug: 'colour', name: 'Colour', type: 'color', options: COLOURS.map(([value, hex]) => ({ value, hex })), filterable: true, variation_eligible: true },
  { slug: 'size', name: 'Size', type: 'select', options: ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL'].map((value) => ({ value })), filterable: true, variation_eligible: true },
  { slug: 'shoe-size', name: 'Shoe size', type: 'select', options: Array.from({ length: 29 }, (_, i) => ({ value: String(20 + i) })), filterable: true, variation_eligible: true },
  { slug: 'size-system', name: 'Size system', type: 'select', options: ['EU', 'UK', 'US'].map((value) => ({ value })), filterable: true },
  { slug: 'material', name: 'Material', type: 'text', filterable: true, searchable: true },
  { slug: 'weight', name: 'Weight', type: 'measurement', units: ['kg', 'g'], comparable: true },
  { slug: 'dimensions', name: 'Dimensions (W × H × D)', type: 'dimensions', units: ['cm', 'm', 'mm'], comparable: true },
  { slug: 'warranty', name: 'Warranty', type: 'measurement', units: ['months', 'years'], comparable: true },
  { slug: 'storage', name: 'Storage', type: 'select', options: ['16GB', '32GB', '64GB', '128GB', '256GB', '512GB', '1TB', '2TB'].map((value) => ({ value })), filterable: true, variation_eligible: true, comparable: true },
  { slug: 'ram', name: 'RAM', type: 'select', options: ['2GB', '3GB', '4GB', '6GB', '8GB', '12GB', '16GB', '32GB', '64GB'].map((value) => ({ value })), filterable: true, variation_eligible: true, comparable: true },
  { slug: 'processor', name: 'Processor', type: 'text', searchable: true, comparable: true },
  { slug: 'screen-size', name: 'Screen size', type: 'measurement', units: ['inches'], filterable: true, comparable: true },
  { slug: 'operating-system', name: 'Operating system', type: 'select', options: ['Android', 'iOS', 'Windows', 'macOS', 'Linux', 'ChromeOS', 'HarmonyOS', 'Other'].map((value) => ({ value })), filterable: true },
  { slug: 'battery', name: 'Battery', type: 'measurement', units: ['mAh', 'Wh', 'hours'], comparable: true },
  { slug: 'rear-camera', name: 'Rear camera', type: 'text' },
  { slug: 'front-camera', name: 'Front camera', type: 'text' },
  { slug: 'network', name: 'Network', type: 'multi_select', options: ['2G', '3G', '4G', '5G'].map((value) => ({ value })), filterable: true },
  { slug: 'sim-type', name: 'SIM type', type: 'select', options: ['Single SIM', 'Dual SIM', 'eSIM'].map((value) => ({ value })), filterable: true },
  { slug: 'storage-type', name: 'Storage type', type: 'select', options: ['SSD', 'HDD', 'SSD + HDD', 'eMMC'].map((value) => ({ value })), filterable: true },
  { slug: 'graphics', name: 'Graphics card', type: 'text', searchable: true },
  { slug: 'gender', name: 'Gender', type: 'select', options: ['Men', 'Women', 'Unisex', 'Boys', 'Girls', 'Baby'].map((value) => ({ value })), filterable: true },
  { slug: 'clothing-type', name: 'Clothing type', type: 'text', filterable: true },
  { slug: 'fit', name: 'Fit', type: 'select', options: ['Slim', 'Regular', 'Loose', 'Oversized'].map((value) => ({ value })), filterable: true },
  { slug: 'sleeve', name: 'Sleeve', type: 'select', options: ['Short', 'Long', '3/4', 'Sleeveless'].map((value) => ({ value })) },
  { slug: 'pattern', name: 'Pattern', type: 'select', options: ['Plain', 'Striped', 'Checked', 'Printed', 'Floral'].map((value) => ({ value })) },
  { slug: 'care', name: 'Care instructions', type: 'long_text' },
  { slug: 'shoe-type', name: 'Shoe type', type: 'select', options: ['Sneakers', 'Formal', 'Sandals', 'Slippers', 'Boots', 'Running', 'Football boots'].map((value) => ({ value })), filterable: true },
  { slug: 'sole-material', name: 'Sole material', type: 'text' },
  { slug: 'closure', name: 'Closure', type: 'select', options: ['Laces', 'Slip-on', 'Velcro', 'Zip', 'Buckle'].map((value) => ({ value })) },
  { slug: 'frame-material', name: 'Frame material', type: 'text' },
  { slug: 'upholstery', name: 'Upholstery', type: 'text' },
  { slug: 'seats', name: 'Number of seats', type: 'number', min: 1, max: 20, filterable: true, variation_eligible: true },
  { slug: 'assembly-required', name: 'Assembly required', type: 'boolean' },
  { slug: 'capacity', name: 'Capacity', type: 'measurement', units: ['litres', 'kg'], filterable: true, comparable: true },
  { slug: 'energy-rating', name: 'Energy rating', type: 'select', options: ['A+++', 'A++', 'A+', 'A', 'B', 'C', 'D'].map((value) => ({ value })), filterable: true },
  { slug: 'doors', name: 'Number of doors', type: 'number', min: 1, max: 6, filterable: true },
  { slug: 'defrost', name: 'Defrost type', type: 'select', options: ['Manual', 'Frost-free'].map((value) => ({ value })) },
  { slug: 'volume', name: 'Volume', type: 'measurement', units: ['ml', 'litres'], variation_eligible: true, filterable: true },
  { slug: 'engraving', name: 'Engraving text', type: 'text', max_length: 40, customization: true, visible: false },
  { slug: 'gift-message', name: 'Gift message', type: 'long_text', max_length: 200, customization: true, visible: false },
];

const s = (slug) => [slug, 'spec', false];
const v = (slug) => [slug, 'variation', false];
const req = (slug) => [slug, 'spec', true];
const c = (slug) => [slug, 'customization', false];

// [name, subcategories, template] — a subcategory may be [name, template].
const TAXONOMY = [
  ['Electronics & Technology', [
    ['Phones and Accessories', [s('operating-system'), s('screen-size'), v('storage'), v('ram'), v('colour'), s('rear-camera'), s('front-camera'), s('battery'), s('network'), s('sim-type')]],
    ['Laptops and Computers', [s('processor'), v('ram'), s('storage-type'), v('storage'), s('graphics'), s('screen-size'), s('operating-system'), s('battery'), s('weight'), v('colour')]],
    'Desktop PCs and Components', 'Tablets and E-readers', 'TVs and Home Entertainment', 'Audio and Headphones', 'Cameras and Photography',
    'Gaming and Consoles', 'Smartwatches and Wearables', 'Networking and Routers', 'Printers and Scanners', 'Electronic Accessories',
  ], [req('brand'), s('model'), s('warranty')]],
  ['Fashion & Clothing', [
    "Men's Clothing", "Women's Clothing", "Children's Clothing", 'Baby Clothing', 'Traditional and Cultural Wear', 'Sportswear',
    'Underwear and Sleepwear', 'Jackets and Coats', 'Uniforms and Workwear', ['Fashion Accessories', []],
  ], [s('brand'), s('gender'), s('clothing-type'), s('material'), s('fit'), s('sleeve'), s('pattern'), v('colour'), v('size'), s('care')]],
  ['Shoes & Footwear', [
    "Men's Shoes", "Women's Shoes", "Children's Shoes", 'Sneakers', 'Formal Shoes', 'Sandals and Slippers', 'Boots', 'Sports and Running Shoes',
  ], [s('brand'), s('gender'), s('shoe-type'), s('material'), v('colour'), v('shoe-size'), req('size-system'), s('sole-material'), s('closure')]],
  ['Bags, Luggage & Accessories', [
    'Backpacks', 'Handbags', 'Travel Bags', 'Suitcases', 'Wallets', 'Belts', 'Sunglasses', 'Watches', ['Jewelry', [c('engraving')]],
  ], [s('brand'), s('material'), v('colour')]],
  ['Home, Furniture & Living', [
    ['Living Room Furniture', [s('frame-material'), s('upholstery'), v('seats'), s('dimensions'), s('assembly-required')]],
    'Bedroom Furniture', 'Dining Furniture', 'Office Furniture', 'Home Decor', 'Lighting', 'Kitchen and Dining', 'Bathroom Accessories',
    'Storage and Organization', 'Bedding and Linens', 'Curtains and Rugs',
  ], [s('material'), v('colour'), s('dimensions')]],
  ['Home Appliances', [
    ['Refrigerators and Freezers', [s('capacity'), s('energy-rating'), s('doors'), s('defrost'), s('dimensions')]],
    'Washing Machines', 'Cooking Appliances', 'Microwaves and Ovens', 'Blenders and Mixers', 'Vacuum Cleaners', 'Irons',
    'Air Conditioners', 'Fans and Heaters', 'Water Dispensers',
  ], [req('brand'), s('model'), s('colour'), s('warranty')]],
  ['Beauty & Personal Care', [
    'Skincare', 'Makeup and Cosmetics', 'Hair Care', 'Hair Styling Tools', 'Fragrances and Perfumes', 'Body Care', "Men's Grooming", 'Bath and Hygiene',
  ], [s('brand'), v('volume')]],
  ['Baby, Kids & Toys', [
    'Baby Essentials', 'Baby Feeding and Care', 'Strollers and Car Seats', 'Toys and Games', 'Educational Toys', 'Kids Accessories', "Children's Furniture",
  ], [s('brand'), s('material'), v('colour')]],
  ['Sports, Fitness & Outdoors', [
    'Gym and Fitness Equipment', 'Football and Team Sports', 'Cycling', 'Camping and Hiking', 'Outdoor Equipment', 'Sports Clothing', 'Swimming',
  ], [s('brand'), s('material'), v('colour'), v('size')]],
  ['Automotive & Motorcycles', [
    'Car Accessories', 'Motorcycle Accessories', 'Spare Parts', 'Tires and Wheels', 'Car Electronics', 'Maintenance Products', 'Oils and Fluids', 'Car Care',
  ], [s('brand'), s('model'), s('warranty')]],
  ['Food, Groceries & Beverages', [
    'Fresh Produce', 'Packaged Foods', 'Snacks and Sweets', 'Beverages', 'Coffee and Tea', 'Dairy and Eggs', 'Meat and Seafood', 'Bakery', 'Cooking Ingredients',
  ], [s('brand')]],
  ['Books, Stationery & Office Supplies', [
    'Books', 'School Supplies', 'Notebooks and Paper', 'Writing Instruments', 'Office Equipment', 'Art and Craft Supplies', 'Educational Materials',
  ], [s('brand')]],
  ['Tools, Hardware & Construction', [
    'Hand Tools', 'Power Tools', 'Building Materials', 'Electrical Supplies', 'Plumbing Supplies', 'Paints and Finishing', 'Safety Equipment', 'Gardening Tools',
  ], [s('brand'), s('model'), s('material'), s('warranty')]],
  ['Music, Instruments & Entertainment', [
    'Musical Instruments', 'Guitars', 'Keyboards and Pianos', 'Drums and Percussion', 'Studio and DJ Equipment', 'Instrument Accessories',
  ], [s('brand'), s('model'), v('colour')]],
  ['Pet Supplies', [
    'Pet Food', 'Pet Accessories', 'Grooming Products', 'Pet Beds', 'Pet Toys', 'Pet Health Supplies',
  ], [s('brand'), s('weight')]],
  ['Gifts, Crafts & Collectibles', [
    'Gift Items', 'Handmade Products', 'Art and Paintings', 'Collectibles', 'Flowers and Decorations', 'Souvenirs', 'Party Supplies',
  ], [s('material'), v('colour'), c('engraving'), c('gift-message')]],
  ['Garden, Agriculture & Farming', [
    'Plants and Seeds', 'Fertilizers', 'Farming Equipment', 'Irrigation', 'Garden Furniture', 'Agricultural Tools', 'Animal Feed',
  ], [s('brand'), s('weight')]],
  ['Digital Products & Services', [
    'Software and Licenses', 'Digital Downloads', 'E-books', 'Gift Cards', 'Online Courses', 'Digital Subscriptions',
  ], [s('brand')]],
];

module.exports = { ATTRIBUTES, TAXONOMY };
