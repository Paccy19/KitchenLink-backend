// Tests never read the developer's .env, so local runs match CI (no .env):
// test/helpers/testEnv.js sets NODE_ENV=test before anything loads.
if (process.env.NODE_ENV !== 'test') require('dotenv').config();

const numberFromEnv = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const numberFromEnvOrZero = (value, fallback = 0) => {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const port = Number(process.env.PORT) || 4000;

// A database address with a username and password (user:pass@host).
const hasDbCredentials = (uri) => /^[a-z][a-z0-9+.-]*:\/\/[^:@/]+:[^@/]+@/i.test(uri || '');

/** What's unsafe about the database settings; a live server refuses to start with any. */
const databaseProblems = () =>
  [
    ['MONGODB_URI', process.env.MONGODB_URI],
    ['PG_URI', process.env.PG_URI],
  ]
    .map(([name, uri]) => {
      if (!uri) return `${name} is not set`;
      if (!hasDbCredentials(uri)) return `${name} has no username and password (the database would be open to anyone who can reach it)`;
      return null;
    })
    .filter(Boolean);

// Only a server whose .env explicitly says development/test may run with the
// public example secrets below (a live server that forgot NODE_ENV can't).
const explicitDev = ['development', 'test'].includes(process.env.NODE_ENV);

// The example admin password everyone can read in this code: only a
// development server may create the first admin with it.
const PUBLIC_ADMIN_PASSWORD = 'Admin@12345';
const seedPassword = process.env.ADMIN_SEED_PASSWORD || PUBLIC_ADMIN_PASSWORD;

// Secrets anyone can read in this code or in .env.example: tokens signed with
// them can be forged, so they (and short ones) never count as a real secret.
const PUBLIC_JWT_SECRETS = ['dev-secret-change-me', 'change-me-to-a-long-random-string'];
const JWT_SECRET_MIN_LENGTH = 32;

/** Why JWT_SECRET is unsafe ('missing' | 'a placeholder' | 'too short'), or null when it's fine. */
const jwtSecretProblem = (secret) => {
  if (!secret) return 'missing';
  if (PUBLIC_JWT_SECRETS.includes(secret)) return 'a placeholder';
  if (secret.length < JWT_SECRET_MIN_LENGTH) return 'too short';
  return null;
};

const config = {
  env: process.env.NODE_ENV || 'development',
  explicitDev,
  // Behind a hosting proxy/load balancer every request seems to come from the
  // proxy: TRUST_PROXY (e.g. 1 = one proxy in front) makes req.ip the real
  // visitor's IP, so per-IP limits work. Leave empty when the API is reached directly.
  trustProxy: process.env.TRUST_PROXY || '',
  // Per-IP request limits (see app.js and the routes). The overall limit is far
  // above normal use (people, the driver app, the admin panel) and stops
  // scraping and runaway scripts; endpoints that call paid map services have
  // their own lower limits.
  rateLimits: {
    apiPerMinute: numberFromEnv(process.env.API_RATE_MAX_PER_MINUTE, 600),
    deliveryQuotePerMinute: numberFromEnv(process.env.DELIVERY_QUOTE_RATE_MAX_PER_MINUTE, 30),
  },
  port,
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || `http://localhost:${port}`).replace(
    /\/+$/,
    ''
  ),
  // The local fallbacks only suit a development PC (server.js refuses to
  // start a live server without password-protected databases).
  mongoUri:
    process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/online_food_kitchen',
  databaseProblems: databaseProblems(),
  // The customer services (Food, Groceries, Taxi). Taxi stays closed until
  // it is ready and allowed to run (TAXI_ENABLED=true opens it).
  services: {
    taxiEnabled: process.env.TAXI_ENABLED === 'true',
  },
  // Admin approval of new businesses, hosts, taxi drivers, type changes and
  // host events. Only the starting value: once an admin saves Settings →
  // Approvals, the saved value wins (approvalSettingsService). Off unless
  // APPROVALS_REQUIRED=true, so people can try the system.
  approvals: {
    requiredByDefault: process.env.APPROVALS_REQUIRED === 'true',
  },
  // Hero adverts customers pay for: the price of one week, and the most weeks at once.
  heroAdverts: {
    weekPriceRwf: numberFromEnv(process.env.HERO_ADVERT_WEEK_PRICE_RWF, 3000),
    maxWeeks: numberFromEnv(process.env.HERO_ADVERT_MAX_WEEKS, 12),
  },
  // TAXI (route-based ride sharing): limits and the route-matching thresholds.
  taxi: {
    seatsMax: numberFromEnv(process.env.TAXI_SEATS_MAX, 8),
    contributionMaxRwf: numberFromEnv(process.env.TAXI_CONTRIBUTION_MAX_RWF, 200000),
    // Journeys can be published up to this many days ahead.
    maxDaysAhead: numberFromEnv(process.env.TAXI_MAX_DAYS_AHEAD, 30),
    // A journey leaving within this many minutes is "leaving now".
    immediateWithinMinutes: numberFromEnv(process.env.TAXI_IMMEDIATE_MINUTES, 30),
    matching: {
      // Farthest a pickup / drop-off may be from the driver's route (meters).
      pickupRadiusM: numberFromEnv(process.env.TAXI_PICKUP_RADIUS_M, 2000),
      dropoffRadiusM: numberFromEnv(process.env.TAXI_DROPOFF_RADIUS_M, 2000),
      // Default flexibility around the passenger's time, and its maximum (minutes).
      timeWindowMinutes: numberFromEnv(process.env.TAXI_TIME_WINDOW_MINUTES, 60),
      timeWindowMaxMinutes: numberFromEnv(process.env.TAXI_TIME_WINDOW_MAX_MINUTES, 240),
      // Share of the passenger's trip that must be on the driver's route.
      minOverlapRatio: numberFromEnv(process.env.TAXI_MIN_OVERLAP, 0.6),
      // Shortest shared stretch that counts as going the same way (meters).
      minSharedM: numberFromEnv(process.env.TAXI_MIN_SHARED_M, 500),
      // Detour limits: the driver's default, and the platform's maximum (meters).
      defaultDetourM: numberFromEnv(process.env.TAXI_DEFAULT_DETOUR_M, 2000),
      maxDetourM: numberFromEnv(process.env.TAXI_MAX_DETOUR_M, 10000),
      // Average speed used for the extra time of a detour (km/h).
      detourSpeedKmh: numberFromEnv(process.env.TAXI_DETOUR_SPEED_KMH, 25),
      candidateLimit: numberFromEnv(process.env.TAXI_CANDIDATE_LIMIT, 60),
      resultLimit: numberFromEnv(process.env.TAXI_RESULT_LIMIT, 20),
    },
    // TAXI and MOVE IN/OUT hires: the customer picks an available vehicle and
    // pays the road distance from pickup to drop-off at its type's price per km.
    hire: {
      ratePerKmRwf: {
        car: numberFromEnv(process.env.TAXI_HIRE_CAR_RWF_PER_KM, 900),
        rifani: numberFromEnv(process.env.TAXI_HIRE_RIFANI_RWF_PER_KM, 1500),
        pickup: numberFromEnv(process.env.TAXI_HIRE_PICKUP_RWF_PER_KM, 1800),
        truck: numberFromEnv(process.env.TAXI_HIRE_TRUCK_RWF_PER_KM, 2000),
      },
      // A driver's last position counts this long (minutes); after that a taxi is placed at its stage.
      availableForMinutes: numberFromEnv(process.env.TAXI_HIRE_AVAILABLE_MINUTES, 20),
      // MOVE IN/OUT: each loader (helper carrying things) costs this, at most maxLoaders.
      loaderRwf: numberFromEnv(process.env.TAXI_MOVE_LOADER_RWF, 5000),
      maxLoaders: numberFromEnv(process.env.TAXI_MOVE_MAX_LOADERS, 4),
      // A move must be accepted by the driver: within this many minutes for "now",
      // and at least this many minutes before the time for a booked date.
      acceptNowMinutes: numberFromEnv(process.env.TAXI_MOVE_ACCEPT_MINUTES, 10),
      acceptBeforeMinutes: numberFromEnv(process.env.TAXI_MOVE_ACCEPT_BEFORE_MINUTES, 60),
      // Moves can be booked this many days ahead.
      maxDaysAhead: numberFromEnv(process.env.TAXI_MOVE_MAX_DAYS_AHEAD, 30),
      // Vehicles farther than this from the pickup are not listed (km).
      searchRadiusKm: numberFromEnv(process.env.TAXI_HIRE_RADIUS_KM, 25),
    },
    // Money and policies.
    payments: {
      // KitchenLink's share of each seat contribution.
      platformFeePercent: numberFromEnvOrZero(process.env.TAXI_PLATFORM_FEE_PERCENT, 10),
      // Cancelling a confirmed seat at least this long before departure is free.
      freeCancelMinutes: numberFromEnv(process.env.TAXI_FREE_CANCEL_MINUTES, 60),
      // Later than that: this share of the contribution goes to the driver.
      lateCancelFeePercent: numberFromEnvOrZero(process.env.TAXI_LATE_CANCEL_FEE_PERCENT, 50),
      // A passenger who does not show up: this share goes to the driver.
      noShowFeePercent: numberFromEnvOrZero(process.env.TAXI_NO_SHOW_FEE_PERCENT, 50),
      // How long after a ride either side may open a dispute (hours).
      disputeWindowHours: numberFromEnv(process.env.TAXI_DISPUTE_WINDOW_HOURS, 72),
      // Smallest payout a driver can ask for (RWF).
      minPayoutRwf: numberFromEnv(process.env.TAXI_MIN_PAYOUT_RWF, 1000),
    },
  },
  // MY NEIGHBOUR nearby services (barbers, laundry, car wash...): booked and
  // paid in the app, money held until the job is done (like TAXI).
  neighbourServices: {
    // KitchenLink's share of each booking.
    platformFeePercent: numberFromEnvOrZero(process.env.SERVICE_PLATFORM_FEE_PERCENT, 10),
    // Cancelling at least this long before the slot is free.
    freeCancelMinutes: numberFromEnv(process.env.SERVICE_FREE_CANCEL_MINUTES, 60),
    // Later than that: this share goes to the provider.
    lateCancelFeePercent: numberFromEnvOrZero(process.env.SERVICE_LATE_CANCEL_FEE_PERCENT, 50),
    // A booking not paid within this many minutes frees its slot.
    payWithinMinutes: numberFromEnv(process.env.SERVICE_PAY_WITHIN_MINUTES, 15),
    // Slots are offered this many days ahead, every `slotStepMinutes`.
    bookingDaysAhead: numberFromEnv(process.env.SERVICE_BOOKING_DAYS_AHEAD, 14),
    slotStepMinutes: numberFromEnv(process.env.SERVICE_SLOT_STEP_MINUTES, 30),
    // Smallest payout a provider can ask for (RWF).
    minPayoutRwf: numberFromEnv(process.env.SERVICE_MIN_PAYOUT_RWF, 1000),
  },
  geo: {
    defaultRadiusKm: numberFromEnv(process.env.DEFAULT_RADIUS_KM, 5),
    maxRadiusKm: numberFromEnv(process.env.MAX_RADIUS_KM, 50),
    feedRadiusKm: numberFromEnv(process.env.FEED_RADIUS_KM, 10),
    // In the all-kitchens list, kitchens within this distance are "near you"
    // and listed first.
    nearYouRadiusKm: numberFromEnv(process.env.NEAR_YOU_RADIUS_KM, 5),
  },
  limits: {
    feedVendors: 10,
    feedDishes: 12,
    // Homepage "All Dishes" grid (GET /home/dishes).
    dishesDefault: 8,
    dishesMax: 48,
    categories: 50,
    nearbyDefault: 20,
    nearbyMax: 50,
    // Open kitchens drawn on the customer map in one response (safety cap).
    mapVendorsMax: 1000,
    searchDefault: 10,
    searchMax: 25,
    searchCandidateCap: 200,
    cartMaxQuantity: 99,
    ordersDefault: 10,
    ordersMax: 50,
  },
  auth: {
    // Only a local development server may run without a real secret (see
    // server.js: anything else refuses to start).
    jwtSecret: process.env.JWT_SECRET || PUBLIC_JWT_SECRETS[0],
    jwtSecretProblem: jwtSecretProblem(process.env.JWT_SECRET),
    jwtSecretMinLength: JWT_SECRET_MIN_LENGTH,
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || '30d',
    // Trusted devices (services/sessionService.js). A device that verified a
    // sign-in code stays signed in this many days, then needs a new code.
    // Admin sessions keep their own, shorter life (admin.jwtExpiresIn).
    trustedSessionDays: numberFromEnv(process.env.TRUSTED_SESSION_DAYS, 30),
    // The website's access tokens (renewed from the HttpOnly cookie).
    accessTokenTtl: process.env.ACCESS_TOKEN_TTL || '15m',
    // Two tabs renewing at the same moment both send the old cookie: the one
    // that arrives second within this many seconds is not treated as a replay.
    refreshReuseGraceSeconds: numberFromEnvOrZero(process.env.REFRESH_REUSE_GRACE_SECONDS, 20),
    cookie: {
      // 'strict' when the website and the API share a site (kitchenlink.rw
      // and api.kitchenlink.rw); 'none' only if they are on unrelated domains.
      sameSite: String(process.env.AUTH_COOKIE_SAMESITE || 'strict').toLowerCase(),
      // Only a local development server (plain http) sends it without Secure.
      secure: process.env.AUTH_COOKIE_SECURE
        ? process.env.AUTH_COOKIE_SECURE === 'true'
        : !['development', 'test'].includes(process.env.NODE_ENV),
    },
    otpTtlMinutes: numberFromEnv(process.env.OTP_TTL_MINUTES, 5),
    otpMaxAttempts: 5,
    otpResendCooldownSeconds: 60,
    otpRateWindowMinutes: 10,
    otpRateMaxSends: 5,
    // Per phone number (see otpGuardService): wrong codes within a day before a
    // lockout, how long each lockout in a row lasts, and codes sent per day.
    otpLockout: {
      maxFailures: 10,
      lockMinutes: [30, 120, 24 * 60],
      maxSendsPerDay: 20,
      // Admins confirm several money actions a day with codes.
      adminMaxSendsPerDay: 60,
      // Wrong admin passwords (per email) before the account is locked out.
      adminLoginMaxFailures: 5,
    },
  },
  maps: {
    // Server-side Google Maps key used for real road distances (Routes API).
    // When empty, distances fall back to straight-line km x roadFactor.
    googleApiKey: process.env.GOOGLE_MAPS_API_KEY || '',
    // DRIVE works everywhere; TWO_WHEELER is closer to moto delivery where
    // Google supports it.
    travelMode: process.env.GOOGLE_MAPS_TRAVEL_MODE || 'DRIVE',
    timeoutMs: numberFromEnv(process.env.GOOGLE_MAPS_TIMEOUT_MS, 4000),
    cacheTtlSeconds: numberFromEnv(process.env.GOOGLE_MAPS_CACHE_TTL_SECONDS, 600),
    // Place search for vendors setting their kitchen location. Uses Google
    // Places when the key above allows it, otherwise (or when Google fails)
    // the free OpenStreetMap services: Photon for search-as-you-type and
    // Nominatim for an area's outline once a place is picked.
    photonUrl: process.env.PHOTON_URL || 'https://photon.komoot.io',
    // Road routes + turn-by-turn steps for live delivery tracking when no
    // Google key is set. The public demo server is fine for light use; point
    // this at your own OSRM server for production traffic.
    osrmUrl: process.env.OSRM_URL || 'https://router.project-osrm.org',
    // Gap between OSRM requests (the public server asks for ~1/s); 0 for your own server.
    osrmMinIntervalMs: numberFromEnvOrZero(process.env.OSRM_MIN_INTERVAL_MS, 1000),
    // Road distance for delivery prices (routeDistanceService):
    //   auto   - Google Routes when GOOGLE_MAPS_API_KEY is set, then OSRM
    //   google - Google Routes only      osrm - OSRM only
    //   none   - no routing service: straight-line estimate (km ranges/formula
    //            pricing only; per-meter pricing needs a real road distance)
    routingProvider: ['auto', 'google', 'osrm', 'none'].includes(process.env.ROUTING_PROVIDER)
      ? process.env.ROUTING_PROVIDER
      : 'auto',
    // How long one routing request may take before the next provider is tried.
    routingTimeoutMs: numberFromEnv(process.env.ROUTING_TIMEOUT_MS, 5000),
    nominatimUrl: process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org',
    // OpenStreetMap's usage policy asks for an identifying User-Agent.
    geocoderUserAgent:
      process.env.GEOCODER_USER_AGENT || 'KitchenLink/1.0 (kitchen location search)',
    // Results are limited to this country (ISO code) and biased to this point.
    geocoderCountry: process.env.GEOCODER_COUNTRY || 'rw',
    // The free public servers can be slow; stay under the website's 8 s limit.
    geocoderTimeoutMs: numberFromEnv(process.env.GEOCODER_TIMEOUT_MS, 6500),
    geocoderBounds: [28.86, -2.84, 30.9, -1.05], // Rwanda: west, south, east, north
    geocoderBias: { lat: -1.9441, lng: 30.0619 }, // Kigali
  },
  // Where the website runs; used for links in emails (e.g. team invitations).
  frontendUrl: (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, ''),
  // Websites allowed to call the API from a browser (CORS): ALLOWED_ORIGINS,
  // comma-separated, or just FRONTEND_URL. Exact origins, e.g. https://kitchenlink.rw.
  allowedOrigins: (process.env.ALLOWED_ORIGINS || process.env.FRONTEND_URL || 'http://localhost:3000')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean),
  mail: {
    // Two delivery options. If EMAIL_PROVIDER + EMAIL_API_KEY are set, an HTTP
    // email API (resend | sendgrid | mailgun | brevo) is used. Otherwise an
    // SMTP account (SMTP_HOST...) is used. Without either, emails are not sent:
    // they are logged (development) and the owner gets the link to share.
    provider: (process.env.EMAIL_PROVIDER || '').toLowerCase(),
    apiKey: process.env.EMAIL_API_KEY || '',
    // Optional endpoint override (e.g. Mailgun's region or a self-hosted API).
    apiUrl: process.env.EMAIL_API_URL || '',
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT) || 587,
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.MAIL_FROM || 'KitchenLink <no-reply@foodkitchen.rw>',
  },
  team: {
    // How long an invitation link works.
    inviteValidHours: numberFromEnv(process.env.TEAM_INVITE_VALID_HOURS, 72),
    // Refunds and payouts of this amount or more need an SMS code.
    largeMoneyActionRwf: numberFromEnv(process.env.LARGE_MONEY_ACTION_RWF, 50000),
  },
  notifications: {
    sms: {
      // When disabled (or missing credentials) messages are logged in dev.
      enabled: process.env.SMS_ENABLED === 'true',
      provider: process.env.SMS_PROVIDER || 'log',
      apiUrl: process.env.SMS_API_URL || '',
      apiKey: process.env.SMS_API_KEY || '',
      apiKeyHeader: process.env.SMS_API_KEY_HEADER || '',
      senderId: process.env.SMS_SENDER_ID || 'FoodKitchen',
    },
  },
  // Mobile money is collected through Paypack (MTN MoMo and Airtel Money)
  // once its keys are set. Without them every method is simulated (orders
  // are marked paid without collecting money), which only runs on an explicit
  // development server: a live server then refuses checkout (orderService).
  // PAYMENTS_SIMULATED=true simulates every payment on any server, even with
  // Paypack keys set (a live trial before real money is taken).
  payments: {
    forcedSimulation: process.env.PAYMENTS_SIMULATED === 'true',
    simulated: process.env.PAYMENTS_SIMULATED === 'true' || !(process.env.PAYPACK_CLIENT_ID && process.env.PAYPACK_CLIENT_SECRET),
    // Only these can be chosen for now: MTN MoMo and Airtel Money through
    // Paypack. Card, eKash and wallet come back once they have a provider.
    enabledMethods: ['mobile_money'],
    paypack: {
      clientId: process.env.PAYPACK_CLIENT_ID || '',
      clientSecret: process.env.PAYPACK_CLIENT_SECRET || '',
      baseUrl: process.env.PAYPACK_BASE_URL || 'https://payments.paypack.rw/api',
      // Secret from the Paypack dashboard, used to verify X-Paypack-Signature.
      webhookSecret: process.env.PAYPACK_WEBHOOK_SECRET || '',
      // Paypack calls the webhook URL registered for this mode.
      webhookMode: process.env.PAYPACK_WEBHOOK_MODE || (explicitDev ? 'development' : 'production'),
    },
  },
  orders: {
    agentKey: process.env.AGENT_API_KEY || 'dev-agent-key',
    statuses: [
      'placed',
      'confirmed',
      'preparing',
      'ready',
      'assigned',
      'picked_up',
      'out_for_delivery',
      'delivered',
      'cancelled',
    ],
    timeline: [
      'placed',
      'confirmed',
      'preparing',
      'ready',
      'assigned',
      'picked_up',
      'out_for_delivery',
      'delivered',
    ],
    statusLabels: {
      placed: 'Order placed',
      confirmed: 'Confirmed by kitchen',
      preparing: 'Preparing your food',
      ready: 'Ready for pickup',
      assigned: 'Assigned to a delivery worker',
      picked_up: 'Picked up',
      out_for_delivery: 'Out for delivery',
      delivered: 'Delivered',
      cancelled: 'Cancelled',
    },
    paymentMethods: [
      {
        code: 'mobile_money',
        label: 'Mobile Money',
        description: 'Approve the payment prompt sent to your phone',
      },
      {
        code: 'card',
        label: 'Cards',
        description: 'Visa or Mastercard via secure checkout',
      },
      {
        code: 'ekash',
        label: 'eKash',
        description: 'Pay instantly from your eKash wallet',
      },
      {
        code: 'wallet',
        label: 'Wallet',
        description: 'Use your KitchenLink wallet balance',
      },
    ],
    // Order timing. Immediate = ASAP; scheduled = a slot the customer picks;
    // preorder = ordered against a vendor's announced "Tomorrow's Special".
    // How the customer gets the food: brought by a delivery worker, or
    // collected at the kitchen (no delivery fee). 'vendor_delivery' is never
    // chosen by the customer: a nationwide kitchen's order beyond the platform
    // delivery range becomes one, and the kitchen brings the food itself.
    // 'dine_in': ordered from a table's QR code and served at the table.
    fulfillmentModes: ['delivery', 'pickup', 'vendor_delivery', 'dine_in'],
    customerFulfillmentModes: ['delivery', 'pickup'],
    fulfillmentLabels: { delivery: 'Delivery', pickup: 'Pickup at the kitchen', vendor_delivery: 'Delivered by the kitchen', dine_in: 'Dine-in' },
    // Customer tracking for dine-in orders ('delivered' = everything served).
    dineInTimeline: ['placed', 'confirmed', 'preparing', 'ready', 'delivered'],
    dineInStatusLabels: { ready: 'Ready to be served', delivered: 'Served' },
    // Customer tracking for orders the kitchen brings itself.
    vendorDeliveryTimeline: ['placed', 'confirmed', 'preparing', 'ready', 'delivered'],
    vendorDeliveryStatusLabels: { ready: 'On the way from the kitchen', delivered: 'Delivered by the kitchen' },
    // Customer tracking for pickup orders ('delivered' = collected).
    pickupTimeline: ['placed', 'confirmed', 'preparing', 'ready', 'delivered'],
    pickupStatusLabels: { ready: 'Ready for you to collect', delivered: 'Collected' },
    // Wrong pickup codes a vendor may enter before the order is locked.
    pickupCodeMaxAttempts: 5,
    orderTypes: ['immediate', 'scheduled', 'preorder'],
    orderTypeLabels: {
      immediate: 'Order now',
      scheduled: 'Scheduled Order',
      preorder: 'Pre-order',
    },
    schedule: {
      minLeadMinutes: Number(process.env.SCHEDULE_MIN_LEAD_MINUTES) || 45,
      maxDaysAhead: Number(process.env.SCHEDULE_MAX_DAYS_AHEAD) || 7,
      // A scheduled order may only be marked "ready" this close to its slot so
      // drivers are dispatched near the delivery time, not hours in advance.
      readyWindowMinutes: Number(process.env.SCHEDULE_READY_WINDOW_MINUTES) || 60,
    },
    special: {
      textMax: 160,
      maxDaysAhead: Number(process.env.SPECIAL_MAX_DAYS_AHEAD) || 14,
    },
    // "Offer Days": a vendor announces a deal on a chosen future day.
    offerDays: {
      titleMax: 80,
      detailsMax: 300,
      maxDaysAhead: Number(process.env.OFFER_MAX_DAYS_AHEAD) || 60,
      maxUpcomingPerVendor: Number(process.env.OFFER_MAX_UPCOMING) || 3,
      // Kigali hour (0-23) from which the day-before reminder is sent.
      reminderHour: numberFromEnvOrZero(process.env.OFFER_REMINDER_HOUR, 9),
    },
  },
  vendor: {
    // Role claim embedded in vendor JWT access tokens.
    jwtRole: 'vendor',
    // Platform commission retained from each completed order's food subtotal
    // (percent). The delivery fee is never commissioned — the rider keeps it.
    commissionPercent: numberFromEnvOrZero(process.env.PLATFORM_COMMISSION_PERCENT, 15),
    // Rwanda (CAT / UTC+2, no DST) is used for "today" dashboard calculations.
    timezoneOffsetHours: Number(process.env.TZ_OFFSET_HOURS) || 2,
    uploads: {
      dir: process.env.UPLOAD_DIR || 'uploads',
      publicPath: '/uploads',
      // Verification documents (IDs, licences): never served publicly, only
      // through signed-in endpoints (see privateDocumentsService).
      privateDir: process.env.PRIVATE_UPLOAD_DIR || 'private-uploads',
      maxFileSizeBytes: numberFromEnv(process.env.UPLOAD_MAX_MB, 5) * 1024 * 1024,
      maxDocumentSizeBytes:
        numberFromEnv(process.env.UPLOAD_DOC_MAX_MB, 10) * 1024 * 1024,
      allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
      documentMimeTypes: [
        'image/jpeg',
        'image/png',
        'image/webp',
        'application/pdf',
      ],
      maxDocuments: 10,
      // My Neighbour: short videos in chats and posts.
      videoMimeTypes: ['video/mp4', 'video/webm', 'video/quicktime'],
      maxVideoSizeBytes: numberFromEnv(process.env.UPLOAD_VIDEO_MAX_MB, 25) * 1024 * 1024,
    },
    limits: {
      menuDefault: 20,
      menuMax: 100,
      optionsMax: 30,
      ordersDefault: 10,
      ordersMax: 50,
    },
    // Vendor-facing order lifecycle (Rwanda food-delivery vocabulary).
    orderStatuses: [
      'new',
      'accepted',
      'preparing',
      'ready',
      'completed',
      'cancelled',
    ],
    orderStatusLabels: {
      new: 'New order',
      accepted: 'Accepted',
      preparing: 'Preparing',
      ready: 'Ready',
      completed: 'Completed',
      cancelled: 'Cancelled',
    },
    // Allowed vendor-initiated transitions. Terminal states have no exits.
    // Vendors never complete orders: an order completes only when the delivery
    // worker confirms the code the customer gives them.
    orderTransitions: {
      new: ['accepted', 'cancelled'],
      accepted: ['preparing', 'cancelled'],
      preparing: ['ready', 'cancelled'],
      ready: ['cancelled'],
      completed: [],
      cancelled: [],
    },
    // Translation layer over the shared Order.status field.
    vendorToInternalStatus: {
      new: 'placed',
      accepted: 'confirmed',
      preparing: 'preparing',
      ready: 'ready',
      completed: 'delivered',
      cancelled: 'cancelled',
    },
    internalToVendorStatus: {
      placed: 'new',
      confirmed: 'accepted',
      preparing: 'preparing',
      ready: 'ready',
      assigned: 'ready',
      picked_up: 'ready',
      out_for_delivery: 'ready',
      delivered: 'completed',
      cancelled: 'cancelled',
    },
    // Internal statuses considered "pending" (not yet completed/cancelled).
    pendingInternalStatuses: [
      'placed',
      'confirmed',
      'preparing',
      'ready',
      'assigned',
      'picked_up',
      'out_for_delivery',
    ],
  },
  delivery: {
    // Role claim embedded in driver JWT access tokens.
    jwtRole: 'driver',
    // How long a broadcast offer stays open before it can be re-dispatched.
    offerTimeoutSeconds: numberFromEnv(
      process.env.DELIVERY_OFFER_TIMEOUT_SECONDS,
      45
    ),
    // Driver search radius (km) around the kitchen. Every online driver inside
    // it is offered an order the moment it is placed (paid), at the same time
    // the kitchen hears about it; the first to accept gets the delivery.
    defaultRadiusKm: numberFromEnv(process.env.DELIVERY_RADIUS_KM, 7.5),
    // A driver's position older than this doesn't count for matching (their
    // app updates it every minute while they are online).
    locationMaxAgeMinutes: numberFromEnv(process.env.DELIVERY_LOCATION_MAX_AGE_MINUTES, 60),
    // Most drivers offered one order in a broadcast.
    maxOfferRecipients: numberFromEnv(process.env.DELIVERY_MAX_OFFER_RECIPIENTS, 50),
    // Once the food is ready (or once the driver accepts, if later) the
    // assigned driver has this long to collect it. They are warned at
    // `pickupWarningMinutes`; after the grace period the pickup is recorded
    // as late and a late-pickup charge is marked pending.
    pickupGraceMinutes: numberFromEnv(process.env.DELIVERY_PICKUP_GRACE_MINUTES, 15),
    pickupWarningMinutes: numberFromEnv(process.env.DELIVERY_PICKUP_WARNING_MINUTES, 10),
    // Starting value for taking a late order away and offering it to other
    // workers (0 = off). Admins change all three in Settings.
    pickupReassignMinutes: numberFromEnvOrZero(process.env.DELIVERY_PICKUP_REASSIGN_MINUTES, 30),
    // How often open offers are re-broadcast and pickups checked for lateness.
    dispatchTickSeconds: numberFromEnv(process.env.DELIVERY_DISPATCH_TICK_SECONDS, 60),
    // Farthest drop-off (road km from the kitchen) platform delivery workers
    // take. Beyond it only nationwide kitchens deliver, bringing the food
    // themselves. Admins change it in Settings → Delivery & pickup rules.
    platformMaxKm: numberFromEnv(process.env.DELIVERY_PLATFORM_MAX_KM, 30),
    // Max concurrent deliveries a driver can hold.
    maxActiveDeliveries: numberFromEnv(process.env.DELIVERY_MAX_ACTIVE, 3),
    // Multiplier applied to straight-line distance to approximate road km.
    roadFactor: Number(process.env.DELIVERY_ROAD_FACTOR) || 1.3,
    // Fee model (RWF): fee = max(min, base + per_km * distance).
    baseFeeRwf: numberFromEnvOrZero(process.env.DELIVERY_BASE_FEE_RWF, 500),
    perKmFeeRwf: numberFromEnvOrZero(process.env.DELIVERY_PER_KM_FEE_RWF, 200),
    minFeeRwf: numberFromEnvOrZero(process.env.DELIVERY_MIN_FEE_RWF, 800),
    // Per-meter pricing starting values (fee = base + road meters x rate),
    // used until an admin saves their own in Settings -> Delivery fee by
    // distance. ENABLED=true makes it the pricing for new orders from the start.
    perMeter: {
      enabled: process.env.DELIVERY_PER_METER_ENABLED === 'true',
      baseFeeRwf: numberFromEnvOrZero(process.env.DELIVERY_PER_METER_BASE_FEE_RWF, 500),
      rateRwf: numberFromEnvOrZero(process.env.DELIVERY_PER_METER_RWF, 0.3),
      minFeeRwf: numberFromEnvOrZero(process.env.DELIVERY_PER_METER_MIN_FEE_RWF, 500),
      // Empty = no maximum.
      maxFeeRwf: process.env.DELIVERY_PER_METER_MAX_FEE_RWF
        ? numberFromEnvOrZero(process.env.DELIVERY_PER_METER_MAX_FEE_RWF, null)
        : null,
    },
    // Big-event delivery (the kitchen delivers a catering order): platform
    // pricing, separate from the standard fee above. Starting values only;
    // admins change them in Delivery Management → Big-event delivery.
    //   fee = starting fee + road meters × per-meter rate (at least the minimum)
    // A fee above the automatic ceiling is never charged automatically: the
    // customer and kitchen agree a price through a special delivery request.
    bigEvent: {
      startingFeeRwf: numberFromEnvOrZero(process.env.BIG_EVENT_DELIVERY_STARTING_FEE_RWF, 3000),
      perMeterRwf: numberFromEnvOrZero(process.env.BIG_EVENT_DELIVERY_PER_METER_RWF, 0.5),
      minFeeRwf: numberFromEnvOrZero(process.env.BIG_EVENT_DELIVERY_MIN_FEE_RWF, 3000),
      autoCeilingRwf: numberFromEnvOrZero(process.env.BIG_EVENT_DELIVERY_AUTO_CEILING_RWF, 40000),
      quotationValidityHours: numberFromEnv(process.env.BIG_EVENT_QUOTATION_VALIDITY_HOURS, 48),
    },
    // How long the customer's delivery confirmation code works.
    codeValidHours: numberFromEnv(process.env.DELIVERY_CODE_VALID_HOURS, 12),
    // Share of the delivery fee paid to the driver (percent). Drivers keep the
    // entire delivery fee — no platform commission is taken from it.
    driverSharePercent: numberFromEnvOrZero(
      process.env.DELIVERY_DRIVER_SHARE_PERCENT,
      100
    ),
    // Delivery lifecycle statuses (guarded by `transitions`).
    statuses: [
      'pending',
      'accepted',
      'preparing',
      'ready_for_pickup',
      'assigned_to_driver',
      'picked_up',
      'out_for_delivery',
      'delivered',
      'completed',
      'cancelled',
      'rejected',
    ],
    statusLabels: {
      pending: 'Pending pickup',
      accepted: 'Accepted',
      preparing: 'Preparing',
      ready_for_pickup: 'Ready for pickup',
      assigned_to_driver: 'Assigned to a delivery worker',
      picked_up: 'Picked up',
      out_for_delivery: 'Out for delivery',
      delivered: 'Delivered',
      completed: 'Completed',
      cancelled: 'Cancelled',
      rejected: 'Rejected',
    },
    // Allowed driver-initiated transitions. Terminal states have no exits.
    transitions: {
      pending: ['ready_for_pickup', 'accepted', 'assigned_to_driver', 'cancelled', 'rejected'],
      accepted: ['preparing', 'ready_for_pickup', 'assigned_to_driver', 'cancelled'],
      preparing: ['ready_for_pickup', 'assigned_to_driver', 'cancelled'],
      ready_for_pickup: ['assigned_to_driver', 'cancelled', 'rejected'],
      assigned_to_driver: ['picked_up', 'ready_for_pickup', 'cancelled'],
      picked_up: ['out_for_delivery', 'cancelled'],
      out_for_delivery: ['delivered', 'cancelled'],
      delivered: ['completed'],
      completed: [],
      cancelled: [],
      rejected: [],
    },
    // Statuses considered "active" for a driver.
    activeStatuses: ['assigned_to_driver', 'picked_up', 'out_for_delivery'],
    // Statuses shown to drivers as available offers.
    availableStatuses: ['pending', 'ready_for_pickup'],
    // Statuses that can still be re-broadcast after a timeout.
    dispatchableStatuses: ['pending', 'ready_for_pickup'],
    // Statuses that count as a finished (historical) delivery.
    terminalStatuses: ['completed', 'cancelled', 'rejected'],
  },
  refunds: {
    // What customers are told about how long a refund takes to reach them.
    expectedWithinHours: Number(process.env.REFUND_EXPECTED_HOURS) || 24,
  },
  support: {
    // Longest message a user or admin can send in a support conversation.
    maxMessageLength: 2000,
    maxSubjectLength: 120,
    // Contact shown to suspended/rejected accounts that are blocked from login.
    phone: process.env.SUPPORT_PHONE || '',
    email: process.env.SUPPORT_EMAIL || '',
  },
  admin: {
    // Role claim embedded in admin JWT access tokens.
    jwtRole: 'admin',
    // Admin sessions are short: the most powerful accounts sign in again daily.
    jwtExpiresIn: process.env.ADMIN_JWT_EXPIRES_IN || '12h',
    // Admin sessions unused this long are signed out (0 = off).
    idleTimeoutMinutes: numberFromEnvOrZero(process.env.ADMIN_IDLE_TIMEOUT_MINUTES, 30),
    // Seeded super-admin credentials (override in production via env).
    seedName: process.env.ADMIN_SEED_NAME || 'Platform Admin',
    seedEmail: process.env.ADMIN_SEED_EMAIL || 'admin@foodkitchen.rw',
    seedPassword,
    // Public or short: a live server refuses to create the first admin with it.
    seedPasswordIsWeak: seedPassword === PUBLIC_ADMIN_PASSWORD || seedPassword.length < 12,
    // Default platform commission applied when no commission config matches.
    commissionDefaultPercent: numberFromEnvOrZero(
      process.env.PLATFORM_COMMISSION_PERCENT,
      15
    ),
    // Flat handling fee shown on payout estimates (RWF).
    payoutFeeRwf: numberFromEnvOrZero(process.env.PAYOUT_FEE_RWF, 0),
    // Codes sent to the admin's phone for sign-in and money actions.
    otpTtlMinutes: numberFromEnv(process.env.ADMIN_OTP_TTL_MINUTES, 5),
    // The owner's own commission withdrawals.
    owner: {
      maxWithdrawalRwf: numberFromEnv(process.env.OWNER_MAX_WITHDRAWAL_RWF, 500000),
      maxWeeklyRwf: numberFromEnv(process.env.OWNER_MAX_WEEKLY_RWF, 2000000),
      // Share of the commission balance always kept back for refunds/disputes.
      reservePercent: numberFromEnvOrZero(process.env.OWNER_RESERVE_PERCENT, 10),
      // A newly added payout destination can only be used after this wait.
      destinationCooldownHours: numberFromEnvOrZero(
        process.env.OWNER_DESTINATION_COOLDOWN_HOURS,
        48
      ),
      // Service that sends payouts automatically ('manual' = owner transfers).
      payoutProvider: process.env.PAYOUT_PROVIDER || 'manual',
      // Default schedule until the owner saves payout settings (Kigali time):
      // weekday 0=Sun..6=Sat.
      sweep: {
        enabled: process.env.OWNER_SWEEP_ENABLED !== 'false',
        weekday: numberFromEnvOrZero(process.env.OWNER_SWEEP_WEEKDAY, 5),
        hour: numberFromEnvOrZero(process.env.OWNER_SWEEP_HOUR, 9),
        minRwf: numberFromEnvOrZero(process.env.OWNER_SWEEP_MIN_RWF, 5000),
      },
    },
    limits: {
      listDefault: 20,
      listMax: 100,
      complaintsDefault: 20,
      complaintsMax: 100,
      actionsDefault: 25,
      actionsMax: 100,
    },
    // Lightweight in-memory rate limiting for admin API traffic.
    rateLimit: {
      windowMs: numberFromEnv(process.env.ADMIN_RATE_WINDOW_MS, 60 * 1000),
      max: numberFromEnv(process.env.ADMIN_RATE_MAX, 300),
    },
  },
};

module.exports = config;
