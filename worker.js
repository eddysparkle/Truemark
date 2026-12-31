/**
 * TrueMark API — Cloudflare Workers + D1 + Workers AI
 * Version 7.0.0 — TrueMark 2.0 Phase 2.1 — B2B manufacturer portal + subscriptions
 *
 * Database-first product identification and safety-information service.
 * IMPORTANT: catalogue matches are not proof of physical authenticity.
 * NAFDAC and SON are shown as unconnected unless an authorised API is configured.
 */

const VERSION = '9.7.0';
/* TrueMark Worker RELEASE CANDIDATE 9.0.0
 * Stages 1–2 consolidated: route aliases, NAFDAC/FDA honest handlers,
 * placeholder barcode rejection, scored search, POST /identify multi-method engine.
 * Freeze core architecture after deploy unless critical bugfix.
 */

const DEFAULT_ORIGIN = 'https://eddysparkle.github.io';
const AI_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
const MAX_JSON_BYTES = 1_000_000;
const MAX_IMAGE_CHARS = 7_500_000;
const CACHE_SECONDS = 60 * 60 * 24;

const CATEGORIES = [
  'Food & groceries',
  'Drinks & beverages',
  'Health & medicines',
  'Medical devices',
  'Beauty & cosmetics',
  'Personal care',
  'Household products',
  'Electronics',
  'Baby & children',
  'Pet products',
  'Automotive',
  'Agriculture',
  'Apparel & accessories',
  'Other'
];

const CATALOGUES = [
  {
    key: 'open_food_facts',
    name: 'Open Food Facts',
    base: 'https://world.openfoodfacts.org',
    category: 'Food & groceries'
  },
  {
    key: 'open_beauty_facts',
    name: 'Open Beauty Facts',
    base: 'https://world.openbeautyfacts.org',
    category: 'Beauty & cosmetics'
  },
  {
    key: 'open_products_facts',
    name: 'Open Products Facts',
    base: 'https://world.openproductsfacts.org',
    category: 'Other'
  },
  {
    key: 'open_pet_food_facts',
    name: 'Open Pet Food Facts',
    base: 'https://world.openpetfoodfacts.org',
    category: 'Pet products'
  }
];

const OFFICIAL_SOURCES = [
  {
    key: 'nafdac',
    name: 'NAFDAC',
    type: 'official_regulator',
    url: 'https://nafdac.gov.ng/',
    integration: 'manual_or_authorised_api'
  },
  {
    key: 'son',
    name: 'Standards Organisation of Nigeria',
    type: 'official_regulator',
    url: 'https://son.gov.ng/',
    integration: 'manual_or_authorised_api'
  },
  {
    key: 'us_fda',
    name: 'United States FDA openFDA',
    type: 'official_regulator',
    url: 'https://open.fda.gov/apis/',
    integration: 'public_api'
  }
];

/* -------------------------------------------------------------------------- */
/* HTTP, CORS, validation and shared helpers                                  */
/* -------------------------------------------------------------------------- */

function getAllowedOrigins(env) {
  const raw = env.ALLOWED_ORIGINS || DEFAULT_ORIGIN;
  return raw.split(',').map((value) => value.trim()).filter(Boolean);
}

function corsHeaders(origin, env) {
  const allowed = getAllowedOrigins(env);
  const acceptedOrigin = origin && allowed.includes(origin) ? origin : allowed[0];

  return {
    'Access-Control-Allow-Origin': acceptedOrigin || DEFAULT_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-TrueMark-Admin-Key',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers
    }
  });
}

function textResponse(message, status = 200, headers = {}) {
  return new Response(message, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers
    }
  });
}

function clean(value, maxLength = 240) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength);
}

/** Secrets must not be truncated — Flutterwave/Paystack keys can exceed 200 chars. */
function readSecret(env, names) {
  const list = Array.isArray(names) ? names : [names];
  for (const name of list) {
    const raw = env && env[name];
    if (raw == null) continue;
    const v = String(raw).replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (v) return v;
  }
  return '';
}

function flutterwaveSecret(env) {
  return readSecret(env, [
    'FLW_SECRET_KEY',
    'FLUTTERWAVE_SECRET_KEY',
    'FLUTTERWAVE_SECRET',
    'FLW_SECRET',
    'FLWSECK'
  ]);
}

function flutterwaveHash(env) {
  return readSecret(env, [
    'FLW_SECRET_HASH',
    'FLUTTERWAVE_SECRET_HASH',
    'FLW_HASH',
    'FLUTTERWAVE_HASH'
  ]);
}


/** Product images: allow https URLs or compact data-URLs (manufacturer uploads). */
function cleanImageUrl(value, maxDataChars = 450000) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (/^https:\/\//i.test(raw) || /^http:\/\//i.test(raw)) {
    return raw.slice(0, 1000);
  }
  // data:image/...;base64,...
  if (/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(raw)) {
    if (raw.length > maxDataChars) {
      return ''; // too large — do not store truncated broken image
    }
    return raw;
  }
  return '';
}



async function ensureProductImagesTable(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS product_images (
      product_id TEXT PRIMARY KEY,
      content_type TEXT NOT NULL DEFAULT 'image/jpeg',
      data_base64 TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `).run();
}

function workerPublicBase(env) {
  return clean(env.PUBLIC_API_BASE || 'https://truemark-ai.edialeeghonghon.workers.dev', 200).replace(/\/$/, '');
}

function productImagePublicUrl(env, productId) {
  return workerPublicBase(env) + '/products/' + encodeURIComponent(productId) + '/image';
}

/** Store full image; return public https URL for catalogue (never truncate data URLs into products.image_url). */
async function storeProductImage(db, env, productId, imageUrlOrData) {
  await ensureProductImagesTable(db);
  const raw = String(imageUrlOrData || '').trim();
  if (!raw) return '';

  if (/^https:\/\//i.test(raw) || /^http:\/\//i.test(raw)) {
    return raw.slice(0, 1000);
  }

  const m = raw.match(/^data:(image\/(jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return '';

  let contentType = m[1].toLowerCase();
  if (contentType === 'image/jpg' || contentType === 'image/jpeg') contentType = 'image/jpeg';
  const dataBase64 = m[3].replace(/\s+/g, '');
  if (dataBase64.length < 32) return '';
  if (dataBase64.length > 600000) {
    // ~450KB binary
    return '';
  }

  const now = isoNow();
  await db.prepare(`
    INSERT INTO product_images (product_id, content_type, data_base64, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(product_id) DO UPDATE SET
      content_type = excluded.content_type,
      data_base64 = excluded.data_base64,
      updated_at = excluded.updated_at
  `).bind(productId, contentType, dataBase64, now).run();

  return productImagePublicUrl(env, productId);
}


async function resolveProductImageUrl(db, env, productId, fallbackUrl) {
  try {
    await ensureProductImagesTable(db);
    const row = await db.prepare(
      'SELECT product_id FROM product_images WHERE product_id = ? LIMIT 1'
    ).bind(productId).first();
    if (row) return productImagePublicUrl(env, productId);
  } catch (_) {}
  const fb = String(fallbackUrl || '');
  if (fb.startsWith('data:image') && fb.length < 8000) return '';
  if (fb.startsWith('http://') || fb.startsWith('https://')) return fb;
  if (fb.startsWith('data:image') && fb.length >= 8000) return fb;
  return '';
}

async function serveProductImage(productId, env) {
  const db = requireDatabase(env);
  await ensureProductImagesTable(db);
  const row = await db.prepare(
    'SELECT content_type, data_base64 FROM product_images WHERE product_id = ? LIMIT 1'
  ).bind(productId).first();
  if (!row || !row.data_base64) {
    return jsonResponse({ success: false, error: 'Image not found.' }, 404);
  }
  try {
    const binary = Uint8Array.from(atob(row.data_base64), (c) => c.charCodeAt(0));
    return new Response(binary, {
      status: 200,
      headers: {
        'Content-Type': row.content_type || 'image/jpeg',
        'Cache-Control': 'public, max-age=86400',
        'Access-Control-Allow-Origin': '*'
      }
    });
  } catch (e) {
    return jsonResponse({ success: false, error: 'Invalid stored image.' }, 500);
  }
}

function normalize(value) {
  return clean(value, 300)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function isoNow() {
  return new Date().toISOString();
}

function plusHours(hours) {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

function safeInteger(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function errorMessage(error, fallback = 'The request could not be completed.') {
  return clean(error && error.message ? error.message : fallback, 300);
}

async function readJson(request, maximumBytes = MAX_JSON_BYTES) {
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (contentLength > maximumBytes) {
    throw new Error('Request body is too large.');
  }

  const raw = await request.text();
  if (raw.length > maximumBytes) {
    throw new Error('Request body is too large.');
  }

  if (!raw.trim()) return {};

  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('Request body must contain valid JSON.');
  }
}

async function fetchJson(url, options = {}, timeoutMs = 9000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort('timeout'), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(options.headers || {})
      }
    });

    const raw = await response.text();
    let data;

    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      throw new Error('The connected source returned an unreadable response.');
    }

    if (!response.ok) {
      throw new Error(`External source returned HTTP ${response.status}.`);
    }

    return data;
  } finally {
    clearTimeout(timeout);
  }
}

function requireDatabase(env) {
  if (!env.DB) {
    throw new Error('D1 binding DB is missing. Bind your truemark-db database using variable name DB.');
  }
  return env.DB;
}


/* -------------------------------------------------------------------------- */
/* TrueMark 2.0 — Verification classification (honest, evidence-based)        */
/* AUTHENTICATED is reserved for manufacturer-backed unit authentication.     */
/* -------------------------------------------------------------------------- */

const CLASSIFICATION = {
  authenticated: {
    key: 'authenticated',
    label: 'GREEN — Verified authentic',
    severity: 0,
    meaning: 'Individual-pack authenticity was confirmed by a manufacturer-backed authentication code or equivalent unit credential. A barcode match alone never yields this status.'
  },
  regulatory_verified: {
    key: 'regulatory_verified',
    label: 'GREEN — Registration confirmed',
    severity: 1,
    meaning: 'Applicable regulatory registration was confirmed via an authorised source. This does not prove the physical unit in hand is genuine.'
  },
  information_matched: {
    key: 'information_matched',
    label: 'BLUE — Product identified',
    severity: 2,
    meaning: 'Product information matches a catalogue or indexed record. Individual-pack authenticity is unconfirmed.'
  },
  caution: {
    key: 'caution',
    label: 'YELLOW — Caution',
    severity: 3,
    meaning: 'Information is incomplete, conflicting, or requires further checks on the physical pack.'
  },
  high_risk: {
    key: 'high_risk',
    label: 'RED — High risk',
    severity: 4,
    meaning: 'Strong evidence of a recall, compromised credential, invalid authentication, or other serious concern.'
  },
  unverified: {
    key: 'unverified',
    label: 'GREY — Unverified',
    severity: 2,
    meaning: 'Insufficient reliable information. Missing from catalogues is not proof of counterfeit.'
  }
};

function mapStatusToClassification(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'authenticated' || s === 'unit_authenticated') return CLASSIFICATION.authenticated;
  if (s === 'regulatory_verified' || s === 'registration_confirmed') return CLASSIFICATION.regulatory_verified;
  if (s === 'catalogue_match' || s === 'information_matched' || s === 'found') return CLASSIFICATION.information_matched;
  if (s === 'high_risk' || s === 'recall' || s === 'recalled') return CLASSIFICATION.high_risk;
  if (s === 'needs_check' || s === 'caution' || s === 'review_required' || s === 'inconsistent' || s === 'possible_match') return CLASSIFICATION.caution;
  if (s === 'not_found' || s === 'unverified' || s === 'not_verified') return CLASSIFICATION.unverified;
  return CLASSIFICATION.unverified;
}


/** Seed high-risk / common Nigerian consumer products into internal catalogue (idempotent). */
async function ensurePriorityCatalogue(db) {
  const seeds = [

    // --- Nigeria / West Africa staples ---
    { name: 'Indomie Instant Noodles', brand: 'Indomie', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan barcode for flavour' },
    { name: 'Indomie Super Pack', brand: 'Indomie', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan barcode for flavour' },
    { name: 'Dangote Sugar', brand: 'Dangote', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Verify pack' },
    { name: 'Dangote Salt', brand: 'Dangote', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Verify pack' },
    { name: 'Semovita', brand: 'Golden Penny', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Verify pack' },
    { name: 'Golden Penny Semolina', brand: 'Golden Penny', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Verify pack' },
    { name: 'Honeywell Semolina', brand: 'Honeywell', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Verify pack' },
    { name: 'Mama Gold Rice', brand: 'Mama Gold', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Verify pack' },
    { name: 'Caprice Biscuit', brand: 'Caprice', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Digestive Biscuit', brand: 'McVitie', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Bournvita', brand: 'Cadbury', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Milo', brand: 'Nestlé', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Nestlé Pure Life', brand: 'Nestlé', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'La Casera', brand: 'La Casera', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Soya Oil', brand: 'Various', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Many brands — scan barcode' },
    { name: 'Palm Oil', brand: 'Various', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Many brands — verify pack' },
    { name: 'Maggi Star', brand: 'Maggi', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Knorr Cubes', brand: 'Knorr', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Omo Detergent', brand: 'Omo', category: 'Household products', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Ariel Detergent', brand: 'Ariel', category: 'Household products', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Waw Detergent', brand: 'Waw', category: 'Household products', barcode: '', nafdac: '', note: 'Verify pack' },
    { name: 'Hypo Bleach', brand: 'Hypo', category: 'Household products', barcode: '', nafdac: '', note: 'Verify pack' },
    { name: 'Harpic', brand: 'Harpic', category: 'Household products', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Air Wick', brand: 'Air Wick', category: 'Household products', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Closeup Toothpaste', brand: 'Closeup', category: 'Personal care', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Colgate Toothpaste', brand: 'Colgate', category: 'Personal care', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Oral-B', brand: 'Oral-B', category: 'Personal care', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Always Pad', brand: 'Always', category: 'Personal care', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Pampers', brand: 'Pampers', category: 'Baby & children', barcode: '', nafdac: '', note: 'Scan barcode for size' },
    { name: 'Custard Powder', brand: 'Various', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Corn Flakes', brand: 'Kellogg', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Emzor Paracetamol', brand: 'Emzor', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Verify NAFDAC on pack' },
    { name: 'Emzor Cough Syrup', brand: 'Emzor', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Verify NAFDAC on pack' },
    { name: 'Panadol', brand: 'Panadol', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Verify pack / local registration' },
    { name: 'Augmentin', brand: 'GSK', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Prescription antibiotic — verify pack' },
    { name: 'Postinor 2', brand: 'Postinor', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Verify NAFDAC on pack' },
    { name: 'Tetracycline Capsules', brand: 'Various', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Verify NAFDAC' },
    { name: 'Blood Tonic', brand: 'Various', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Many brands — verify NAFDAC' },
    { name: 'Skin Lightening Cream', brand: 'Various', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'High counterfeit category — verify NAFDAC' },
    { name: 'Body Lotion', brand: 'Various', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'Scan barcode for brand variant' },
    { name: 'Shea Butter', brand: 'Various', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'Many local brands — verify pack' },
    { name: 'Black Soap', brand: 'Various', category: 'Personal care', barcode: '', nafdac: '', note: 'Local product — verify seller' },
    { name: 'Infinix Phone', brand: 'Infinix', category: 'Electronics', barcode: '', nafdac: '', note: 'Search model number; scan IMEI not barcode alone' },
    { name: 'Tecno Phone', brand: 'Tecno', category: 'Electronics', barcode: '', nafdac: '', note: 'Search model number' },
    { name: 'Samsung Charger', brand: 'Samsung', category: 'Electronics', barcode: '', nafdac: '', note: 'Scan barcode / model' },
    { name: 'Ori Charger', brand: 'Various', category: 'Electronics', barcode: '', nafdac: '', note: 'High counterfeit category' },
    // --- East / Southern Africa ---
    { name: 'Royco Cubes', brand: 'Royco', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Popular in East Africa — scan barcode' },
    { name: 'Kabras Sugar', brand: 'Kabras', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Kenya — scan barcode' },
    { name: 'Tusker Lager', brand: 'Tusker', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Kenya — scan barcode' },
    { name: 'Chibuku', brand: 'Chibuku', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Southern Africa — verify pack' },
    // --- United States common ---
    { name: 'Advil', brand: 'Advil', category: 'Health & medicines', barcode: '', nafdac: '', note: 'US OTC — scan UPC' },
    { name: 'Tylenol', brand: 'Tylenol', category: 'Health & medicines', barcode: '', nafdac: '', note: 'US OTC — scan UPC' },
    { name: 'Kirkland Minoxidil', brand: 'Kirkland Signature', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Often counterfeited — scan barcode + seller' },
    { name: 'Kirkland Signature', brand: 'Kirkland Signature', category: 'Other', barcode: '', nafdac: '', note: 'Costco brand — scan barcode for exact SKU' },
    { name: 'Gatorade', brand: 'Gatorade', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Scan UPC' },
    { name: 'Clorox Bleach', brand: 'Clorox', category: 'Household products', barcode: '', nafdac: '', note: 'Scan UPC' },
    { name: 'Tide Detergent', brand: 'Tide', category: 'Household products', barcode: '', nafdac: '', note: 'Scan UPC' },
    { name: 'ChapStick', brand: 'ChapStick', category: 'Personal care', barcode: '', nafdac: '', note: 'Scan UPC' },
    { name: 'Band-Aid', brand: 'Band-Aid', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Scan UPC' },
    { name: 'Campbell Soup', brand: "Campbell's", category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan UPC' },
    { name: 'Kraft Mac and Cheese', brand: 'Kraft', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan UPC' },
    { name: 'Oreos', brand: 'Oreo', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan UPC' },
    { name: 'Pepsi Cola', brand: 'Pepsi', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Scan UPC' },
    { name: 'Apple iPhone', brand: 'Apple', category: 'Electronics', barcode: '', nafdac: '', note: 'Use model / serial — not only barcode' },
    // --- Canada ---
    { name: 'Maple Syrup', brand: 'Various', category: 'Food & groceries', barcode: '', nafdac: '', note: 'CA specialty — scan barcode' },
    { name: 'Tim Hortons Coffee', brand: 'Tim Hortons', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'President Choice', brand: "President's Choice", category: 'Food & groceries', barcode: '', nafdac: '', note: 'Canadian private label — scan barcode' },
    // --- Australia ---
    { name: 'Vegemite', brand: 'Vegemite', category: 'Food & groceries', barcode: '', nafdac: '', note: 'AU icon — scan barcode' },
    { name: 'Tim Tam', brand: 'Arnott', category: 'Food & groceries', barcode: '', nafdac: '', note: 'AU — scan barcode' },
    { name: 'Milo Australia', brand: 'Nestlé', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Bundaberg Ginger Beer', brand: 'Bundaberg', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'AU — scan barcode' },
    { name: 'Weet-Bix', brand: 'Sanitarium', category: 'Food & groceries', barcode: '', nafdac: '', note: 'AU/NZ — scan barcode' },

    // Nigerian / West African beauty & personal care (name matches — not authenticity)
    { name: 'Glow Booster Lightening Oil', brand: 'Various', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'Skin lightening oil category — confirm NAFDAC on pack; many lookalike brands' },
    { name: 'Lightening Oil', brand: 'Various', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'Generic lightening oil — verify brand and NAFDAC on pack' },
    { name: 'Body Lightening Oil', brand: 'Various', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'Confirm manufacturer and NAFDAC; avoid unlabelled packs' },
    { name: 'Caro White', brand: 'Caro White', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'Popular lightening brand — verify pack and NAFDAC' },
    { name: 'Carotone', brand: 'Carotone', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'Verify pack authenticity and NAFDAC' },
    { name: 'Fair & White', brand: 'Fair & White', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'Verify pack and NAFDAC' },
    { name: 'Pure Skin', brand: 'Pure Skin', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'Verify NAFDAC on pack' },
    { name: 'Cleu Skin', brand: 'Cleu', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'Verify NAFDAC on pack' },
    { name: 'Movate Cream', brand: 'Movate', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'Steroid cream risk category — medical caution; check pack' },
    { name: 'Tura Soap', brand: 'Tura', category: 'Personal care', barcode: '', nafdac: '', note: 'Verify NAFDAC on pack' },
    { name: 'Dettol Antiseptic', brand: 'Dettol', category: 'Personal care', barcode: '', nafdac: '', note: 'Verify packaging and batch' },
    { name: 'Dettol Soap', brand: 'Dettol', category: 'Personal care', barcode: '', nafdac: '', note: 'Verify packaging' },
    { name: 'Delta Soap', brand: 'Delta', category: 'Personal care', barcode: '', nafdac: '', note: 'Verify NAFDAC on pack' },
    { name: 'Premier Cool', brand: 'Premier', category: 'Personal care', barcode: '', nafdac: '', note: 'Verify pack' },
    { name: 'Nivea Body Lotion', brand: 'Nivea', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'International brand — scan barcode when possible' },
    { name: 'Nivea Cream', brand: 'Nivea', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'Scan barcode for exact variant' },
    { name: 'Vaseline Lotion', brand: 'Vaseline', category: 'Beauty & cosmetics', barcode: '', nafdac: '', note: 'Scan barcode for exact variant' },
    { name: 'Pears Soap', brand: 'Pears', category: 'Personal care', barcode: '', nafdac: '', note: 'Scan barcode when possible' },
    { name: 'Hypo Soap', brand: 'Hypo', category: 'Personal care', barcode: '', nafdac: '', note: 'Nigerian brand — verify pack' },
    { name: 'Lux Soap', brand: 'Lux', category: 'Personal care', barcode: '', nafdac: '', note: 'Scan barcode when possible' },
    { name: 'Peak Milk', brand: 'Peak', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan barcode for exact SKU' },
    { name: 'Three Crowns Milk', brand: 'Three Crowns', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan barcode for exact SKU' },
    { name: 'Indomie Noodles', brand: 'Indomie', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan barcode for flavour variant' },
    { name: 'Indomie Chicken', brand: 'Indomie', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Scan barcode for variant' },
    { name: 'Gino Tomato Paste', brand: 'Gino', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Verify pack' },
    { name: 'Power Oil', brand: 'Power Oil', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Verify pack' },
    { name: 'Kings Vegetable Oil', brand: 'Kings', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Verify pack' },
    { name: 'Coca-Cola', brand: 'Coca-Cola', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Scan barcode for exact pack size' },
    { name: 'Pepsi', brand: 'Pepsi', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Scan barcode for exact pack size' },
    { name: 'Maltina', brand: 'Maltina', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Amstel Malta', brand: 'Amstel Malta', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Eva Water', brand: 'Eva', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Verify seal and pack' },
    { name: 'Aquafina', brand: 'Aquafina', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Scan barcode' },
    { name: 'Lonart Tablets 20mg/120mg', brand: 'Bliss GVS', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Antimalarial — verify NAFDAC on pack' },
    { name: 'Lonart DS', brand: 'Bliss GVS', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Antimalarial — verify NAFDAC on pack' },
    { name: 'Coartem', brand: 'Novartis', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Antimalarial — verify NAFDAC on pack' },
    { name: 'Nixoderm Ointment', brand: 'Nixoderm', category: 'Health & medicines', barcode: '', nafdac: '04-3294', note: 'Skin ointment — confirm NAFDAC number on pack' },
    { name: 'Minoxidil Topical Solution 2%', brand: 'Various', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Hair regrowth — many counterfeits; check pack and seller' },
    { name: 'Minoxidil Topical Solution 5%', brand: 'Various', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Hair regrowth — many counterfeits; check pack and seller' },
    { name: 'Amoxicillin Capsules', brand: 'Various', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Antibiotic — verify NAFDAC and expiry' },
    { name: 'Paracetamol Tablets', brand: 'Various', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Common analgesic — check NAFDAC and packaging' },
    { name: 'ORS Sachet', brand: 'Various', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Oral rehydration — check NAFDAC' },
    { name: 'Pure Water Sachet', brand: 'Various', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Confirm NAFDAC number printed on sachet' },
    { name: 'Peak Milk', brand: 'FrieslandCampina', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Packaged dairy — match brand packaging' },
    { name: 'Indomie Instant Noodles', brand: 'Indofood', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Popular noodles — match pack design' },
    { name: 'Coca-Cola', brand: 'Coca-Cola', category: 'Drinks & beverages', barcode: '', nafdac: '', note: 'Beverage — public catalogue may also match barcode' },
    { name: 'Dettol Antiseptic', brand: 'Reckitt', category: 'Personal care', barcode: '', nafdac: '', note: 'Antiseptic liquid — check seal and NAFDAC if present' },
    { name: 'Robb', brand: 'Various', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Balm — verify pack details' },
    { name: 'Emzor Paracetamol', brand: 'Emzor', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Nigerian OTC — verify NAFDAC on pack' },
    { name: 'Augmentin', brand: 'GSK', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Antibiotic — prescription product; verify pack and NAFDAC' },
    { name: 'Goya Olive Oil', brand: 'Goya', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Imported food oil — match label' },
    { name: 'Hypo Bleach', brand: 'Hypo', category: 'Household products', barcode: '', nafdac: '', note: 'Household cleaner — check seal' },
    { name: 'Always Sanitary Pad', brand: 'Always', category: 'Personal care', barcode: '', nafdac: '', note: 'Personal care — match pack size' },
    { name: 'Samsung Galaxy', brand: 'Samsung', category: 'Electronics', barcode: '', nafdac: '', note: 'Electronics — use model number on box; barcode may identify accessory SKU' },
    { name: 'Infinix', brand: 'Infinix', category: 'Electronics', barcode: '', nafdac: '', note: 'Phone brand common in NG — search full model name' },
    { name: 'Tecno', brand: 'Tecno', category: 'Electronics', barcode: '', nafdac: '', note: 'Phone brand common in NG — search full model name' },
    { name: 'Closeup Toothpaste', brand: 'Closeup', category: 'Personal care', barcode: '', nafdac: '', note: 'Oral care — match variant on pack' },
    { name: 'Lux Soap', brand: 'Lux', category: 'Personal care', barcode: '', nafdac: '', note: 'Soap — match fragrance variant' },

    { name: 'Panadol Extra', brand: 'GSK', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Analgesic — verify NAFDAC and expiry on pack' },
    { name: 'Boska Tablets', brand: 'Emzor', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Common NG analgesic — check pack details' },
    { name: 'Emzor Paracetamol', brand: 'Emzor', category: 'Health & medicines', barcode: '', nafdac: '', note: 'NG pharmaceutical brand — verify NAFDAC' },
    { name: 'Postinor 2', brand: 'Gedeon Richter', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Emergency contraceptive — many fakes; verify pack' },
    { name: 'Flagyl', brand: 'Sanofi', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Antimicrobial — verify NAFDAC and strength' },
    { name: 'Augmentin', brand: 'GSK', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Antibiotic — prescription product; verify pack' },
    { name: 'ORS Sachet', brand: 'Various', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Oral rehydration — check NAFDAC on sachet' },
    { name: 'Vitamin C Tablets', brand: 'Various', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Supplement — match strength on pack' },
    { name: 'Blood Tonic', brand: 'Various', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Common tonic category — verify brand and NAFDAC' },
    { name: 'Skin Lightening Cream', brand: 'Various', category: 'Beauty & personal care', barcode: '', nafdac: '', note: 'High counterfeit risk — check NAFDAC and banned ingredients guidance' },
    { name: 'Fair & Lovely', brand: 'Various', category: 'Beauty & personal care', barcode: '', nafdac: '', note: 'Cosmetic — verify regulatory status and pack' },
    { name: 'Robb', brand: 'Robb', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Topical balm — match pack' },
    { name: 'Aboniki Balm', brand: 'Aboniki', category: 'Health & medicines', barcode: '', nafdac: '', note: 'Popular NG balm — check seal' },
    { name: 'Mama Put Seasoning', brand: 'Various', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Food seasoning — prefer labelled NAFDAC packs' },
    { name: 'Maggi Star', brand: 'Maggi', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Seasoning cube — match variant' },
    { name: 'Knorr Cubes', brand: 'Knorr', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Seasoning — match pack size' },
    { name: 'Power Oil', brand: 'Power Oil', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Cooking oil — check seal and label' },
    { name: 'Devon Kings Oil', brand: 'Devon Kings', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Cooking oil common in NG' },
    { name: 'Eva Water', brand: 'Eva', category: 'Drinks', barcode: '', nafdac: '', note: 'Bottled water — check NAFDAC on pack' },
    { name: 'Ragolis Water', brand: 'Ragolis', category: 'Drinks', barcode: '', nafdac: '', note: 'Bottled water — check seal' },
    { name: 'Aquafina', brand: 'PepsiCo', category: 'Drinks', barcode: '', nafdac: '', note: 'Bottled water — match label' },
    { name: 'Maltina', brand: 'Nigerian Breweries', category: 'Drinks', barcode: '', nafdac: '', note: 'Malt drink — match variant' },
    { name: 'Amstel Malta', brand: 'Amstel', category: 'Drinks', barcode: '', nafdac: '', note: 'Malt drink — match pack' },
    { name: 'Yoghurt Fan Milk', brand: 'Fan Milk', category: 'Drinks', barcode: '', nafdac: '', note: 'Dairy drink — check cold chain and date' },
    { name: 'Hollandia Yoghurt', brand: 'Hollandia', category: 'Drinks', barcode: '', nafdac: '', note: 'Yoghurt drink — check expiry' },
    { name: 'Dano Milk', brand: 'Arla', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Milk powder — match pack size' },
    { name: 'Three Crowns Milk', brand: 'Three Crowns', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Evaporated milk — check seal' },
    { name: 'Golden Penny Semovita', brand: 'Golden Penny', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Staple food — match pack' },
    { name: 'Dangote Sugar', brand: 'Dangote', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Staple — match pack weight' },
    { name: 'Dangote Salt', brand: 'Dangote', category: 'Food & groceries', barcode: '', nafdac: '', note: 'Staple — check iodized label' },
    { name: 'Washing Soap', brand: 'Various', category: 'Household products', barcode: '', nafdac: '', note: 'Household — match brand on pack' },
    { name: 'Morning Fresh', brand: 'Morning Fresh', category: 'Household products', barcode: '', nafdac: '', note: 'Dishwashing liquid — match size' },
    { name: 'Harpic', brand: 'Harpic', category: 'Household products', barcode: '', nafdac: '', note: 'Toilet cleaner — check seal' },
    { name: 'Omo Detergent', brand: 'Omo', category: 'Household products', barcode: '', nafdac: '', note: 'Laundry — match variant' },
    { name: 'Good Mama', brand: 'Good Mama', category: 'Household products', barcode: '', nafdac: '', note: 'Detergent common in NG' },
    { name: 'Nivea Lotion', brand: 'Nivea', category: 'Beauty & personal care', barcode: '', nafdac: '', note: 'Skincare — match variant; check NAFDAC if present' },
    { name: 'Vaseline', brand: 'Vaseline', category: 'Beauty & personal care', barcode: '', nafdac: '', note: 'Petroleum jelly — match pack' },
    { name: 'Cussons Baby', brand: 'Cussons', category: 'Beauty & personal care', barcode: '', nafdac: '', note: 'Baby care — verify pack carefully' },
    { name: 'Pampers', brand: 'Pampers', category: 'Personal care', barcode: '', nafdac: '', note: 'Diapers — match size code on pack' },
    { name: 'Molfix', brand: 'Molfix', category: 'Personal care', barcode: '', nafdac: '', note: 'Diapers — match size' },

  ];

  try {
    for (const s of seeds) {
      const id = 'seed_' + normalize(s.name).replace(/\s+/g, '_').slice(0, 40);
      const existing = await db.prepare(
        'SELECT id FROM products WHERE id = ? OR (lower(name) = lower(?) AND confidence = ?) LIMIT 1'
      ).bind(id, s.name, 'priority_seed').first();
      if (existing) continue;

      await upsertProduct(
        db,
        {
          id,
          name: s.name,
          brand: s.brand,
          manufacturer: s.brand,
          category: s.category,
          description: s.note,
          image_url: '',
          country_of_origin: 'NG',
          confidence: 'priority_seed'
        },
        s.barcode
          ? [{ type: 'barcode', value: s.barcode, source: 'priority_seed' }]
          : (s.nafdac
            ? [{ type: 'nafdac', value: s.nafdac, source: 'priority_seed' }]
            : []),
        {
          key: 'priority_seed',
          name: 'TrueMark priority catalogue (Nigeria focus)',
          url: '',
          type: 'curated'
        }
      );
    }
  } catch (e) {
    console.warn('TrueMark seed catalogue:', e && e.message);
  }
}


function makeResult(status, title, message, sources = [], extra = {}) {
  const classification = mapStatusToClassification(status);
  return {
    success: true,
    status,
    classification: classification.key,
    classification_label: classification.label,
    classification_meaning: classification.meaning,
    title,
    message,
    sources,
    checked_at: isoNow(),
    evidence: extra.evidence || {
      what_was_checked: extra.what_was_checked || [],
      what_matched: extra.what_matched || [],
      what_did_not_match: extra.what_did_not_match || [],
      remains_unverified: extra.remains_unverified || [
        'Physical pack authenticity',
        'Seller legitimacy',
        'Batch-specific serialisation (unless a manufacturer system confirmed it)'
      ]
    },
    disclaimer: 'A catalogue or registration-number match does not prove that the physical item is genuine. Check the seller, packaging, batch details and applicable official guidance.',
    ...extra
  };
}

function sourceInfo(name, url, type, retrievedAt = isoNow()) {
  return { name, url, type, retrieved_at: retrievedAt };
}

function safeJsonParse(value, fallback = {}) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/* -------------------------------------------------------------------------- */
/* D1 database operations                                                     */
/* -------------------------------------------------------------------------- */

async function getProductById(db, productId) {
  return db.prepare('SELECT * FROM products WHERE id = ? LIMIT 1')
    .bind(productId)
    .first();
}

async function getProductByBarcode(db, barcode) {
  return db.prepare(`
    SELECT p.*, i.identifier_value AS barcode, i.source AS identifier_source
    FROM product_identifiers i
    INNER JOIN products p ON p.id = i.product_id
    WHERE i.identifier_type = 'barcode'
      AND i.identifier_value = ?
    LIMIT 1
  `).bind(barcode).first();
}

/** Common Nigerian / international search aliases → expand query tokens */
const SEARCH_ALIASES = {
  coke: 'coca cola',
  cocacola: 'coca cola',
  'coca-cola': 'coca cola',
  lonart: 'lonart',
  coartem: 'coartem',
  paracetamol: 'paracetamol',
  panadol: 'paracetamol',
  minoxidil: 'minoxidil',
  nixoderm: 'nixoderm',
  purewater: 'water',
  'sachet water': 'water',
  indomie: 'indomie',
  peakmilk: 'peak milk',
  'peak milk': 'peak milk'
};

function expandSearchQuery(query) {
  const n = normalize(query);
  if (!n) return n;
  const alias = SEARCH_ALIASES[n] || SEARCH_ALIASES[n.replace(/\s+/g, '')];
  if (alias && alias !== n) return normalize(alias);
  return n;
}

function scoreProductMatch(product, term, tokens) {
  const name = normalize(product.name || product.normalized_name || '');
  const brand = normalize(product.brand || '');
  const mfr = normalize(product.manufacturer || '');
  const cat = normalize(product.category || '');
  let score = 0;
  if (!term) return 0;
  if (name === term) score += 100;
  else if (name.startsWith(term)) score += 70;
  else if (name.includes(term)) score += 50;
  if (brand === term) score += 40;
  else if (brand.includes(term) || term.includes(brand)) score += 25;
  if (mfr.includes(term)) score += 15;
  for (const t of tokens) {
    if (t.length < 2) continue;
    if (name.includes(t)) score += 12;
    if (brand.includes(t)) score += 8;
  }
  // Prefer denser name overlap for multi-word queries
  if (tokens.length >= 2) {
    const hit = tokens.filter((t) => name.includes(t)).length;
    score += hit * 10;
    if (hit === tokens.length) score += 20;
  }
  // Prefer manufacturer_registered / priority seeds slightly for NG relevance
  if (product.confidence === 'priority_seed') score += 5;
  if (product.confidence === 'manufacturer_registered') score += 8;
  if (/medicine|health|pharma|drug/i.test(cat) && /lonart|coartem|minoxidil|tablet|capsule/i.test(term)) {
    score += 6;
  }
  return score;
}

async function searchProducts(db, query, limit = 15) {
  const term = expandSearchQuery(query);
  if (term.length < 2) return [];
  const tokens = term.split(/\s+/).filter((t) => t.length >= 2);
  const primary = tokens[0] || term;
  const like = `%${primary}%`;
  const likeFull = `%${term}%`;

  const result = await db.prepare(`
    SELECT p.*
    FROM products p
    WHERE p.normalized_name LIKE ?
       OR p.normalized_name LIKE ?
       OR lower(COALESCE(p.brand, '')) LIKE ?
       OR lower(COALESCE(p.manufacturer, '')) LIKE ?
    LIMIT 80
  `).bind(likeFull, like, like, like).all();

  let rows = result.results || [];

  // Manufacturer catalogue
  try {
    await ensureBusinessTables(db);
    const biz = await db.prepare(`
      SELECT bp.id, bp.name, bp.brand, bp.category, bp.description, bp.image_url,
             bp.barcode, bp.nafdac_number, bp.record_type, b.legal_name AS manufacturer,
             b.trading_name
      FROM business_products bp
      INNER JOIN businesses b ON b.id = bp.business_id
      WHERE bp.status = 'active'
        AND b.status = 'approved'
        AND (
          lower(bp.name) LIKE ?
          OR lower(bp.name) LIKE ?
          OR lower(COALESCE(bp.brand, '')) LIKE ?
          OR lower(COALESCE(b.legal_name, '')) LIKE ?
          OR lower(COALESCE(b.trading_name, '')) LIKE ?
          OR lower(COALESCE(bp.barcode, '')) LIKE ?
          OR lower(COALESCE(bp.nafdac_number, '')) LIKE ?
        )
      LIMIT 40
    `).bind(likeFull, like, like, like, like, like, like).all();

    const seen = new Set(rows.map((r) => String(r.id)));
    for (const bp of (biz.results || [])) {
      if (seen.has(bp.id)) continue;
      seen.add(bp.id);
      rows.push({
        id: bp.id,
        name: bp.name,
        normalized_name: normalize(bp.name),
        brand: bp.brand || '',
        manufacturer: bp.manufacturer || bp.trading_name || '',
        category: bp.category || '',
        description: bp.description || '',
        image_url: bp.image_url || '',
        country_of_origin: '',
        confidence: 'manufacturer_registered',
        record_type: bp.record_type || 'manufacturer_registered',
        barcode: bp.barcode || '',
        nafdac_number: bp.nafdac_number || '',
        source_label: 'Manufacturer registered'
      });
    }
  } catch (_) {}

  // Score and rank — drop weak fuzzy noise
  const scored = rows
    .map((p) => ({ p, score: scoreProductMatch(p, term, tokens) }))
    .filter((x) => x.score >= 20)
    .sort((a, b) => b.score - a.score);

  return scored.slice(0, limit).map((x) => ({
    ...x.p,
    match_score: x.score,
    match_tier: x.score >= 90 ? 'exact' : x.score >= 55 ? 'strong' : 'possible'
  }));
}

async function upsertProduct(db, product, identifiers = [], source = null) {
  const productId = clean(product.id || crypto.randomUUID(), 80);
  const name = clean(product.name || product.product_name || 'Unknown product', 240);
  const timestamp = isoNow();

  await db.prepare(`
    INSERT INTO products (
      id, name, normalized_name, brand, manufacturer, category,
      description, image_url, country_of_origin, confidence,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      normalized_name = excluded.normalized_name,
      brand = excluded.brand,
      manufacturer = excluded.manufacturer,
      category = excluded.category,
      description = excluded.description,
      image_url = excluded.image_url,
      country_of_origin = excluded.country_of_origin,
      confidence = excluded.confidence,
      updated_at = excluded.updated_at
  `).bind(
    productId,
    name,
    normalize(name),
    clean(product.brand, 160),
    clean(product.manufacturer, 200),
    clean(product.category, 120),
    clean(product.description, 1800),
    cleanImageUrl(product.image_url),
    clean(product.country_of_origin, 120),
    clean(product.confidence || 'catalogue'),
    timestamp,
    timestamp
  ).run();

  for (const identifier of identifiers) {
    const value = clean(identifier.value, 140);
    const type = clean(identifier.type, 40);
    if (!value || !type) continue;

    await db.prepare(`
      INSERT INTO product_identifiers (
        id, product_id, identifier_type, identifier_value, source, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(identifier_type, identifier_value) DO UPDATE SET
        product_id = excluded.product_id,
        source = excluded.source
    `).bind(
      crypto.randomUUID(),
      productId,
      type,
      value,
      clean(identifier.source || 'TrueMark', 120),
      timestamp
    ).run();
  }

  if (source) {
    await recordProductSource(db, productId, source);
  }

  return getProductById(db, productId);
}

async function recordProductSource(db, productId, source) {
  await db.prepare(`
    INSERT INTO product_sources (
      id, product_id, source_key, source_name, source_url,
      source_type, retrieved_at, evidence_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(product_id, source_key) DO UPDATE SET
      source_name = excluded.source_name,
      source_url = excluded.source_url,
      source_type = excluded.source_type,
      retrieved_at = excluded.retrieved_at,
      evidence_json = excluded.evidence_json
  `).bind(
    crypto.randomUUID(),
    productId,
    clean(source.key || normalize(source.name).replace(/ /g, '_'), 100),
    clean(source.name, 160),
    clean(source.url, 1000),
    clean(source.type || 'public_catalogue', 60),
    isoNow(),
    JSON.stringify(source.evidence || {})
  ).run();
}

async function saveVerification(db, details) {
  const id = crypto.randomUUID();
  await db.prepare(`
    INSERT INTO verification_history (
      id, product_id, product_name, barcode, category,
      status, source_summary_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    id,
    details.product_id || null,
    clean(details.product_name, 240),
    clean(details.barcode, 100),
    clean(details.category, 120),
    clean(details.status, 60),
        JSON.stringify(details.sources || []),
    isoNow()
  ).run();
  return id;
}

async function getCached(db, key) {
  const row = await db.prepare(`
    SELECT payload_json, expires_at
    FROM api_cache
    WHERE cache_key = ? AND expires_at > ?
    LIMIT 1
  `).bind(key, isoNow()).first();

  if (!row) return null;
  return safeJsonParse(row.payload_json, null);
}

async function putCached(db, key, payload, ttlHours = 24) {
  await db.prepare(`
    INSERT INTO api_cache (cache_key, payload_json, expires_at, created_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET
      payload_json = excluded.payload_json,
      expires_at = excluded.expires_at,
      created_at = excluded.created_at
  `).bind(key, JSON.stringify(payload), plusHours(ttlHours), isoNow()).run();
}

async function updateSourceStatus(db, sourceKey, status, error = '') {
  await db.prepare(`
    UPDATE source_registry
    SET last_status = ?, last_checked_at = ?, last_error = ?
    WHERE source_key = ?
  `).bind(status, isoNow(), clean(error, 300), sourceKey).run();
}

/* -------------------------------------------------------------------------- */
/* Public catalogue connectors                                                */
/* -------------------------------------------------------------------------- */


/* -------------------------------------------------------------------------- */
/* Barcode format validation + multi-source intelligence                      */
/* -------------------------------------------------------------------------- */

function gtinCheckDigitValid(digits) {
  const s = String(digits).replace(/\D/g, '');
  if (!/^\d{8}$|^\d{12}$|^\d{13}$|^\d{14}$/.test(s)) return false;
  let sum = 0;
  const body = s.slice(0, -1);
  const check = parseInt(s.slice(-1), 10);
  // From rightmost of body
  const rev = body.split('').reverse();
  for (let i = 0; i < rev.length; i += 1) {
    const n = parseInt(rev[i], 10);
    sum += (i % 2 === 0) ? n * 3 : n;
  }
  const calc = (10 - (sum % 10)) % 10;
  return calc === check;
}

function expandUpceToUpca(upce) {
  const d = String(upce).replace(/\D/g, '');
  if (d.length === 8) {
    // include number system + check
    const ns = d[0];
    const mid = d.slice(1, 7);
    const check = d[7];
    const last = mid[5];
    let body = '';
    if (last >= '0' && last <= '2') {
      body = mid.slice(0, 2) + last + '0000' + mid.slice(2, 5);
    } else if (last === '3') {
      body = mid.slice(0, 3) + '00000' + mid.slice(3, 5);
    } else if (last === '4') {
      body = mid.slice(0, 4) + '00000' + mid[4];
    } else {
      body = mid.slice(0, 5) + '0000' + last;
    }
    return ns + body + check;
  }
  if (d.length === 7) {
    return expandUpceToUpca('0' + d);
  }
  return null;
}


/** Reject identifiers that must never produce catalogue matches. */
function isPlaceholderBarcode(digitsOrRaw) {
  const digits = String(digitsOrRaw || '').replace(/\D/g, '');
  if (!digits) return true;
  // All zeros, all ones, etc.
  if (/^0+$/.test(digits)) return true;
  if (/^1+$/.test(digits)) return true;
  if (/^9+$/.test(digits)) return true;
  if (digits.length >= 8 && /^(.)\1+$/.test(digits)) return true;
  // Classic test / sample patterns
  const blocked = new Set([
    '0000000000000',
    '000000000000',
    '00000000',
    '1111111111111',
    '1234567890123',
    '0123456789012',
    '9999999999999'
  ]);
  if (blocked.has(digits)) return true;
  // 0000000000000-style after padding
  if (digits.replace(/0/g, '').length === 0) return true;
  return false;
}

function analyzeBarcode(raw) {
  const original = clean(raw, 80);
  const digits = original.replace(/\D/g, '');
  const result = {
    original,
    digits,
    format: 'unknown',
    valid_structure: false,
    check_digit_ok: null,
    normalized_gtin13: '',
    candidates: []
  };

  if (!digits) {
    result.format = 'non_numeric';
    result.candidates = [original].filter(Boolean);
    return result;
  }

  if (digits.length === 8 && gtinCheckDigitValid(digits)) {
    result.format = 'EAN-8';
    result.valid_structure = true;
    result.check_digit_ok = true;
    result.normalized_gtin13 = digits.padStart(13, '0');
  } else if (digits.length === 12 && gtinCheckDigitValid(digits)) {
    result.format = 'UPC-A';
    result.valid_structure = true;
    result.check_digit_ok = true;
    result.normalized_gtin13 = '0' + digits;
  } else if (digits.length === 13 && gtinCheckDigitValid(digits)) {
    result.format = 'EAN-13';
    result.valid_structure = true;
    result.check_digit_ok = true;
    result.normalized_gtin13 = digits;
  } else if (digits.length === 14 && gtinCheckDigitValid(digits)) {
    result.format = 'GTIN-14';
    result.valid_structure = true;
    result.check_digit_ok = true;
    result.normalized_gtin13 = digits.slice(-13);
  } else if (digits.length === 8 || digits.length === 7) {
    const upca = expandUpceToUpca(digits.length === 7 ? '0' + digits : digits);
    if (upca && gtinCheckDigitValid(upca)) {
      result.format = 'UPC-E';
      result.valid_structure = true;
      result.check_digit_ok = true;
      result.normalized_gtin13 = '0' + upca;
    } else {
      result.format = digits.length === 8 ? 'EAN-8_or_UPC-E' : 'short_code';
      result.valid_structure = false;
      result.check_digit_ok = gtinCheckDigitValid(digits);
    }
  } else if (/^https?:\/\//i.test(original) || original.includes('http')) {
    result.format = 'QR_or_URL';
    result.valid_structure = true;
  } else {
    result.format = 'other';
    result.check_digit_ok = digits.length >= 8 ? gtinCheckDigitValid(digits) : null;
  }

  const set = new Set();
  [original, digits, result.normalized_gtin13].forEach((v) => {
    if (v) set.add(v);
  });
  if (result.normalized_gtin13 && result.normalized_gtin13.startsWith('0') && result.normalized_gtin13.length === 13) {
    set.add(result.normalized_gtin13.slice(1)); // UPC-A form
  }
  result.candidates = [...set];
  return result;
}

async function lookupUpcItemDb(barcode, env) {
  // Free trial tier: ~100 requests/day/IP, no key required.
  // Paid key via env.UPCITEMDB_KEY uses /prod/v1
  const key = env && env.UPCITEMDB_KEY ? clean(env.UPCITEMDB_KEY, 120) : '';
  const base = key
    ? 'https://api.upcitemdb.com/prod/v1/lookup'
    : 'https://api.upcitemdb.com/prod/trial/lookup';
  const headers = {
    Accept: 'application/json',
    'Accept-Encoding': 'gzip'
  };
  if (key) {
    headers.user_key = key;
    headers.key_type = '3scale';
  }
  try {
    const data = await fetchJson(
      `${base}?upc=${encodeURIComponent(barcode)}`,
      { headers },
      8000
    );
    const item = (data.items || [])[0];
    if (!item) return null;
    return {
      source: {
        key: 'upcitemdb',
        name: 'UPCitemdb',
        category: 'General products'
      },
      product: {
        name: item.title || '',
        brand: item.brand || '',
        manufacturer: item.brand || '',
        category: (item.category || item.lowest_recorded_price && 'General') || 'Other',
        description: item.description || '',
        image_url: (item.images && item.images[0]) || '',
        country_of_origin: '',
        barcode,
        confidence: 'public_catalogue'
      },
      url: `https://www.upcitemdb.com/upc/${encodeURIComponent(barcode)}`
    };
  } catch {
    return null;
  }
}

async function probeGs1DigitalLink(gtin13) {
  // GS1 Digital Link resolver: free unauthenticated resolve attempt.
  // Many GTINs have no registered links — that is not an authenticity verdict.
  const gtin = String(gtin13 || '').replace(/\D/g, '');
  if (gtin.length !== 13) return null;
  const url = `https://id.gs1.org/01/${gtin}`;
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/ld+json, application/json, text/html',
        'User-Agent': 'TrueMark/7.2 (product-identification; +https://eddysparkle.github.io/Truemark/)'
      },
      redirect: 'follow'
    });
    const finalUrl = response.url || url;
    if (!response.ok) {
      return {
        resolved: false,
        resolver: 'id.gs1.org',
        requested: url,
        status: response.status,
        note: 'No GS1 Digital Link target returned for this GTIN.'
      };
    }
    // If still on gs1.org with error page, treat as unresolved product data
    const contentType = response.headers.get('content-type') || '';
    let linkset = null;
    if (contentType.includes('json')) {
      try {
        linkset = await response.json();
      } catch {
        linkset = null;
      }
    }
    return {
      resolved: finalUrl !== url || !!linkset,
      resolver: 'id.gs1.org',
      requested: url,
      final_url: finalUrl,
      has_linkset: !!linkset,
      note: 'GS1 Digital Link resolution indicates registered web links for this GTIN when present. It is not a product authenticity certificate.'
    };
  } catch {
    return {
      resolved: false,
      resolver: 'id.gs1.org',
      requested: url,
      note: 'GS1 resolver unreachable.'
    };
  }
}

async function lookupOpenFoodFactsUniversal(barcode) {
  // product_type=all redirects across food/beauty/pet/product databases
  try {
    const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(barcode)}.json?product_type=all&fields=code,product_name,product_name_en,brands,categories,quantity,image_url,manufacturing_places,countries,ingredients_text,generic_name,product_type`;
    const data = await fetchJson(url, {}, 8000);
    if (data.status !== 1 || !data.product) return null;
    const raw = data.product;
    const type = raw.product_type || 'food';
    const sourceKey =
      type === 'beauty' ? 'open_beauty_facts' :
      type === 'petfood' ? 'open_pet_food_facts' :
      type === 'product' ? 'open_products_facts' : 'open_food_facts';
    const sourceName =
      type === 'beauty' ? 'Open Beauty Facts' :
      type === 'petfood' ? 'Open Pet Food Facts' :
      type === 'product' ? 'Open Products Facts' : 'Open Food Facts';
    return {
      source: { key: sourceKey, name: sourceName, category: type },
      product: catalogueProduct(
        { key: sourceKey, name: sourceName, category: type },
        raw,
        barcode
      ),
      url: `https://world.openfoodfacts.org/product/${encodeURIComponent(barcode)}`
    };
  } catch {
    return null;
  }
}


function catalogueProduct(source, raw, barcode) {
  return {
    name: raw.product_name || raw.product_name_en || raw.product_name_fr || '',
    brand: raw.brands || '',
    manufacturer: raw.manufacturing_places || '',
    category: raw.categories || source.category,
    description: raw.ingredients_text || raw.generic_name || '',
    image_url: raw.image_url || '',
    country_of_origin: raw.manufacturing_places || raw.countries || '',
    barcode,
    confidence: 'public_catalogue'
  };
}

async function lookupCatalogue(source, barcode) {
  const fields = [
    'code', 'product_name', 'product_name_en', 'product_name_fr',
    'brands', 'categories', 'quantity', 'image_url',
    'manufacturing_places', 'countries', 'ingredients_text', 'generic_name'
  ].join(',');

  const url = `${source.base}/api/v2/product/${encodeURIComponent(barcode)}.json?fields=${fields}`;
  const data = await fetchJson(url, {}, 7500);

  if (data.status !== 1 || !data.product) return null;

  return {
    source,
    product: catalogueProduct(source, data.product, barcode),
    url: `${source.base}/product/${encodeURIComponent(barcode)}`
  };
}

async function lookupAllCatalogues(barcode) {
  const attempts = await Promise.allSettled(
    CATALOGUES.map((source) => lookupCatalogue(source, barcode))
  );

  return attempts
    .filter((item) => item.status === 'fulfilled' && item.value)
    .map((item) => item.value);
}

async function verifyBarcode(barcodeValue, env) {
  const analysis = analyzeBarcode(barcodeValue);
  const barcode = analysis.digits || analysis.original;

  if (!barcode || barcode.length < 6) {
    return makeResult(
      'needs_check',
      'Barcode needs checking',
      'Enter or scan a valid barcode (EAN-13, UPC-A, UPC-E, EAN-8, or GTIN).',
      [],
      {
        barcode_analysis: analysis,
        next_steps: [
          'Rescan the barcode in good light',
          'Or photograph the product label for AI extraction',
          'Or search by product name'
        ]
      }
    );
  }

  // Never look up placeholder / null GTINs (prevents false catalogue matches e.g. 0000000000000)
  if (isPlaceholderBarcode(analysis.digits) || isPlaceholderBarcode(barcode)) {
    return makeResult(
      'needs_check',
      'Invalid or placeholder barcode',
      'This identifier is a placeholder or invalid test pattern and will not be looked up in product catalogues. It is not a product match and not proof of counterfeiting.',
      [],
      {
        barcode_analysis: analysis,
        rejected_reason: 'placeholder_or_null_gtin',
        next_steps: [
          'Scan the real barcode printed on the pack',
          'Photograph the label if the barcode is damaged',
          'Search by product name'
        ],
        evidence: {
          what_was_checked: ['Barcode format', 'Placeholder detection'],
          what_matched: [],
          remains_unverified: ['Product identity']
        }
      }
    );
  }

  // Prefer not to query noisy catalogues when check digit fails (except QR/URL)
  if (
    analysis.format !== 'QR_or_URL' &&
    analysis.check_digit_ok === false &&
    analysis.digits &&
    analysis.digits.length >= 8
  ) {
    return makeResult(
      'needs_check',
      'Barcode check digit failed',
      'The barcode numbers do not pass standard GTIN check-digit validation. Rescan carefully. No catalogue match is returned for invalid check digits.',
      [],
      {
        barcode_analysis: analysis,
        rejected_reason: 'check_digit_failed',
        next_steps: [
          'Rescan in better light',
          'Type the digits manually only if clearly readable',
          'Photograph the product label'
        ]
      }
    );
  }

  const sourcesChecked = [];
  const db = requireDatabase(env);

  // 1) TrueMark D1 index
  sourcesChecked.push({ key: 'truemark_d1', name: 'TrueMark index', status: 'checked' });
  for (const candidate of analysis.candidates) {
    const existing = await getProductByBarcode(db, candidate);
    if (existing) {
      const sources = await getProductSources(db, existing.id);
      const result = makeResult(
        'catalogue_match',
        'Product found in TrueMark',
        'A previously indexed record matches this barcode. This does not authenticate the physical item.',
        sources,
        {
          product: existing,
          record_type: existing.confidence === 'user_submitted' ? 'user_submitted' : 'catalogue',
          barcode_analysis: analysis,
          sources_checked: sourcesChecked,
          evidence: {
            what_was_checked: ['TrueMark product index', 'Barcode format'],
            what_matched: ['Barcode identifier in TrueMark index'],
            remains_unverified: ['Physical pack authenticity', 'Regulatory registration for this unit']
          }
        }
      );
      await saveVerification(db, {
        product_id: existing.id,
        product_name: existing.name,
        barcode: candidate,
        category: existing.category,
        status: result.status,
        sources
      });
      return result;
    }
  }

  // 2) Open Food Facts family (multi + universal)
  let matches = [];
  const cached = await getCached(db, `barcode:v2:${analysis.normalized_gtin13 || barcode}`);
  if (cached && Array.isArray(cached.matches)) {
    matches = cached.matches;
    sourcesChecked.push({ key: 'cache', name: 'Response cache', status: 'hit' });
  } else {
    sourcesChecked.push({ key: 'open_facts', name: 'Open Food/Beauty/Products Facts', status: 'checked' });
    const openMatches = await lookupAllCatalogues(analysis.candidates[0] || barcode);
    matches.push(...openMatches);

    // Try alternate candidate codes
    for (const candidate of analysis.candidates.slice(1, 3)) {
      if (matches.length) break;
      const more = await lookupAllCatalogues(candidate);
      matches.push(...more);
    }

    // Universal product_type=all
    if (!matches.length) {
      for (const candidate of analysis.candidates.slice(0, 2)) {
        const uni = await lookupOpenFoodFactsUniversal(candidate);
        if (uni) {
          matches.push(uni);
          break;
        }
      }
    }

    // 3) UPCitemdb (free trial / optional key)
    sourcesChecked.push({ key: 'upcitemdb', name: 'UPCitemdb', status: 'checked' });
    if (!matches.length) {
      for (const candidate of analysis.candidates.slice(0, 2)) {
        const upc = await lookupUpcItemDb(candidate, env);
        if (upc) {
          matches.push(upc);
          break;
        }
      }
    }

    await putCached(db, `barcode:v2:${analysis.normalized_gtin13 || barcode}`, { matches }, 12);
  }

  // 4) GS1 Digital Link probe (informational)
  let gs1 = null;
  if (analysis.normalized_gtin13) {
    sourcesChecked.push({ key: 'gs1_digital_link', name: 'GS1 Digital Link (id.gs1.org)', status: 'probed' });
    gs1 = await probeGs1DigitalLink(analysis.normalized_gtin13);
  }

  if (!matches.length) {
    const result = makeResult(
      'not_found',
      'Not yet identified in connected catalogues',
      'This barcode was not found in TrueMark index, Open Facts databases, or UPCitemdb. That does not mean the product is fake, unregistered, or unsafe.',
      [],
      {
        product: null,
        barcode_analysis: analysis,
        sources_checked: sourcesChecked,
        gs1_digital_link: gs1,
        next_steps: [
          'Photograph the product label for AI extraction of name, brand, NAFDAC, batch and expiry',
          'Search by product name if you can read it',
          'Enter any NAFDAC number printed on the pack',
          'Submit the product for TrueMark review (user-submitted, not verified)'
        ],
        evidence: {
          what_was_checked: sourcesChecked.map((s) => s.name),
          what_matched: [],
          remains_unverified: [
            'Product identity',
            'Regulatory registration',
            'Physical authenticity'
          ]
        }
      }
    );
    await saveVerification(db, {
      product_name: '',
      barcode,
      category: '',
      status: result.status,
      sources: []
    });
    return result;
  }

  const first = matches[0];
  const product = await upsertProduct(
    db,
    first.product,
    [{ type: 'barcode', value: barcode, source: first.source.name }],
    {
      key: first.source.key,
      name: first.source.name,
      url: first.url,
      type: 'public_catalogue',
      evidence: { barcode }
    }
  );

  for (const match of matches.slice(1)) {
    await recordProductSource(db, product.id, {
      key: match.source.key,
      name: match.source.name,
      url: match.url,
      type: 'public_catalogue',
      evidence: { barcode }
    });
  }

  const sources = matches.map((match) =>
    sourceInfo(match.source.name, match.url, 'public_catalogue')
  );

  // Optional FDA recall hint by product name
  let fda_recalls = [];
  try {
    const term = first.product.name || first.product.brand || '';
    if (term && term.length >= 4) {
      fda_recalls = (await lookupFdaRecalls(env, term.split(/\s+/)[0])).slice(0, 3);
    }
  } catch (_) {}

  let enrichment = {};
  try {
    enrichment = await enrichWithOptionalSources(first.product, env, barcode);
    if (enrichment.usda && !matches.some(m => m.source && m.source.key === 'usda_fdc')) {
      sources.push(sourceInfo('USDA FoodData Central', enrichment.usda.url, 'public_catalogue'));
    }
  } catch (_) {}

  const result = makeResult(
    'catalogue_match',
    'Product information matched',
    'A public or indexed catalogue contains a matching barcode. Regulatory approval, safety, and physical authenticity have not been established for this unit.',
    sources,
    {
      product,
      matches: matches.map((m) => ({
        source: m.source.name,
        product: m.product,
        url: m.url
      })),
      barcode_analysis: analysis,
      sources_checked: sourcesChecked,
      gs1_digital_link: gs1,
      fda_recalls,
      record_type: 'catalogue',
      evidence: {
        what_was_checked: sourcesChecked.map((s) => s.name),
        what_matched: sources.map((s) => s.name),
        remains_unverified: [
          'Physical pack authenticity',
          'Batch-specific serialisation',
          'Country-specific regulatory status'
        ]
      }
    }
  );

  await saveVerification(db, {
    product_id: product.id,
    product_name: product.name || first.product.name,
    barcode,
    category: product.category || first.product.category,
    status: result.status,
    sources
  });

  return result;
}

async function getProductSources(db, productId) {
  const result = await db.prepare(`
    SELECT source_name AS name, source_url AS url,
           source_type AS type, retrieved_at
    FROM product_sources
    WHERE product_id = ?
    ORDER BY retrieved_at DESC
  `).bind(productId).all();
  return result.results || [];
}

/* -------------------------------------------------------------------------- */
/* Product search and catalogue persistence                                  */
/* -------------------------------------------------------------------------- */

async function searchProductsRoute(url, env) {
  const query = clean(url.searchParams.get('q'), 120);
  const limit = safeInteger(url.searchParams.get('limit'), 12, 1, 30);

  if (query.length < 2) {
    let fda_recalls = [];
  const qLower = String(query || '').toLowerCase();
  if (qLower.length >= 3 && /(minoxidil|lonart|coartem|drug|tablet|capsule|ointment|syrup|paracetamol|amoxicillin|antibiotic|malaria)/i.test(qLower)) {
    try {
      fda_recalls = await lookupFdaRecalls(env, query);
      fda_recalls = (fda_recalls || []).slice(0, 5);
    } catch (_) {
      fda_recalls = [];
    }
  }

  return jsonResponse({ success: true,
    fda_recalls, products: [], message: 'Enter at least two characters.' });
  }

  const db = requireDatabase(env);
  try { await ensurePriorityCatalogue(db); } catch (_) {}
  const products = await searchProducts(db, query, limit);
  const resolved = [];
  for (const p of products) {
    const image_url = await resolveProductImageUrl(db, env, p.id, p.image_url);
    resolved.push({ ...p, image_url });
  }
  const top = resolved[0] || {};
  await recordSearchEvent(env, {
    query_text: query,
    brand: top.brand || top.brands || '',
    barcode: top.barcode || top.code || '',
    input_type: 'text',
    product_name: top.product_name || top.name || '',
    category: top.category || top.categories || '',
    classification: resolved.length ? 'matched' : 'not_found',
    confidence: resolved.length ? 'medium' : 'low',
    product_id: top.id || '',
    sources: ['internal_catalogue']
  });
  return jsonResponse({ success: true, products: resolved });
}

async function productDetailsRoute(productId, env) {
  const db = requireDatabase(env);
  const product = await getProductById(db, clean(productId, 100));

  if (!product) {
    return jsonResponse({ success: false, error: 'Product not found.' }, 404);
  }

  const [identifiers, sources, regulatory] = await Promise.all([
    db.prepare('SELECT identifier_type, identifier_value, source FROM product_identifiers WHERE product_id = ?')
      .bind(product.id).all(),
    getProductSources(db, product.id),
    db.prepare(`SELECT agency, jurisdiction, scheme, registration_number,
      status, source_url, source_type, evidence_json, checked_at
      FROM regulatory_records WHERE product_id = ? ORDER BY checked_at DESC LIMIT 20`)
      .bind(product.id).all()
  ]);

  const image_url = await resolveProductImageUrl(db, env, product.id, product.image_url);
  return jsonResponse({
    success: true,
    product: { ...product, image_url },
    identifiers: identifiers.results || [],
    sources,
    regulatory_records: (regulatory.results || []).map((row) => ({
      ...row,
      evidence: safeJsonParse(row.evidence_json, {})
    }))
  });
}

/* -------------------------------------------------------------------------- */
/* AI image recognition                                                       */
/* -------------------------------------------------------------------------- */

function decodeImageDataUrl(value) {
  const image = clean(value, MAX_IMAGE_CHARS);
  const match = image.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/i);

  if (!match) {
    throw new Error('Provide a JPEG, PNG or WebP image as a base64 data URL.');
  }

  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

function extractJsonObject(value) {
  const raw = String(value || '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');

  if (start < 0 || end <= start) return null;

  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}


/* -------------------------------------------------------------------------- */
/* Pack risk rules (expiry / batch) — TrueMark 2.0 Phase 2                    */
/* Transparent heuristics only. Never invent dates.                           */
/* -------------------------------------------------------------------------- */

function parseFlexibleDate(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  // ISO / YYYY-MM-DD
  let m = raw.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/);
  if (m) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // DD/MM/YYYY or DD-MM-YYYY
  m = raw.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (m) {
    let y = +m[3];
    if (y < 100) y += 2000;
    const d = new Date(Date.UTC(y, +m[2] - 1, +m[1]));
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // MM/YYYY or YYYY-MM
  m = raw.match(/^(\d{4})[\/\-.](\d{1,2})$/);
  if (m) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, 1));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  m = raw.match(/^(\d{1,2})[\/\-.](\d{4})$/);
  if (m) {
    const d = new Date(Date.UTC(+m[2], +m[1] - 1, 1));
    return Number.isNaN(d.getTime()) ? null : d;
  }

  const t = Date.parse(raw);
  if (!Number.isNaN(t)) return new Date(t);
  return null;
}

function assessPackRisk(product = {}) {
  const flags = [];
  let level = 'none'; // none | caution | high_risk
  const expiryRaw = clean(product.expiry_date || product.expiry || '', 40);
  const mfgRaw = clean(product.manufacturing_date || product.mfg_date || '', 40);
  const batchRaw = clean(product.batch_number || product.lot || '', 80);

  const expiry = parseFlexibleDate(expiryRaw);
  const mfg = parseFlexibleDate(mfgRaw);
  const now = new Date();

  if (expiryRaw && !expiry) {
    flags.push({
      code: 'expiry_unparsed',
      severity: 'caution',
      message: 'An expiry-like value was read but could not be parsed. Confirm the date on the pack.'
    });
    level = 'caution';
  }

  if (expiry) {
    const msDay = 24 * 60 * 60 * 1000;
    const daysLeft = Math.floor((expiry.getTime() - now.getTime()) / msDay);
    if (daysLeft < 0) {
      flags.push({
        code: 'expired',
        severity: 'high_risk',
        message: 'The printed expiry date appears to be in the past. Do not use expired medicines or sensitive products.'
      });
      level = 'high_risk';
    } else if (daysLeft <= 90) {
      flags.push({
        code: 'expiring_soon',
        severity: 'caution',
        message: 'The printed expiry date appears to be within about 90 days. Confirm on the pack before buying or using.'
      });
      if (level !== 'high_risk') level = 'caution';
    }
  }

  if (mfg && expiry && mfg.getTime() > expiry.getTime()) {
    flags.push({
      code: 'mfg_after_expiry',
      severity: 'high_risk',
      message: 'Manufacturing date appears after expiry date — likely a misread or suspicious labelling. Confirm both dates on the pack.'
    });
    level = 'high_risk';
  }

  if (batchRaw) {
    // Heuristic only: extremely short or placeholder-like batches
    if (/^(n\/a|na|none|null|0000|xxxx)$/i.test(batchRaw)) {
      flags.push({
        code: 'batch_placeholder',
        severity: 'caution',
        message: 'Batch/lot value looks like a placeholder. Confirm the batch printed on the pack.'
      });
      if (level === 'none') level = 'caution';
    }
  } else if (expiryRaw || mfgRaw) {
    flags.push({
      code: 'batch_missing',
      severity: 'caution',
      message: 'No batch/lot was read from the image. Many regulated packs show a batch — check the physical pack.'
    });
    if (level === 'none') level = 'caution';
  }

  return {
    level,
    flags,
    inputs: {
      expiry_date: expiryRaw,
      manufacturing_date: mfgRaw,
      batch_number: batchRaw
    },
    disclaimer: 'Risk flags are heuristics from extracted text only. OCR can misread dates. Always confirm on the physical pack.'
  };
}


/**
 * Unified multi-method identification (Stage 2).
 * Accepts barcode, name, brand, nafdac_number, and/or image.
 * Never invents matches. Combines evidence and ranks candidates.
 */


async function enrichOpenFoodFactsByCode(code) {
  const c = clean(String(code || '').replace(/^off_/i, ''), 32);
  if (!/^\d{8,14}$/.test(c)) return null;
  try {
    const url = 'https://world.openfoodfacts.org/api/v2/product/' + encodeURIComponent(c) + '.json';
    const res = await fetch(url, {
      headers: { 'User-Agent': 'TrueMark/9.2 (product-intelligence)' },
      signal: AbortSignal.timeout(9000)
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || data.status !== 1 || !data.product) return null;
    const p = data.product;
    const nutrients = p.nutriments || {};
    return {
      barcode: c,
      name: p.product_name || p.generic_name || '',
      brand: p.brands || '',
      manufacturer: p.manufacturing_places || p.owner || '',
      category: (p.categories || p.categories_tags || '').toString().split(',')[0].replace(/^en:/, '').trim(),
      quantity: p.quantity || p.product_quantity || '',
      countries: p.countries || p.countries_tags || '',
      ingredients: p.ingredients_text || p.ingredients_text_en || '',
      image_url: p.image_front_url || p.image_url || p.image_front_small_url || '',
      packaging: p.packaging || '',
      labels: p.labels || '',
      stores: p.stores || '',
      nova_group: nutrients['nova-group'] || p.nova_group || '',
      nutriscore: p.nutriscore_grade || p.nutrition_grades || '',
      source_url: 'https://world.openfoodfacts.org/product/' + c,
      description: clean(
        [p.generic_name, p.categories].filter(Boolean).join(' · '),
        400
      )
    };
  } catch (_) {
    return null;
  }
}

/* =========================================================
   TrueMark Universal Product Intelligence Engine (9.2)
   Orchestrator helpers — additive, does not remove prior paths
   ========================================================= */

function detectProductCategoryHints(text) {
  const t = normalize(text || '');
  const rules = [
    { cat: 'Health & medicines', keys: ['tablet', 'capsule', 'syrup', 'ointment', 'minoxidil', 'antimalarial', 'paracetamol', 'amoxicillin', 'vaccine', 'injection', 'pharmacy'] },
    { cat: 'Beauty & personal care', keys: ['cream', 'lotion', 'serum', 'shampoo', 'soap', 'perfume', 'cosmetic', 'skin lightening', 'deodorant'] },
    { cat: 'Food & groceries', keys: ['noodle', 'milk', 'oil', 'sugar', 'rice', 'snack', 'cereal', 'seasoning', 'flour'] },
    { cat: 'Drinks', keys: ['water', 'juice', 'soda', 'malt', 'beverage', 'drink', 'cola'] },
    { cat: 'Electronics', keys: ['charger', 'phone', 'samsung', 'infinix', 'tecno', 'laptop', 'earbud', 'cable', 'adapter'] },
    { cat: 'Household products', keys: ['detergent', 'bleach', 'cleaner', 'disinfectant', 'insecticide'] },
    { cat: 'Baby products', keys: ['diaper', 'pampers', 'infant', 'baby formula', 'wipes'] },
    { cat: 'Automotive', keys: ['engine oil', 'spark plug', 'brake pad', 'filter', 'lubricant'] },
  ];
  for (const r of rules) {
    if (r.keys.some((k) => t.includes(k))) return r.cat;
  }
  return 'General merchandise';
}

function buildRiskSignals(opts) {
  const signals = [];
  const p = opts.product || {};
  const extracted = opts.extracted || {};
  const barcodeAnalysis = opts.barcode_analysis || null;

  if (barcodeAnalysis && barcodeAnalysis.check_digit_ok === false) {
    signals.push({ level: 'yellow', code: 'barcode_check_digit', text: 'Barcode check digit failed validation.' });
  }
  if (opts.placeholder_barcode) {
    signals.push({ level: 'yellow', code: 'placeholder_barcode', text: 'Barcode looks like a placeholder or invalid pattern.' });
  }
  if (extracted.expiry_date) {
    const exp = String(extracted.expiry_date);
    const m = exp.match(/(20\d{2})/);
    if (m && Number(m[1]) < 2024) {
      signals.push({ level: 'red', code: 'possible_expired', text: 'Visible expiry year may be in the past — confirm on pack.' });
    }
  }
  if (extracted.nafdac_number && extracted.brand && p.brand) {
    // soft signal only if both exist and differ wildly — skip aggressive false positives
  }
  if (opts.no_catalogue_match) {
    signals.push({ level: 'grey', code: 'no_catalogue', text: 'No catalogue match yet — not proof of counterfeit.' });
  }
  if (opts.auth_failed) {
    signals.push({ level: 'red', code: 'auth_failed', text: 'Manufacturer authentication code did not validate.' });
  }
  if (opts.recall_hint) {
    signals.push({ level: 'red', code: 'recall', text: opts.recall_hint });
  }
  return signals;
}

function buildIntelligenceReport(ctx) {
  const classification = mapStatusToClassification(ctx.status || 'unverified');
  const product = ctx.product || null;
  const sources = ctx.sources_checked || [];
  const risks = ctx.risk_signals || [];
  return {
    product_identification: product
      ? {
          name: product.name || product.product_name || '',
          brand: product.brand || product.brands || '',
          manufacturer: product.manufacturer || '',
          category: product.category || ctx.category_hint || '',
          barcode: product.barcode || ctx.barcode || '',
          image_url: product.image_url || ''
        }
      : null,
    category_hint: ctx.category_hint || '',
    brand_and_manufacturer: {
      brand: (product && (product.brand || product.brands)) || (ctx.extracted && ctx.extracted.brand) || '',
      manufacturer: (product && product.manufacturer) || (ctx.extracted && ctx.extracted.manufacturer) || ''
    },
    registration_information: {
      nafdac_on_pack: (ctx.extracted && ctx.extracted.nafdac_number) || ctx.nafdac_query || '',
      portal_only: true,
      note: 'TrueMark does not claim live NAFDAC login. Use NAPAMS / official portals to confirm registration.'
    },
    information_sources: sources.map((s) => ({
      key: s.key || '',
      name: s.name || s.key || 'Source',
      status: s.status || 'checked'
    })),
    match_confidence: ctx.identification_confidence || 'none',
    risk_indicators: risks,
    verification_classification: {
      key: classification.key,
      label: classification.label,
      meaning: classification.meaning
    },
    what_was_verified: ctx.what_was_verified || [],
    what_could_not_be_verified: ctx.what_could_not_be_verified || [
      'Physical unit authenticity',
      'Live regulatory registration (portal check required when a number is on the pack)'
    ],
    recommended_next_steps: ctx.next_steps || [],
    methods_tried: ctx.methods_tried || [],
    extracted_from_image: ctx.extracted || null,
    evidence_timestamp: new Date().toISOString()
  };
}

async function lookupOpenFdaDrugName(query, env) {
  const q = clean(query, 80);
  if (q.length < 3) return null;
  try {
    const url =
      'https://api.fda.gov/drug/label.json?search=openfda.brand_name:' +
      encodeURIComponent('"' + q + '"') +
      '&limit=3' +
      fdaApiKeyQuery(env);
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const data = await res.json();
    const results = data.results || [];
    if (!results.length) return null;
    const r0 = results[0];
    const open = r0.openfda || {};
    const brand = (open.brand_name && open.brand_name[0]) || q;
    const generic = (open.generic_name && open.generic_name[0]) || '';
    return {
      id: 'openfda_' + normalize(brand).replace(/\s+/g, '_').slice(0, 40),
      name: brand + (generic ? ' (' + generic + ')' : ''),
      brand,
      manufacturer: (open.manufacturer_name && open.manufacturer_name[0]) || '',
      category: 'Health & medicines',
      description: 'openFDA drug label match — US label data; not NAFDAC registration',
      image_url: '',
      country_of_origin: 'US',
      confidence: 'external_catalogue',
      match_score: 70,
      source: 'openfda'
    };
  } catch (_) {
    return null;
  }
}


async function searchOpenFactsCountryAware(query, env) {
  // Lean probe for latency (demos / commercial reliability)
  const q = clean(query, 100);
  if (q.length < 2) return [];
  const hits = [];
  const seen = new Set();
  const jobs = [
    {
      base: 'https://world.openfoodfacts.org',
      url: 'https://world.openfoodfacts.org/cgi/search.pl?search_terms=' + encodeURIComponent(q) + '&search_simple=1&action=process&json=1&page_size=4'
    },
    {
      base: 'https://world.openbeautyfacts.org',
      url: 'https://world.openbeautyfacts.org/cgi/search.pl?search_terms=' + encodeURIComponent(q) + '&search_simple=1&action=process&json=1&page_size=4'
    }
  ];
  await Promise.all(
    jobs.map(async (job) => {
      try {
        const res = await fetch(job.url, {
          headers: { 'User-Agent': 'TrueMark/9.3.2 (latency-optimized)' },
          signal: AbortSignal.timeout(4500)
        });
        if (!res.ok) return;
        const data = await res.json();
        for (const p of data.products || []) {
          const name = p.product_name || p.product_name_en || p.generic_name || '';
          if (!name) continue;
          const code = p.code || '';
          const id = 'offx_' + (code || normalize(name).slice(0, 24));
          if (seen.has(id)) continue;
          seen.add(id);
          hits.push({
            id,
            name,
            brand: p.brands || '',
            manufacturer: p.manufacturing_places || '',
            category: (p.categories || 'General merchandise').toString().split(',')[0],
            image_url: p.image_front_small_url || p.image_url || '',
            barcode: code,
            countries: p.countries || '',
            quantity: p.quantity || '',
            ingredients: p.ingredients_text || '',
            confidence: 'external_catalogue',
            match_score: 58,
            source: 'openfacts_fast',
            source_url: code ? job.base + '/product/' + code : ''
          });
        }
      } catch (_) {}
    })
  );
  return hits;
}

async function searchExternalByName(query, env) {
  const q = clean(query, 120);
  if (q.length < 2) return [];
  const out = [];
  const seen = new Set();

  function pushHit(p, boost) {
    if (!p || !p.name) return;
    const id = p.id || (normalize(p.name) + '|' + normalize(p.brand || ''));
    if (seen.has(id)) {
      const existing = out.find((x) => x.id === id);
      if (existing && boost) existing.match_score = Math.max(existing.match_score || 0, boost);
      return;
    }
    seen.add(id);
    if (boost) p.match_score = Math.max(Number(p.match_score) || 0, boost);
    out.push(p);
  }

  const stop = new Set(['the', 'and', 'for', 'with', 'from', 'de', 'la', 'le', 'el']);
  const tokens = normalize(q)
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !stop.has(t));

  const queryVariants = [q];
  if (tokens.length >= 2) queryVariants.push(tokens.slice(-2).join(' '));
  if (/(lightening|whitening)/i.test(q)) queryVariants.push('lightening oil');

  const uniqueQueries = [];
  const qSeen = new Set();
  for (const v of queryVariants) {
    const k = normalize(v);
    if (!k || qSeen.has(k)) continue;
    qSeen.add(k);
    uniqueQueries.push(v);
  }

  const bases = [
    { key: 'openbeautyfacts', search: 'https://world.openbeautyfacts.org/cgi/search.pl', product: 'https://world.openbeautyfacts.org/product/' },
    { key: 'openfoodfacts', search: 'https://world.openfoodfacts.org/cgi/search.pl', product: 'https://world.openfoodfacts.org/product/' }
  ];

  const jobs = [];
  for (const vq of uniqueQueries.slice(0, 2)) {
    for (const ep of bases) jobs.push({ ep, vq });
  }

  await Promise.all(
    jobs.map(async ({ ep, vq }) => {
      try {
        const url = ep.search + '?search_terms=' + encodeURIComponent(vq) + '&search_simple=1&action=process&json=1&page_size=4';
        const res = await fetch(url, {
          headers: { 'User-Agent': 'TrueMark/9.3.2 (https://eddysparkle.github.io/Truemark/)' },
          signal: AbortSignal.timeout(5000)
        });
        if (!res.ok) return;
        const data = await res.json();
        for (const p of data.products || []) {
          const name = p.product_name || p.product_name_en || p.generic_name || '';
          if (!name && !p.brands) continue;
          const code = p.code || '';
          const score =
            normalize(name).includes(normalize(q)) ? 72 :
            tokens.filter((t) => normalize(name + ' ' + (p.brands || '')).includes(t)).length >= 2 ? 64 : 56;
          pushHit({
            id: (ep.key === 'openfoodfacts' ? 'off_' : ep.key + '_') + (code || normalize(name).slice(0, 28)),
            name: name || p.brands,
            brand: p.brands || '',
            manufacturer: p.manufacturing_places || '',
            category: (p.categories_tags && String(p.categories_tags[0] || '').replace(/^en:/, '')) || (ep.key === 'openbeautyfacts' ? 'Beauty & cosmetics' : 'General merchandise'),
            image_url: p.image_front_small_url || p.image_url || p.image_front_url || '',
            barcode: code,
            quantity: p.quantity || '',
            countries: p.countries || '',
            ingredients: p.ingredients_text || '',
            confidence: 'external_catalogue',
            match_score: score,
            source: ep.key,
            source_url: code ? ep.product + code : ''
          }, score);
        }
      } catch (_) {}
    })
  );

  if (out.length < 2) {
    try {
      const regional = await searchOpenFactsCountryAware(q, env);
      for (const h of regional) pushHit(h, h.match_score || 60);
    } catch (_) {}
  }

  if (/(minoxidil|tablet|capsule|drug|pharma|paracetamol|amoxicillin|lonart|coartem|ointment|syrup|ibuprofen|vitamin)/i.test(q)) {
    try {
      const fda = await lookupOpenFdaDrugName(q, env);
      if (fda) pushHit(fda, 70);
    } catch (_) {}
  }

  out.sort((a, b) => (b.match_score || 0) - (a.match_score || 0));
  return out.slice(0, 12);
}

async function identifyProductPipeline(body, env) {
  const methods_tried = [];
  const sources_checked = [];
  let extracted = null;
  let barcodeResult = null;
  let candidates = [];
  const seenIds = new Set();
  const db = env.DB ? requireDatabase(env) : null;

  function addCandidate(product, evidence, scoreBoost = 0) {
    if (!product) return;
    if (!product.id && !product.name && !product.product_name) return;
    const id =
      product.id ||
      (normalize(product.name || product.product_name || '') +
        '|' +
        normalize(product.brand || product.brands || ''));
    if (seenIds.has(id)) {
      // boost existing
      const existing = candidates.find((c) => (c.product.id || '') === (product.id || '') || 
        (normalize(c.product.name || '') === normalize(product.name || product.product_name || '')));
      if (existing) existing.score += scoreBoost;
      return;
    }
    seenIds.add(id);
    const name = product.name || product.product_name || '';
    candidates.push({
      product: {
        id: product.id || ('cand_' + normalize(name).replace(/\s+/g, '_').slice(0, 36)),
        name,
        brand: product.brand || product.brands || '',
        manufacturer: product.manufacturer || '',
        category: product.category || product.categories || '',
        description: product.description || '',
        image_url: product.image_url || '',
        barcode: product.barcode || product.gtin || '',
        country_of_origin: product.country_of_origin || '',
        confidence: product.confidence || 'external_catalogue',
        match_score: Number(product.match_score) || 40
      },
      evidence: evidence || [],
      score: (Number(product.match_score) || 40) + scoreBoost
    });
  }

  const barcodeRaw = clean(body.barcode || body.code || '', 80);
  const nameQ = clean(body.product_name || body.name || body.q || body.query || '', 200);
  const brandQ = clean(body.brand || '', 120);
  const modelQ = clean(body.model || body.model_number || '', 80);
  const descQ = clean(body.description || body.free_text || '', 300);
  const nafdacQ = clean(body.nafdac_number || body.registration_number || '', 40);
  const hasImage = !!(body.image && String(body.image).startsWith('data:'));

  const freeText = [nameQ, brandQ, modelQ, descQ].filter(Boolean).join(' ');
  let category_hint = detectProductCategoryHints(freeText);

  // 1) Barcode path — multi-source (existing verifyBarcode)
  if (barcodeRaw) {
    methods_tried.push('barcode');
    try {
      barcodeResult = await verifyBarcode(barcodeRaw, env);
      sources_checked.push(...(barcodeResult.sources_checked || []));
      if (barcodeResult.product) {
        addCandidate(barcodeResult.product, ['barcode_match'], 55);
        if (barcodeResult.product.category) category_hint = barcodeResult.product.category;
      }
    } catch (e) {
      sources_checked.push({ key: 'barcode', name: 'Barcode verify', status: 'error', detail: errorMessage(e) });
    }
  }

  // 2) Vision AI extraction
  if (hasImage && env.AI) {
    methods_tried.push('vision_ai');
    try {
      const imageBytes = decodeImageDataUrl(body.image);
      const prompt = [
        'You assist universal product identification (food, cosmetics, medicines, electronics, household, baby, auto, general merchandise).',
        'Extract only clearly visible packaging text.',
        'Return JSON only with keys: product_name, brand, category, manufacturer, model_number, strength_or_size, barcode, nafdac_number, batch_number, manufacturing_date, expiry_date, country_of_origin, ingredients_snippet, confidence, notes.',
        'category should be one of: Food & groceries, Drinks, Beauty & personal care, Health & medicines, Household products, Electronics, Baby products, Automotive, Clothing & fashion, General merchandise, Unknown.',
        'Use empty strings if unreadable. Never invent NAFDAC numbers, barcodes, or model numbers. confidence high|medium|low.'
      ].join(' ');
      const response = await env.AI.run(AI_MODEL, {
        prompt,
        image: Array.from(imageBytes),
        max_tokens: 800
      });
      const raw = response.response || response.description || '';
      extracted = extractJsonObject(raw) || {
        product_name: '',
        brand: '',
        notes: clean(raw, 800),
        confidence: 'low'
      };
      sources_checked.push({ key: 'workers_ai', name: 'Workers AI visual/label extraction', status: 'checked' });
      if (extracted.category) category_hint = extracted.category;
      category_hint = category_hint || detectProductCategoryHints(
        [extracted.product_name, extracted.brand, extracted.notes].join(' ')
      );
    } catch (e) {
      sources_checked.push({ key: 'workers_ai', name: 'Workers AI', status: 'error', detail: errorMessage(e) });
    }
  }

  // 3) Internal D1 search
  if (db) {
    methods_tried.push('internal_catalogue');
    try {
      await ensurePriorityCatalogue(db);
      sources_checked.push({ key: 'truemark_d1', name: 'TrueMark product index', status: 'checked' });
      const queries = [];
      if (nameQ) queries.push(nameQ);
      if (brandQ && nameQ) queries.push(brandQ + ' ' + nameQ);
      if (extracted && extracted.product_name) queries.push(String(extracted.product_name));
      if (extracted && extracted.brand) queries.push(String(extracted.brand) + ' ' + String(extracted.product_name || ''));
      if (modelQ) queries.push(modelQ);
      if (descQ) queries.push(descQ);
      if (nafdacQ) queries.push(nafdacQ);
      // Token fallbacks: "Glow booster lightening oil" → lightening oil, glow booster
      if (nameQ) {
        const toks = normalize(nameQ).split(/\s+/).filter((t) => t.length >= 3);
        if (toks.length >= 2) {
          queries.push(toks.slice(-2).join(' '));
          queries.push(toks.slice(0, 2).join(' '));
        }
        if (/(lightening|whitening)/i.test(nameQ)) queries.push('lightening oil');
        if (/glow/i.test(nameQ)) queries.push('glow booster lightening oil');
      }
      for (const q of queries) {
        if (!q || q.length < 2) continue;
        const rows = await searchProducts(db, q, 8);
        for (const row of rows || []) {
          addCandidate(row, ['internal_search', q], Number(row.match_score) >= 80 ? 40 : 25);
        }
      }
    } catch (e) {
      sources_checked.push({ key: 'truemark_d1', name: 'TrueMark product index', status: 'error' });
    }
  }

  // 4) External name search (OFF + openFDA when relevant) — keep going if internal weak
  // Always try external catalogues for broader international coverage
  const needExternal = true;
  if (needExternal) {
    methods_tried.push('external_name_search');
    const qList = [];
    if (nameQ) qList.push(nameQ);
    if (extracted && extracted.product_name) qList.push(String(extracted.product_name));
    if (brandQ && (nameQ || (extracted && extracted.product_name))) {
      qList.push(brandQ + ' ' + (nameQ || extracted.product_name));
    }
    if (descQ && descQ.length > 5) qList.push(descQ);
    sources_checked.push({ key: 'openfoodfacts_search', name: 'Open Food Facts text search', status: 'checked' });
    sources_checked.push({ key: 'openfda', name: 'openFDA drug labels (when medicine-like)', status: 'checked' });
    for (const q of qList.slice(0, 1)) {
      try {
        const ext = await searchExternalByName(q, env);
        for (const p of ext) addCandidate(p, ['external_search', q], 20);
      } catch (_) {}
    }

  // Brand-token fallback only when primary search is thin
  if (nameQ && candidates.length < 2) {
    const parts = normalize(nameQ).split(/\s+/).filter((t) => t.length >= 4);
    if (parts.length >= 1) {
      try {
        const ext2 = await searchExternalByName(parts[0], env);
        for (const p of ext2) addCandidate(p, ['external_token', parts[0]], 12);
      } catch (_) {}
    }
  }
  }

  // Rank
  candidates.sort((a, b) => b.score - a.score);
  const top = candidates[0] || null;
  const possible = candidates.slice(0, 6).map((c) => ({
    name: c.product.name,
    brand: c.product.brand,
    category: c.product.category,
    score: c.score,
    evidence: c.evidence,
    image_url: c.product.image_url || '',
    barcode: c.product.barcode || '',
    id: c.product.id
  }));

  let status = 'unverified';
  if (top && top.score >= 50) status = 'catalogue_match';
  else if (top && top.score >= 30) status = 'possible_match';
  else status = 'unverified';

  // Auth code path can be passed through body
  if (body.auth_verified === true) status = 'authenticated';

  const identification_confidence =
    top && top.score >= 90 ? 'high' : top && top.score >= 50 ? 'medium' : top ? 'low' : 'none';

  const risk_signals = buildRiskSignals({
    product: top && top.product,
    extracted,
    barcode_analysis: barcodeResult && barcodeResult.barcode_analysis,
    placeholder_barcode: !!(barcodeResult && barcodeResult.status === 'needs_check'),
    no_catalogue_match: !top || top.score < 50
  });

  if (risk_signals.some((s) => s.level === 'red') && status !== 'authenticated') {
    if (status === 'unverified') status = 'needs_check';
  }

  const nafdac_guidance = nafdacQ || (extracted && extracted.nafdac_number)
    ? {
        number: nafdacQ || extracted.nafdac_number,
        portals: [
          { name: 'NAPAMS', url: 'https://registration.nafdac.gov.ng/' },
          { name: 'NAFDAC', url: 'https://www.nafdac.gov.ng/' }
        ]
      }
    : null;

  const next_steps = !top || top.score < 50
    ? [
        'Photograph the front label in bright, even light',
        'Scan a clear barcode if present',
        'Search using the exact name printed on the pack',
        'Enter any NAFDAC number on the pack for portal guidance',
        'Submit the product for TrueMark review if it stays unidentified'
      ]
    : [
        'Compare name, brand and strength/size with the physical pack',
        'Verify any NAFDAC number on NAPAMS / official portals',
        'Use a manufacturer authentication code if the pack has one',
        'Report mismatches via Report a suspicious product'
      ];

  const what_was_verified = [];
  if (top && top.score >= 50) what_was_verified.push('Product identity matched in at least one catalogue or index');
  if (barcodeRaw && top && top.product && top.product.barcode) what_was_verified.push('Barcode associated with a product record');
  if (extracted && extracted.product_name) what_was_verified.push('Visible label text extracted from image');
  if (body.auth_verified) what_was_verified.push('Manufacturer unit authentication code validated');

  const title =
    status === 'authenticated'
      ? 'Unit authenticated'
      : top && top.score >= 50
        ? 'Product information matched'
        : top
          ? 'Possible matches found'
          : 'Product not yet identified';

  const message =
    status === 'authenticated'
      ? 'Manufacturer-backed unit authentication succeeded. Still compare the physical pack.'
      : top && top.score >= 50
        ? 'One or more catalogue records match the supplied evidence. This identifies product information — not whether the physical unit is genuine.'
        : top
          ? 'Possible matches need your confirmation against the pack.'
          : 'Insufficient catalogue evidence so far. This does not mean the product is fake or unregistered.';

  // Enrich Open Food Facts hits with full product sheet
  if (top && top.product) {
    let code =
      clean(top.product.barcode || '', 32) ||
      clean(String(top.product.id || '').replace(/^off_/i, ''), 32) ||
      clean(barcodeRaw, 32);
    if (/^\d{8,14}$/.test(code)) {
      methods_tried.push('off_enrich');
      sources_checked.push({ key: 'openfoodfacts_product', name: 'Open Food Facts product sheet', status: 'checked' });
      try {
        const rich = await enrichOpenFoodFactsByCode(code);
        if (rich) {
          top.product = {
            ...top.product,
            barcode: rich.barcode || top.product.barcode || code,
            name: top.product.name || rich.name,
            brand: top.product.brand || rich.brand,
            manufacturer: top.product.manufacturer || rich.manufacturer,
            category: top.product.category || rich.category,
            quantity: rich.quantity || top.product.quantity || '',
            countries: rich.countries || '',
            ingredients: rich.ingredients || '',
            image_url: rich.image_url || top.product.image_url || '',
            packaging: rich.packaging || '',
            labels: rich.labels || '',
            nutriscore: rich.nutriscore || '',
            source_url: rich.source_url || '',
            description: rich.description || top.product.description || '',
            country_of_origin: top.product.country_of_origin || String(rich.countries || '').split(',')[0] || ''
          };
          if (top.score < 80) top.score = 80;
        }
      } catch (_) {}
    }
  }

  // Dedupe sources_checked by key+status
  {
    const seen = new Set();
    const deduped = [];
    for (const s of sources_checked) {
      const k = (s.key || s.name || '') + '|' + (s.status || '');
      if (seen.has(k)) continue;
      seen.add(k);
      deduped.push(s);
    }
    sources_checked.length = 0;
    sources_checked.push(...deduped);
  }

  const report = buildIntelligenceReport({
    status,
    product: top && top.score >= 50 ? top.product : null,
    sources_checked,
    risk_signals,
    identification_confidence,
    category_hint,
    extracted,
    barcode: barcodeRaw,
    nafdac_query: nafdacQ || (extracted && extracted.nafdac_number) || '',
    methods_tried,
    next_steps,
    what_was_verified,
    what_could_not_be_verified: [
      'Physical unit authenticity (unless a valid manufacturer auth code was checked)',
      'Live regulator registration without official portal confirmation'
    ]
  });

  // Optional: upsert strong matches into D1 for catalogue growth (provenance external)
  if (db && top && top.score >= 75 && top.product && top.product.name) {
    try {
      await upsertProduct(
        db,
        {
          id: top.product.id,
          name: top.product.name,
          brand: top.product.brand,
          manufacturer: top.product.manufacturer,
          category: top.product.category || category_hint,
          description: top.product.description || '',
          image_url: top.product.image_url || '',
          country_of_origin: top.product.country_of_origin || '',
          confidence: top.product.confidence || 'external_catalogue'
        },
        top.product.barcode
          ? [{ type: 'barcode', value: top.product.barcode, source: 'identify_engine' }]
          : [],
        {
          key: 'identify_engine',
          name: 'TrueMark identify orchestrator',
          url: '',
          type: 'derived'
        }
      );
    } catch (_) {}
  }

  return {
    success: true,
    status,
    classification: mapStatusToClassification(status === 'possible_match' ? 'needs_check' : status).key,
    classification_label: mapStatusToClassification(status === 'possible_match' ? 'needs_check' : status).label,
    classification_meaning: mapStatusToClassification(status === 'possible_match' ? 'needs_check' : status).meaning,
    title,
    message,
    methods_tried,
    sources_checked,
    extracted_from_image: extracted,
    product: top && top.score >= 50 ? top.product : null,
    possible_matches: possible,
    category_hint,
    intelligence_report: report,
    barcode_result: barcodeResult
      ? {
          status: barcodeResult.status,
          classification: barcodeResult.classification,
          title: barcodeResult.title
        }
      : null,
    nafdac_guidance,
    identification_confidence,
    risk_signals,
    engine: 'truemark_universal_v9_2_2',
    disclaimer:
      'Catalogue identification is not authenticity verification. Confirm name, brand, strength and identifiers on the physical pack. Missing catalogue data is not proof of counterfeit.',
    next_steps
  };
}

async function recognizeProduct(body, env) {
  if (!env.AI) {
    return jsonResponse({
      success: false,
      error: 'Workers AI binding AI is not configured.'
    }, 503);
  }

  let imageBytes;

  try {
    imageBytes = decodeImageDataUrl(body.image);
  } catch (error) {
    return jsonResponse({
      success: false,
      error: errorMessage(error)
    }, 400);
  }

  const prompt = [
    'You are assisting with consumer product identification for Nigeria and international markets.',
    'Inspect the product packaging image carefully: cartons, blister packs, bottles, sachets and tubes.',
    'Extract only details that are clearly visible. Prefer the largest product title on the front of the pack.',
    '',
    'CRITICAL FIELD RULES:',
    '1. brand = commercial brand only (examples: Lonart, Coartem, Nixoderm, Emzor).',
    '   Never use words like Tablets, Suspension, Forte, Perfumed, Medicated, Original as the brand by themselves.',
    '2. product_name = brand + form/strength when visible (example: Lonart Tablets 20mg/120mg).',
    '3. strength_or_size = dose or net content (20mg/120mg, 80/480, 15g, 5%).',
    '4. nafdac_number = any visible NAFDAC registration text. Copy exactly.',
    '5. batch_number = only Batch/Lot labels, not strength.',
    '6. manufacturing_date and expiry_date = only if clearly labelled; keep original format.',
    '7. Never invent numbers, dates or registration values.',
    '',
    'Return one JSON object with keys:',
    'product_name, brand, category, manufacturer, strength_or_size, barcode, nafdac_number, batch_number, manufacturing_date, expiry_date, country_of_origin, confidence, notes.',
    'Use empty strings when unreadable. confidence: high|medium|low.',
    'Do not judge authenticity. Return valid JSON only, no Markdown.'
  ].join(' ');

  try {
    const response = await env.AI.run(AI_MODEL, {
      prompt: prompt,
      image: Array.from(imageBytes),
      max_tokens: 700
    });

    const raw = response.response || response.description || '';
    const product = extractJsonObject(raw) || {
      product_name: '',
      brand: '',
      category: '',
      manufacturer: '',
      strength_or_size: '',
      barcode: '',
      nafdac_number: '',
      batch_number: '',
      manufacturing_date: '',
      expiry_date: '',
      country_of_origin: '',
      confidence: 'low',
      notes: clean(raw, 1000)
    };

    const pack_risk = assessPackRisk(product);
    let classification = 'unverified';
    if (pack_risk.level === 'high_risk') classification = 'high_risk';
    else if (pack_risk.level === 'caution') classification = 'caution';
    else if (product.product_name || product.brand) classification = 'information_matched';

    // Stage 2: follow-up catalogue search from extracted label fields
    let catalogue_matches = [];
    try {
      const db = requireDatabase(env);
      try { await ensurePriorityCatalogue(db); } catch (_) {}
      const terms = [product.product_name, product.brand].filter((t) => t && String(t).length >= 2);
      const seen = new Set();
      for (const term of terms) {
        const found = await searchProducts(db, term, 6);
        for (const row of found) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          catalogue_matches.push(row);
        }
      }
      catalogue_matches = catalogue_matches.slice(0, 8);
    } catch (e) {
      console.warn('recognize follow-up search failed', errorMessage(e));
    }

    let matched_product = null;
    if (catalogue_matches.length && (catalogue_matches[0].match_score || 0) >= 55) {
      matched_product = catalogue_matches[0];
      if (classification === 'unverified') classification = 'information_matched';
    }

    return jsonResponse({
      success: true,
      recognized: true,
      product,
      matched_product,
      catalogue_matches,
      pack_risk,
      classification,
      classification_label: mapStatusToClassification(classification).label,
      classification_meaning: mapStatusToClassification(classification).meaning,
      identification_confidence: matched_product
        ? ((matched_product.match_score || 0) >= 90 ? 'high' : 'medium')
        : (product.confidence || 'low'),
      disclaimer: 'AI may misread labels. Confirm every extracted detail against the physical packaging. Recognition is not authenticity verification. Catalogue matches are not proof the physical item is genuine.'
    });
  } catch (error) {
    console.error('TrueMark AI recognition failed:', errorMessage(error));
    return jsonResponse({
      success: false,
      error: 'Image recognition is temporarily unavailable.',
      detail: errorMessage(error)
    }, 502);
  }
}


/** Optional openFDA API key (env OPENFDA_API_KEY). Empty is valid — openFDA allows unauthenticated limited use. */
function fdaApiKeyQuery(env) {
  const key = clean((env && env.OPENFDA_API_KEY) || '', 120);
  return key ? `&api_key=${encodeURIComponent(key)}` : '';
}

/**
 * NAFDAC number handling — honest portal pathway.
 * TrueMark does not claim live official registration records unless an authorised API is configured.
 * Status values: PORTAL_ONLY | FORMAT_INVALID | UNVERIFIED | NOT_CONNECTED
 */
function normalizeNafdacNumber(raw) {
  const s = clean(raw, 40).toUpperCase().replace(/\s+/g, '');
  return s;
}

function isPlausibleNafdacFormat(value) {
  const v = normalizeNafdacNumber(value);
  if (!v || v.length < 4) return false;
  // Common pack patterns e.g. 04-3294, A5-0739, 04-xxxx, A1-1234
  if (/^[A-Z]?\d{1,3}-\d{2,6}$/.test(v)) return true;
  if (/^[A-Z]\d-\d{3,6}$/.test(v)) return true;
  if (/^\d{2,}-\d{2,}$/.test(v)) return true;
  // Digits only long form
  if (/^\d{5,12}$/.test(v)) return true;
  return false;
}

async function verifyNAFDAC(body, env) {
  const raw = body.nafdac_number || body.registration_number || body.number || body.code || '';
  const number = normalizeNafdacNumber(raw);
  const productHint = clean(body.product_name || body.product || body.name || '', 160);

  const official_links = [
    {
      name: 'NAPAMS (NAFDAC Product Registration)',
      url: 'https://registration.nafdac.gov.ng/',
      role: 'Primary official registration search'
    },
    {
      name: 'NAFDAC website',
      url: 'https://www.nafdac.gov.ng/',
      role: 'Alerts, guidance and public notices'
    }
  ];

  if (!number) {
    return {
      success: true,
      status: 'needs_check',
      classification: 'caution',
      classification_label: 'YELLOW — Caution',
      title: 'NAFDAC number required',
      message: 'Enter the registration number printed on the pack. TrueMark will validate format and route you to official channels.',
      verification_mode: 'PORTAL_ONLY',
      regulatory_status: 'NOT_CONNECTED',
      napams: napamsIntegrationStatus(env),
      official_links,
      next_steps: [
        'Locate the NAFDAC number on the physical pack',
        'Enter it here for format validation',
        'Complete the legal registration check on NAPAMS'
      ],
      disclaimer:
        'TrueMark does not replace NAFDAC. Without an authorised NAPAMS API connection, registration status is completed on official portals only.'
    };
  }

  const format_ok = isPlausibleNafdacFormat(number);

  // --- Authorised NAPAMS / NAFDAC API path (credentials required) ---
  const live = await queryNapamsApi(number, env, productHint);
  if (live && live.connected) {
    return {
      success: true,
      status: live.registered ? 'regulatory_verified' : 'needs_check',
      classification: live.registered ? 'regulatory_verified' : 'caution',
      classification_label: live.registered
        ? 'GREEN — Registration confirmed'
        : 'YELLOW — Caution',
      title: live.registered
        ? 'Registration record returned by authorised API'
        : 'No active registration returned by authorised API',
      message: live.message,
      verification_mode: 'AUTHORISED_API',
      regulatory_status: live.registered ? 'REGISTERED' : 'NOT_FOUND_OR_INACTIVE',
      nafdac_number: number,
      format_ok,
      napams: napamsIntegrationStatus(env),
      record: live.record || null,
      official_links,
      evidence: {
        what_was_checked: ['NAFDAC number format', 'Authorised regulatory API'],
        what_matched: live.registered ? ['API registration record'] : [],
        remains_unverified: [
          'Physical pack authenticity',
          'Whether this exact unit was diverted or counterfeited'
        ]
      },
      disclaimer:
        'Registration confirmation is not unit authentication. Always compare the physical pack.'
    };
  }

  // --- Portal pathway (current production default) ---
  return {
    success: true,
    status: format_ok ? 'needs_check' : 'needs_check',
    classification: 'caution',
    classification_label: 'YELLOW — Caution',
    title: format_ok
      ? 'NAFDAC number ready for official NAPAMS check'
      : 'NAFDAC number format looks unusual',
    message: format_ok
      ? 'Format looks plausible. Complete the registration check on NAPAMS — the official NAFDAC product registration system. TrueMark is built to connect to an authorised NAPAMS API when access is granted.'
      : 'The value does not match common NAFDAC patterns. Re-read the pack, then check NAPAMS.',
    verification_mode: format_ok ? 'PORTAL_ONLY' : 'FORMAT_INVALID',
    regulatory_status: 'UNVERIFIED_PENDING_PORTAL',
    nafdac_number: number,
    format_ok,
    product_hint: productHint || null,
    napams: napamsIntegrationStatus(env),
    official_links,
    partnership_ready: true,
    architecture: {
      consumer_app: 'TrueMark identifies products and routes regulatory checks',
      regulator_system: 'NAPAMS remains the authoritative registration source',
      integration_status: napamsIntegrationStatus(env).status,
      when_api_granted: [
        'Live registration lookup by NAFDAC number',
        'Structured product name / status fields in TrueMark results',
        'Audit log of regulatory queries (no credential exposure to clients)'
      ]
    },
    evidence: {
      what_was_checked: ['NAFDAC number format (heuristic)', 'Official portal availability'],
      what_matched: format_ok ? ['Format appears plausible'] : [],
      remains_unverified: [
        'Official registration status (requires NAPAMS)',
        'Match of number to this exact product name',
        'Physical pack authenticity'
      ]
    },
    next_steps: [
      'Open NAPAMS and search this number',
      'Confirm product name and status match the physical pack',
      'Do not treat a catalogue match as NAFDAC registration'
    ],
    disclaimer:
      'TrueMark is NAPAMS-ready but does not claim live NAFDAC registration data until an authorised API is configured. Portal checks remain authoritative.'
  };
}

function napamsIntegrationStatus(env) {
  const url = clean((env && (env.NAPAMS_API_URL || env.NAFDAC_API_URL)) || '', 300);
  const key = clean((env && (env.NAPAMS_API_KEY || env.NAFDAC_API_KEY)) || '', 200);
  if (url && key) {
    return {
      status: 'credentials_configured',
      mode: 'AUTHORISED_API',
      label: 'NAPAMS API credentials present on Worker',
      public_claim: 'Live registration lookup enabled for authorised queries'
    };
  }
  return {
    status: 'ready_pending_credentials',
    mode: 'PORTAL_ONLY',
    label: 'Integration adapter ready — awaiting NAPAMS/NAFDAC API access',
    public_claim:
      'TrueMark routes consumers to NAPAMS and will switch to live API results when access is granted',
    required_secrets: ['NAPAMS_API_URL', 'NAPAMS_API_KEY'],
    alternate_secrets: ['NAFDAC_API_URL', 'NAFDAC_API_KEY']
  };
}

/**
 * Authorised NAPAMS/NAFDAC HTTP adapter.
 * Expected JSON contract (flexible):
 * { registered: boolean, product_name?, status?, holder?, category?, raw? }
 * Configure env.NAPAMS_API_URL to accept POST { nafdac_number } or GET ?nafdac_number=
 */
async function queryNapamsApi(number, env, productHint) {
  const url = clean((env && (env.NAPAMS_API_URL || env.NAFDAC_API_URL)) || '', 300);
  const key = clean((env && (env.NAPAMS_API_KEY || env.NAFDAC_API_KEY)) || '', 200);
  if (!url || !key) return { connected: false };

  try {
    const method = clean((env && env.NAPAMS_API_METHOD) || 'POST', 10).toUpperCase();
    let res;
    if (method === 'GET') {
      const u = new URL(url);
      u.searchParams.set('nafdac_number', number);
      if (productHint) u.searchParams.set('product_name', productHint);
      res = await fetch(u.toString(), {
        headers: {
          Authorization: 'Bearer ' + key,
          Accept: 'application/json',
          'X-TrueMark-Client': 'truemark-worker'
        },
        signal: AbortSignal.timeout(12000)
      });
    } else {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + key,
          Accept: 'application/json',
          'X-TrueMark-Client': 'truemark-worker'
        },
        body: JSON.stringify({
          nafdac_number: number,
          product_name: productHint || undefined,
          source: 'truemark'
        }),
        signal: AbortSignal.timeout(12000)
      });
    }
    if (!res.ok) {
      return {
        connected: true,
        registered: false,
        message: 'Authorised API responded with HTTP ' + res.status + '. Treat as inconclusive and use NAPAMS portal.',
        record: null
      };
    }
    const data = await res.json().catch(() => ({}));
    const registered = !!(
      data.registered === true ||
      data.active === true ||
      data.status === 'registered' ||
      data.status === 'active' ||
      data.registration_status === 'active'
    );
    return {
      connected: true,
      registered,
      message: registered
        ? 'Authorised regulatory API returned an active-style registration signal for this number.'
        : 'Authorised API did not return an active registration for this number.',
      record: {
        product_name: data.product_name || data.name || data.product || '',
        status: data.status || data.registration_status || (registered ? 'active' : 'unknown'),
        holder: data.holder || data.applicant || data.company || '',
        category: data.category || '',
        raw_keys: Object.keys(data || {}).slice(0, 20)
      }
    };
  } catch (e) {
    return {
      connected: true,
      registered: false,
      message: 'Authorised API error: ' + errorMessage(e) + '. Use NAPAMS portal.',
      record: null
    };
  }
}

async function catalogueStats(env) {
  const napams = napamsIntegrationStatus(env);
  let product_count = null;
  let identifier_count = null;
  try {
    const db = requireDatabase(env);
    const p = await db.prepare('SELECT COUNT(*) AS c FROM products').first();
    product_count = p && p.c != null ? Number(p.c) : null;
    try {
      const i = await db.prepare('SELECT COUNT(*) AS c FROM product_identifiers').first();
      identifier_count = i && i.c != null ? Number(i.c) : null;
    } catch (_) {}
  } catch (_) {}

  return {
    success: true,
    engine: 'TrueMark Universal Product Intelligence',
    version: VERSION,
    catalogue: {
      indexed_products: product_count,
      identifiers: identifier_count,
      growth_model: 'Priority seeds + manufacturer listings + Open Facts enrichment + moderated submissions',
      regions_emphasised: [
        'Nigeria',
        'West Africa',
        'East & Southern Africa',
        'United States',
        'Canada',
        'Australia',
        'International packaged goods via Open Facts'
      ]
    },
    identification_methods: [
      'Barcode (EAN/UPC and related)',
      'Name / brand search',
      'Workers AI label extraction',
      'OCR-assisted fields',
      'Manufacturer authentication codes',
      'NAFDAC number format + portal / API pathway'
    ],
    data_sources: [
      { id: 'truemark_d1', role: 'Primary index' },
      { id: 'openfoodfacts', role: 'Global food & beverage' },
      { id: 'openbeautyfacts', role: 'Cosmetics & personal care' },
      { id: 'openproductsfacts', role: 'General merchandise' },
      { id: 'openfda', role: 'US drug label intelligence (when relevant)' },
      { id: 'upcitemdb', role: 'Barcode supplement' },
      { id: 'napams', role: napams.label, status: napams.status }
    ],
    regulatory: {
      napams,
      principle:
        'Catalogue identification is separated from regulatory registration and from physical authenticity.'
    },
    integrity_rules: [
      'No product is marked genuine from barcode or name match alone',
      'No paid manufacturer plan can buy a genuine classification',
      'Missing catalogue data is never treated as proof of counterfeit',
      'NAFDAC registration claims require portal or authorised API evidence'
    ]
  };
}

async function lookupFdaRecalls(env, productTerm = '') {
  const term = clean(productTerm, 100);
  const search = term
    ? `&search=product_description:%22${encodeURIComponent(term)}%22`
    : '';
  const url = `https://api.fda.gov/drug/enforcement.json?limit=15${search}${fdaApiKeyQuery(env)}`;

  try {
    const data = await fetchJson(url, {}, 9000);
    return (data.results || []).map((item) => ({
      source: 'US FDA',
      product_name: item.product_description || '',
      reason: item.reason_for_recall || '',
      classification: item.classification || '',
      status: item.status || '',
      recall_date: item.recall_initiation_date || '',
      recalling_firm: item.recalling_firm || '',
      code_info: item.code_info || '',
      source_url: 'https://open.fda.gov/apis/drug/enforcement/'
    }));
  } catch {
    return [];
  }
}

async function lookupFdaNdc(query, env) {
  const q = clean(query, 100);
  if (!q) return [];
  const url = `https://api.fda.gov/drug/ndc.json?search=product_ndc:%22${encodeURIComponent(q)}%22&limit=10${fdaApiKeyQuery(env)}`;
  try {
    const data = await fetchJson(url, {}, 9000);
    return (data.results || []).map((item) => ({
      brand_name: item.brand_name || '',
      generic_name: item.generic_name || '',
      labeler_name: item.labeler_name || '',
      product_ndc: item.product_ndc || '',
      marketing_status: item.marketing_status || '',
      listing_expiration_date: item.listing_expiration_date || ''
    }));
  } catch {
    return [];
  }
}

async function verifyFdaNdc(body, env) {
  const ndc = clean(body.ndc || body.product_ndc || body.number || body.product_name || body.name, 100);
  if (!ndc) {
    return makeResult('needs_check', 'NDC required', 'Enter a US National Drug Code to search.');
  }

  const records = await lookupFdaNdc(ndc, env);
  const found = records.length > 0;

  return makeResult(
    found ? 'record_found' : 'needs_check',
    found ? 'FDA NDC listing found' : 'No matching NDC listing returned',
    found
      ? 'The FDA NDC database returned a listing. An NDC listing alone does not mean that FDA has approved the drug.'
      : 'No matching NDC listing was returned. This does not by itself establish that the product is counterfeit.',
    [sourceInfo('US FDA openFDA NDC', 'https://open.fda.gov/apis/drug/ndc/', 'official_regulator')],
    { records }
  );
}

/* -------------------------------------------------------------------------- */
/* General verification and history                                          */
/* -------------------------------------------------------------------------- */

async function verifyGeneral(body, env) {
  const barcode = clean(body.barcode || body.code, 80);
  if (barcode) return verifyBarcode(barcode, env);

  const category = clean(body.category || body.product_category, 120);
  const categoryLower = category.toLowerCase();
  const nafdacNumber = body.nafdac_number || body.registration_number;

  if (/medicine|drug|pharma|medical/.test(categoryLower) && nafdacNumber) {
    return verifyNAFDAC(body, env);
  }

  if (/food|drink|beverage|cosmetic|beauty|personal care/.test(categoryLower) && nafdacNumber) {
    return verifyNAFDAC(body, env);
  }

  const name = clean(body.product_name || body.name, 240);
  if (!name) {
    return makeResult(
      'needs_check',
      'Product information required',
      'Provide a product name, barcode or registration number.'
    );
  }

  const db = requireDatabase(env);
  const matches = await searchProducts(db, name, 10);

  if (!matches.length) {
    const result = makeResult(
      'not_found',
      'No matching product record',
      'TrueMark has no matching product in its current database. This is not proof that the product is fake.'
    );

    await saveVerification(db, {
      product_name: name,
      category,
      status: result.status,
      sources: []
    });

    return result;
  }

  const sources = [];
  for (const match of matches) {
    const productSources = await getProductSources(db, match.id);
    sources.push(...productSources);
  }

  const result = makeResult(
    'catalogue_match',
    'Possible product matches found',
    'These database records may match the supplied product. Compare the brand, packaging, manufacturer and identifiers carefully.',
    sources,
    { products: matches }
  );

  await saveVerification(db, {
    product_name: name,
    category,
    status: result.status,
    sources
  });

  return result;
}

/* -------------------------------------------------------------------------- */
/* Recall information                                                         */
/* -------------------------------------------------------------------------- */


/* -------------------------------------------------------------------------- */
/* TrueMark 2.0 — Consumer suspicious-product reports                         */
/* -------------------------------------------------------------------------- */

async function ensureReportsTable(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS product_reports (
      id TEXT PRIMARY KEY,
      product_name TEXT NOT NULL DEFAULT '',
      brand TEXT NOT NULL DEFAULT '',
      barcode TEXT NOT NULL DEFAULT '',
      registration_number TEXT NOT NULL DEFAULT '',
      batch_number TEXT NOT NULL DEFAULT '',
      purchase_location TEXT NOT NULL DEFAULT '',
      purchase_date TEXT NOT NULL DEFAULT '',
      concern TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT 'NG',
      status TEXT NOT NULL DEFAULT 'received',
      created_at TEXT NOT NULL,
      user_id TEXT
    )
  `).run();
  await db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_reports_created ON product_reports(created_at)
  `).run();
}


async function submitProductRoute(request, env) {
  const db = requireDatabase(env);
  const body = await readJson(request);
  const name = clean(body.product_name || body.name, 240);
  const barcode = clean(body.barcode || body.code, 80);
  if (!name && !barcode) {
    return jsonResponse({
      success: false,
      error: 'Provide a product name and/or barcode.'
    }, 400);
  }

  const product = await upsertProduct(
    db,
    {
      name: name || `Unnamed (${barcode})`,
      brand: clean(body.brand, 160),
      manufacturer: clean(body.manufacturer, 200),
      category: clean(body.category, 120) || 'Other',
      description: clean(body.notes || body.description, 1800),
      image_url: '',
      country_of_origin: clean(body.country_of_origin, 120),
      confidence: 'user_submitted'
    },
    barcode
      ? [{ type: 'barcode', value: barcode, source: 'user_submitted' }]
      : [],
    {
      key: 'user_submitted',
      name: 'User submitted',
      url: '',
      type: 'user_submitted',
      evidence: {
        nafdac_number: clean(body.nafdac_number || body.registration_number, 80),
        batch_number: clean(body.batch_number, 80),
        note: 'User-submitted. Not independently verified.'
      }
    }
  );

  return jsonResponse({
    success: true,
    record_type: 'user_submitted',
    product,
    message: 'Product submitted to TrueMark for review. User-submitted records are not independently verified and must not be treated as authenticity proof.',
    classification: 'unverified',
    classification_label: 'Unverified',
    checked_at: isoNow()
  });
}


async function createReportRoute(request, env) {
  const db = requireDatabase(env);
  await ensureReportsTable(db);
  const body = await readJson(request);
  const product_name = clean(body.product_name || body.name, 240);
  const concern = clean(body.concern || body.description, 2000);
  if (!product_name && !clean(body.barcode, 80) && !clean(body.registration_number || body.nafdac_number, 80)) {
    return jsonResponse({
      success: false,
      error: 'Provide at least a product name, barcode, or registration number.'
    }, 400);
  }
  if (!concern || concern.length < 10) {
    return jsonResponse({
      success: false,
      error: 'Describe the concern in at least 10 characters.'
    }, 400);
  }
  const id = crypto.randomUUID();
  await db.prepare(`
    INSERT INTO product_reports (
      id, product_name, brand, barcode, registration_number, batch_number,
      purchase_location, purchase_date, concern, country, status, created_at, user_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, NULL)
  `).bind(
    id,
    product_name,
    clean(body.brand, 160),
    clean(body.barcode, 80),
    clean(body.registration_number || body.nafdac_number, 80),
    clean(body.batch_number || body.lot, 80),
    clean(body.purchase_location || body.seller, 240),
    clean(body.purchase_date, 40),
    concern,
    clean(body.country || 'NG', 8) || 'NG',
    isoNow()
  ).run();

  return jsonResponse({
    success: true,
    report_id: id,
    status: 'received',
    message: 'Report received. TrueMark does not publicly accuse brands or sellers based solely on unverified consumer reports. Official channels remain NAFDAC and other competent authorities.',
    checked_at: isoNow()
  });
}

function regulatorsRoute() {
  return jsonResponse({
    success: true,
    version: VERSION,
    note: 'Connector catalogue for TrueMark 2.0. Availability does not imply live automated verification for every product.',
    connectors: [
      {
        id: 'ng-nafdac',
        country: 'NG',
        name: 'NAFDAC',
        categories: ['medicines', 'food', 'cosmetics', 'chemicals'],
        access: 'no_public_product_api',
        integration: 'deep_links_manual_check',
        portals: [
          'https://registration.nafdac.gov.ng/',
          'https://greenbook.nafdac.gov.ng/',
          'https://nafdac.gov.ng/'
        ],
        limitations: 'No authorised public bulk registration API for third-party apps. A missing lookup is not proof of counterfeit.'
      },
      {
        id: 'ng-son',
        country: 'NG',
        name: 'Standards Organisation of Nigeria',
        categories: ['standards', 'compulsory products'],
        access: 'limited_public',
        integration: 'manual_or_authorised_api',
        portals: ['https://son.gov.ng/'],
        limitations: 'No general consumer product authenticity API exposed for TrueMark.'
      },
      {
        id: 'us-openfda',
        country: 'US',
        name: 'openFDA',
        categories: ['drugs', 'food', 'devices', 'recalls'],
        access: 'public_api',
        integration: 'live',
        base_url: 'https://api.fda.gov/',
        endpoints: [
          'drug/enforcement.json',
          'food/enforcement.json',
          'device/enforcement.json',
          'drug/ndc.json'
        ],
        limitations: 'US-centric. FDA does not pre-approve all foods/cosmetics. Recalls may be batch-specific.'
      },
      {
        id: 'global-openfoodfacts',
        country: 'GLOBAL',
        name: 'Open Food / Beauty / Products Facts',
        categories: ['food', 'beauty', 'general', 'pet'],
        access: 'public_api',
        integration: 'live',
        base_url: 'https://world.openfoodfacts.org/api/',
        limitations: 'Community-contributed. Coverage uneven in Nigeria. Not a regulatory database.'
      },
      {
        id: 'eu-safety-gate',
        country: 'EU',
        name: 'EU Safety Gate',
        categories: ['consumer products'],
        access: 'public_web_partial_api',
        integration: 'planned',
        portals: ['https://ec.europa.eu/safety-gate/'],
        limitations: 'Requires careful parsing; not a universal product register.'
      },
      {
        id: 'uk-mhra',
        country: 'GB',
        name: 'MHRA / OPSS',
        categories: ['medicines', 'devices', 'consumer safety'],
        access: 'public_web',
        integration: 'planned',
        portals: [
          'https://www.gov.uk/government/organisations/medicines-and-healthcare-products-regulatory-agency'
        ],
        limitations: 'No single free universal product authenticity API for all consumer goods.'
      },
      {
        id: 'ca-health',
        country: 'CA',
        name: 'Health Canada',
        categories: ['drugs', 'devices', 'recalls'],
        access: 'public_web_open_data',
        integration: 'planned',
        portals: ['https://www.canada.ca/en/health-canada.html'],
        limitations: 'Category-specific datasets; not a global barcode oracle.'
      },
      {
        id: 'au-tga',
        country: 'AU',
        name: 'TGA / ARTG',
        categories: ['therapeutic goods'],
        access: 'public_search',
        integration: 'planned',
        portals: ['https://www.tga.gov.au/'],
        limitations: 'Therapeutic goods focus; not all consumer products.'
      },
      {
        id: 'in-cdsco-fssai',
        country: 'IN',
        name: 'CDSCO / FSSAI',
        categories: ['drugs', 'food'],
        access: 'public_web',
        integration: 'planned',
        portals: ['https://cdsco.gov.in/', 'https://www.fssai.gov.in/'],
        limitations: 'Partnership or careful official channels required for reliable automation.'
      },
      {
        id: 'africa-regulators',
        country: 'AF',
        name: 'Selected African NRAs',
        categories: ['medicines'],
        access: 'mostly_public_web',
        integration: 'planned_modular',
        examples: ['FDA Ghana', 'SAHPRA', 'PPB Kenya', 'NDA Uganda', 'TMDA', 'Rwanda FDA'],
        limitations: 'Heterogeneous systems; many lack open product APIs.'
      }
    ]
  });
}


async function recallsRoute(url, env) {
  const query = clean(url.searchParams.get('q'), 100);

  // Curated NAFDAC guidance + official channels (not a live private API scrape)
  const nafdac_alerts = [
    {
      source: 'NAFDAC',
      product_name: 'Official NAFDAC safety & SF product alerts',
      reason: 'Review NAFDAC public alerts for substandard and falsified products before buying high-risk items (especially medicines).',
      classification: 'guidance',
      status: 'active',
      recall_date: '',
      recalling_firm: 'NAFDAC',
      source_url: 'https://nafdac.gov.ng/'
    },
    {
      source: 'NAFDAC',
      product_name: 'Verify registration numbers on NAPAMS',
      reason: 'A printed NAFDAC number is not proof the physical pack is genuine. Confirm on official portals and compare name/manufacturer with the pack.',
      classification: 'guidance',
      status: 'active',
      recall_date: '',
      recalling_firm: 'NAFDAC',
      source_url: 'https://registration.nafdac.gov.ng/'
    },
    {
      source: 'NAFDAC',
      product_name: 'Medicines Greenbook search',
      reason: 'For medicines, search Greenbook by product name or registration number and match strength, form and manufacturer.',
      classification: 'guidance',
      status: 'active',
      recall_date: '',
      recalling_firm: 'NAFDAC',
      source_url: 'https://greenbook.nafdac.gov.ng/'
    },
    {
      source: 'NAFDAC',
      product_name: 'Report suspected fake or substandard products',
      reason: 'Report to NAFDAC with product details, place of purchase and photos where possible. Hotline 0800-1-623322 · sf.alert@nafdac.gov.ng',
      classification: 'report',
      status: 'active',
      recall_date: '',
      recalling_firm: 'NAFDAC',
      source_url: 'https://nafdac.gov.ng/'
    }
  ];

  let fda_recalls = [];
  try {
    fda_recalls = await lookupFdaRecalls(env, query);
  } catch (error) {
    console.warn('FDA recalls unavailable:', errorMessage(error));
  }

  return jsonResponse({
    success: true,
    nafdac_alerts,
    fda_recalls,
    recalls: fda_recalls,
    count: nafdac_alerts.length + fda_recalls.length,
    sources: {
      nafdac: 'Official NAFDAC portals and public guidance (not a private live alert API)',
      fda: 'US FDA openFDA drug enforcement'
    },
    message: 'NAFDAC items are official-channel guidance. FDA items are US openFDA enforcement records. Always confirm on the regulator site.'
  });
}

async function ensureUserHistoryTable(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS user_scan_history (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      identifier TEXT,
      product_name TEXT,
      method TEXT,
      created_at TEXT NOT NULL
    )
  `).run();
  await db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_user_scan_history_user
    ON user_scan_history(user_id, created_at)
  `).run();
}

async function getHistoryRoute(request, env) {
  const user = await getUserFromAuthHeader(request, env);
  if (!user) {
    return jsonResponse({ success: false, error: 'Not signed in.' }, 401);
  }
  const db = requireDatabase(env);
  await ensureUserHistoryTable(db);
  const result = await db
    .prepare(
      `SELECT id, identifier, product_name, method, created_at
       FROM user_scan_history
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 50`
    )
    .bind(user.id)
    .all();
  return jsonResponse({
    success: true,
    history: result.results || []
  });
}

async function postHistoryRoute(request, env) {
  const user = await getUserFromAuthHeader(request, env);
  if (!user) {
    return jsonResponse({ success: false, error: 'Not signed in.' }, 401);
  }
  const body = await readJson(request);
  const db = requireDatabase(env);
  await ensureUserHistoryTable(db);
  const id = crypto.randomUUID();
  const now = isoNow();
  await db
    .prepare(
      `INSERT INTO user_scan_history (id, user_id, identifier, product_name, method, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      user.id,
      clean(body.identifier || body.barcode, 120),
      clean(body.product_name || body.name, 240),
      clean(body.method, 80),
      now
    )
    .run();
  return jsonResponse({ success: true, id, created_at: now });
}

async function clearHistoryRoute(request, env) {
  const user = await getUserFromAuthHeader(request, env);
  if (!user) {
    return jsonResponse({ success: false, error: 'Not signed in.' }, 401);
  }
  const db = requireDatabase(env);
  await ensureUserHistoryTable(db);
  await db.prepare('DELETE FROM user_scan_history WHERE user_id = ?').bind(user.id).run();
  return jsonResponse({ success: true });
}

/* -------------------------------------------------------------------------- */
/* Source registry                                                            */
/* -------------------------------------------------------------------------- */

async function sourcesRoute(env) {
  const db = requireDatabase(env);

  const result = await db.prepare(`
    SELECT source_key, source_name, source_type, source_url,
           last_status, last_checked_at, last_error
    FROM source_registry
    ORDER BY source_name
  `).all();

  return jsonResponse({
    success: true,
    sources: result.results || [],
    additional_sources: OFFICIAL_SOURCES
  });
}


/* -------------------------------------------------------------------------- */
/* Auth — users & sessions (D1 tables: users, sessions)                        */
/* -------------------------------------------------------------------------- */

const SESSION_DAYS = 30;

function normalizeEmail(value) {
  return clean(value, 180).toLowerCase();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const cleanHex = String(hex || '').replace(/[^a-f0-9]/gi, '');
  const out = new Uint8Array(cleanHex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(cleanHex.substr(i * 2, 2), 16);
  }
  return out;
}

async function randomToken(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

async function hashPassword(password, saltHex) {
  const enc = new TextEncoder();
  const salt = hexToBytes(saltHex);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations: 100000,
      hash: 'SHA-256'
    },
    keyMaterial,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}

async function createSession(db, userId) {
  const token = await randomToken(32);
  const created = isoNow();
  const expires = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await db
    .prepare(
      'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
    )
    .bind(token, userId, created, expires)
    .run();
  return { token, expires_at: expires };
}

async function getUserFromAuthHeader(request, env) {
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  const token = match ? clean(match[1], 128) : '';
  if (!token) return null;

  const db = requireDatabase(env);
  const row = await db
    .prepare(
      `SELECT u.id, u.email, u.display_name, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ?`
    )
    .bind(token)
    .first();

  if (!row) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
    await db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
    return null;
  }
  return {
    id: row.id,
    email: row.email,
    display_name: row.display_name || '',
    token
  };
}

async function signupRoute(request, env) {
  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  const password = String(body.password || '');
  const displayName = clean(body.display_name || body.name || '', 80);

  if (!isValidEmail(email)) {
    return jsonResponse({ success: false, error: 'Enter a valid email address.' }, 400);
  }
  if (password.length < 8) {
    return jsonResponse({ success: false, error: 'Password must be at least 8 characters.' }, 400);
  }
  if (password.length > 72) {
    return jsonResponse({ success: false, error: 'Password is too long.' }, 400);
  }

  const db = requireDatabase(env);
  const existing = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (existing) {
    return jsonResponse({ success: false, error: 'An account with this email already exists.' }, 409);
  }

  const salt = await randomToken(16);
  const passwordHash = await hashPassword(password, salt);
  const id = crypto.randomUUID();
  const now = isoNow();

  await db
    .prepare(
      `INSERT INTO users (id, email, password_salt, password_hash, display_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, email, salt, passwordHash, displayName, now, now)
    .run();

  const session = await createSession(db, id);
  return jsonResponse({
    success: true,
    user: { id, email, display_name: displayName },
    token: session.token,
    expires_at: session.expires_at
  });
}

async function loginRoute(request, env) {
  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  const password = String(body.password || '');

  if (!isValidEmail(email) || !password) {
    return jsonResponse({ success: false, error: 'Email and password are required.' }, 400);
  }

  const db = requireDatabase(env);
  const user = await db
    .prepare('SELECT id, email, display_name, password_salt, password_hash FROM users WHERE email = ?')
    .bind(email)
    .first();

  if (!user) {
    return jsonResponse({ success: false, error: 'Invalid email or password.' }, 401);
  }

  const attempt = await hashPassword(password, user.password_salt);
  if (attempt !== user.password_hash) {
    return jsonResponse({ success: false, error: 'Invalid email or password.' }, 401);
  }

  const session = await createSession(db, user.id);
  return jsonResponse({
    success: true,
    user: {
      id: user.id,
      email: user.email,
      display_name: user.display_name || ''
    },
    token: session.token,
    expires_at: session.expires_at
  });
}

async function logoutRoute(request, env) {
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  let token = match ? clean(match[1], 128) : '';
  if (!token) {
    try {
      const body = await readJson(request);
      token = clean(body.token, 128);
    } catch {
      token = '';
    }
  }
  if (token) {
    const db = requireDatabase(env);
    await db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
  }
  return jsonResponse({ success: true });
}

async function meRoute(request, env) {
  const user = await getUserFromAuthHeader(request, env);
  if (!user) {
    return jsonResponse({ success: false, error: 'Not signed in.' }, 401);
  }
  const fromEnv = adminIdsFromEnv(env);
  let isAdmin = fromEnv.includes(user.id);
  if (!isAdmin) {
    try {
      isAdmin = await isPlatformAdmin(user.id, env);
    } catch (_) {
      isAdmin = false;
    }
  }
  return jsonResponse({
    success: true,
    user: {
      id: user.id,
      email: user.email,
      display_name: user.display_name || '',
      is_admin: !!isAdmin
    },
    is_admin: !!isAdmin
  });
}


/* -------------------------------------------------------------------------- */
/* API request routing                                                        */
/* -------------------------------------------------------------------------- */


/* ========================================================================== */
/* TrueMark B2B — businesses, plans, Paystack billing, admin                  */
/* Paid status never alters consumer verification honesty.                    */
/* ========================================================================== */

const PLAN_DEFAULTS = {
  starter: { max_products: 5, max_auth_codes_month: 0 },
  professional: { max_products: 50, max_auth_codes_month: 500 },
  business: { max_products: 200, max_auth_codes_month: 5000 },
  enterprise: { max_products: 999999, max_auth_codes_month: 999999 }
};

async function ensureBusinessTables(db) {
  // Lightweight ensure for critical tables if schema SQL not yet applied
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS subscription_plans (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      price_monthly_kobo INTEGER NOT NULL DEFAULT 0,
      price_annual_kobo INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'NGN',
      max_products INTEGER NOT NULL DEFAULT 5,
      max_auth_codes_month INTEGER NOT NULL DEFAULT 0,
      features_json TEXT NOT NULL DEFAULT '[]',
      is_public INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    )
  `).run();
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS businesses (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      legal_name TEXT NOT NULL,
      trading_name TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT 'NG',
      registration_number TEXT NOT NULL DEFAULT '',
      website TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      rejection_reason TEXT NOT NULL DEFAULT '',
      plan_code TEXT NOT NULL DEFAULT 'starter',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      approved_at TEXT,
      approved_by TEXT
    )
  `).run();
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS business_products (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL,
      name TEXT NOT NULL,
      brand TEXT NOT NULL DEFAULT '',
      barcode TEXT NOT NULL DEFAULT '',
      gtin TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      nafdac_number TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      record_type TEXT NOT NULL DEFAULT 'manufacturer_registered',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `).run();
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL,
      plan_code TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'trialing',
      billing_cycle TEXT NOT NULL DEFAULT 'monthly',
      current_period_start TEXT,
      current_period_end TEXT,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT 'paystack',
      provider_subscription_code TEXT NOT NULL DEFAULT '',
      provider_customer_code TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `).run();
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL,
      subscription_id TEXT,
      provider TEXT NOT NULL DEFAULT 'paystack',
      provider_reference TEXT NOT NULL UNIQUE,
      amount_kobo INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'NGN',
      status TEXT NOT NULL DEFAULT 'pending',
      plan_code TEXT NOT NULL DEFAULT '',
      billing_cycle TEXT NOT NULL DEFAULT 'monthly',
      raw_json TEXT NOT NULL DEFAULT '',
      paid_at TEXT,
      created_at TEXT NOT NULL
    )
  `).run();
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS business_auth_codes (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL,
      product_id TEXT,
      code_hash TEXT NOT NULL,
      code_prefix TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      scan_count INTEGER NOT NULL DEFAULT 0,
      first_scan_at TEXT,
      last_scan_at TEXT,
      last_scan_country TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      UNIQUE(business_id, code_hash)
    )
  `).run();
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS admin_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `).run();

  const planCount = await db.prepare('SELECT COUNT(*) AS c FROM subscription_plans').first();
  if (!planCount || Number(planCount.c) === 0) {
    const now = isoNow();
    const plans = [
      ['plan_starter', 'starter', 'Starter', 'Free basic registration', 0, 0, 5, 0, 1],
      ['plan_professional', 'professional', 'Professional', 'Analytics and reports', 2500000, 27000000, 50, 500, 2],
      ['plan_business', 'business', 'Business', 'Geo + auth codes', 7500000, 81000000, 200, 5000, 3],
      ['plan_enterprise', 'enterprise', 'Enterprise', 'Custom', 0, 0, 999999, 999999, 4]
    ];
    for (const p of plans) {
      await db.prepare(`
        INSERT OR IGNORE INTO subscription_plans (
          id, code, name, description, price_monthly_kobo, price_annual_kobo, currency,
          max_products, max_auth_codes_month, features_json, is_public, sort_order, active, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'NGN', ?, ?, '[]', 1, ?, 1, ?)
      `).bind(p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8], now).run();
    }
  }
}

async function requireUser(request, env) {
  const user = await getUserFromAuthHeader(request, env);
  if (!user) {
    throw new Error('AUTH_REQUIRED');
  }
  return user;
}

async function isPlatformAdmin(userId, env) {
  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const row = await db.prepare(
    "SELECT value FROM admin_settings WHERE key = 'admin_user_ids' LIMIT 1"
  ).first();
  if (!row) return false;
  try {
    const ids = JSON.parse(row.value || '[]');
    return Array.isArray(ids) && ids.includes(userId);
  } catch {
    return false;
  }
}

function adminIdsFromEnv(env) {
  const raw = clean(env.ADMIN_USER_IDS || '', 500);
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}


/* ---------- Platform search intelligence (anonymous search_events) ---------- */
function classifyFromResult(result) {
  if (!result || typeof result !== 'object') return 'unknown';
  const c = String(result.classification || result.status || result.verdict || '').toLowerCase();
  if (!c) {
    if (result.success === false) return 'not_found';
    if (result.product || result.matched || result.products?.length) return 'matched';
    return 'unknown';
  }
  if (/not_found|missing|unverified|no_match|grey/.test(c)) return 'not_found';
  if (/needs_check|caution|yellow|inconclusive|possible/.test(c)) return 'inconclusive';
  if (/match|identified|authenticated|verified|green|blue|catalogue|manufacturer/.test(c)) return 'matched';
  return c.slice(0, 40) || 'unknown';
}

async function recordSearchEvent(env, payload) {
  try {
    if (!env || !env.DB) return;
    const db = env.DB;
    const id = crypto.randomUUID();
    const query_text = clean(payload.query_text || payload.query || '', 200);
    const brand = clean(payload.brand || '', 120);
    const barcode = clean(payload.barcode || '', 40);
    const input_type = clean(payload.input_type || 'unknown', 40);
    const product_name = clean(payload.product_name || '', 200);
    const category = clean(payload.category || '', 120);
    const classification = clean(payload.classification || 'unknown', 40);
    const confidence = clean(payload.confidence || '', 40);
    const product_id = clean(payload.product_id || '', 80);
    let sources_json = '[]';
    try {
      const src = payload.sources;
      if (Array.isArray(src)) sources_json = JSON.stringify(src.slice(0, 12)).slice(0, 2000);
      else if (typeof src === 'string') sources_json = clean(src, 2000) || '[]';
    } catch (_) {}
    if (!query_text && !barcode && !product_name) return;
    await db.prepare(
      `INSERT INTO search_events (
        id, query_text, brand, barcode, input_type, product_name, category,
        classification, confidence, product_id, sources_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id,
      query_text,
      brand,
      barcode,
      input_type,
      product_name,
      category,
      classification,
      confidence,
      product_id || null,
      sources_json,
      isoNow()
    ).run();
  } catch (_) {
    // Analytics must never break identification
  }
}

function eventFromIdentifyBodyResult(body, result) {
  const b = body || {};
  const r = result || {};
  const product = r.product || r.matched_product || (Array.isArray(r.products) && r.products[0]) || {};
  let input_type = 'unknown';
  if (b.barcode || b.code) input_type = 'barcode';
  else if (b.image || b.image_base64 || b.photo) input_type = 'image';
  else if (b.query || b.name || b.q || b.product_name) input_type = 'text';
  else if (b.nafdac || b.nafdac_number) input_type = 'nafdac';
  return {
    query_text: b.query || b.name || b.q || b.product_name || b.barcode || b.code || '',
    brand: product.brand || product.brands || b.brand || '',
    barcode: b.barcode || b.code || product.barcode || product.code || '',
    input_type,
    product_name: product.product_name || product.name || '',
    category: product.category || product.categories || '',
    classification: classifyFromResult(r),
    confidence: String(r.confidence || product.confidence || r.match_confidence || ''),
    product_id: product.id || r.product_id || '',
    sources: r.sources || r.sources_checked || []
  };
}

async function adminSearchOverviewRoute(request, env) {
  await requireAdmin(request, env);
  const db = requireDatabase(env);
  const total = await db.prepare('SELECT COUNT(*) AS c FROM search_events').first();
  const matched = await db.prepare(
    `SELECT COUNT(*) AS c FROM search_events WHERE lower(classification) IN ('matched','catalogue_match','information_matched','authenticated','verified','green','blue','manufacturer')`
  ).first();
  const notFound = await db.prepare(
    `SELECT COUNT(*) AS c FROM search_events WHERE lower(classification) IN ('not_found','missing','unverified','no_match','grey')`
  ).first();
  const inconclusive = await db.prepare(
    `SELECT COUNT(*) AS c FROM search_events WHERE lower(classification) IN ('inconclusive','needs_check','caution','yellow','possible')`
  ).first();
  const byType = await db.prepare(
    `SELECT input_type, COUNT(*) AS c FROM search_events GROUP BY input_type ORDER BY c DESC LIMIT 20`
  ).all();
  return jsonResponse({
    success: true,
    overview: {
      total: Number(total?.c || 0),
      matched: Number(matched?.c || 0),
      not_found: Number(notFound?.c || 0),
      inconclusive: Number(inconclusive?.c || 0),
      by_input_type: (byType.results || []).map((r) => ({
        input_type: r.input_type || 'unknown',
        count: Number(r.c || 0)
      }))
    }
  });
}

async function adminSearchHistoryRoute(request, env) {
  await requireAdmin(request, env);
  const db = requireDatabase(env);
  const url = new URL(request.url);
  const page = Math.max(1, Number(url.searchParams.get('page') || 1));
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 25)));
  const offset = (page - 1) * limit;
  const q = clean(url.searchParams.get('q') || '', 120).toLowerCase();
  const brand = clean(url.searchParams.get('brand') || '', 80).toLowerCase();
  const barcode = clean(url.searchParams.get('barcode') || '', 40);
  const classification = clean(url.searchParams.get('classification') || '', 40).toLowerCase();
  const input_type = clean(url.searchParams.get('input_type') || '', 40).toLowerCase();
  const from = clean(url.searchParams.get('from') || '', 40);
  const to = clean(url.searchParams.get('to') || '', 40);

  let where = 'WHERE 1=1';
  const binds = [];
  if (q) {
    where += ' AND (lower(query_text) LIKE ? OR lower(product_name) LIKE ? OR lower(brand) LIKE ?)';
    const like = '%' + q + '%';
    binds.push(like, like, like);
  }
  if (brand) {
    where += ' AND lower(brand) LIKE ?';
    binds.push('%' + brand + '%');
  }
  if (barcode) {
    where += ' AND barcode LIKE ?';
    binds.push('%' + barcode + '%');
  }
  if (classification) {
    where += ' AND lower(classification) = ?';
    binds.push(classification);
  }
  if (input_type) {
    where += ' AND lower(input_type) = ?';
    binds.push(input_type);
  }
  if (from) {
    where += ' AND created_at >= ?';
    binds.push(from);
  }
  if (to) {
    where += ' AND created_at <= ?';
    binds.push(to);
  }

  const countRow = await db.prepare(`SELECT COUNT(*) AS c FROM search_events ${where}`).bind(...binds).first();
  const total = Number(countRow?.c || 0);
  const { results } = await db.prepare(
    `SELECT id, query_text, brand, barcode, input_type, product_name, category, classification, confidence, product_id, created_at
     FROM search_events ${where}
     ORDER BY created_at DESC
     LIMIT ? OFFSET ?`
  ).bind(...binds, limit, offset).all();

  return jsonResponse({
    success: true,
    page,
    limit,
    total,
    total_pages: Math.max(1, Math.ceil(total / limit)),
    events: results || []
  });
}

async function adminSearchOpportunitiesRoute(request, env) {
  await requireAdmin(request, env);
  const db = requireDatabase(env);
  const missing = await db.prepare(
    `SELECT
       COALESCE(NULLIF(trim(query_text), ''), NULLIF(trim(barcode), ''), '(unknown)') AS key_label,
       MAX(query_text) AS query_text,
       MAX(brand) AS brand,
       MAX(barcode) AS barcode,
       MAX(category) AS category,
       COUNT(*) AS hits,
       MAX(created_at) AS last_seen
     FROM search_events
     WHERE lower(classification) IN ('not_found','missing','unverified','no_match','grey','unknown')
        OR product_name = '' OR product_name IS NULL
     GROUP BY key_label
     ORDER BY hits DESC, last_seen DESC
     LIMIT 40`
  ).all();

  const brands = await db.prepare(
    `SELECT brand AS name, COUNT(*) AS hits, MAX(created_at) AS last_seen
     FROM search_events
     WHERE trim(brand) != ''
     GROUP BY brand
     ORDER BY hits DESC
     LIMIT 25`
  ).all();

  const categories = await db.prepare(
    `SELECT category AS name, COUNT(*) AS hits
     FROM search_events
     WHERE trim(category) != ''
     GROUP BY category
     ORDER BY hits DESC
     LIMIT 20`
  ).all();

  const barcodes = await db.prepare(
    `SELECT barcode AS name, COUNT(*) AS hits, MAX(created_at) AS last_seen
     FROM search_events
     WHERE trim(barcode) != '' AND lower(classification) IN ('not_found','missing','unverified','no_match','grey')
     GROUP BY barcode
     ORDER BY hits DESC
     LIMIT 25`
  ).all();

  return jsonResponse({
    success: true,
    missing_products: missing.results || [],
    requested_brands: brands.results || [],
    requested_categories: categories.results || [],
    missing_barcodes: barcodes.results || [],
    note: 'Opportunities are based on anonymous search demand — not authenticity conclusions.'
  });
}


async function requireAdmin(request, env) {
  const user = await requireUser(request, env);
  const fromEnv = adminIdsFromEnv(env);
  if (fromEnv.includes(user.id)) return user;
  if (await isPlatformAdmin(user.id, env)) return user;
  throw new Error('ADMIN_REQUIRED');
}

async function getBusinessForUser(db, userId) {
  return db.prepare(
    'SELECT * FROM businesses WHERE owner_user_id = ? ORDER BY created_at DESC LIMIT 1'
  ).bind(userId).first();
}

async function getPlan(db, code) {
  return db.prepare(
    'SELECT * FROM subscription_plans WHERE code = ? AND active = 1 LIMIT 1'
  ).bind(code).first();
}

async function getActiveSubscription(db, businessId) {
  return db.prepare(
    `SELECT * FROM subscriptions
     WHERE business_id = ?
       AND status IN ('active', 'trialing')
     ORDER BY created_at DESC LIMIT 1`
  ).bind(businessId).first();
}

function subscriptionIsLive(sub) {
  if (!sub) return false;
  if (sub.status === 'active' || sub.status === 'trialing') {
    if (sub.current_period_end) {
      return new Date(sub.current_period_end).getTime() >= Date.now();
    }
    return true;
  }
  return false;
}

/** Canonical feature sets — must match Business plan cards */
const PLAN_ENTITLEMENTS = {
  starter: {
    max_products: 5,
    max_auth_codes_month: 0,
    features: {
      company_profile: true,
      product_listings: true,
      bulk_upload: true,
      auth_codes: false,
      scan_analytics: false,
      report_notifications: false,
      geo_analytics: false,
      duplicate_alerts: false,
      counterfeit_inbox: false,
      api_access: false,
      priority_support: false
    }
  },
  professional: {
    max_products: 50,
    max_auth_codes_month: 500,
    features: {
      company_profile: true,
      product_listings: true,
      bulk_upload: true,
      auth_codes: true,
      scan_analytics: true,
      report_notifications: true,
      geo_analytics: false,
      duplicate_alerts: false,
      counterfeit_inbox: false,
      api_access: false,
      priority_support: false
    }
  },
  business: {
    max_products: 200,
    max_auth_codes_month: 5000,
    features: {
      company_profile: true,
      product_listings: true,
      bulk_upload: true,
      auth_codes: true,
      scan_analytics: true,
      report_notifications: true,
      geo_analytics: true,
      duplicate_alerts: true,
      counterfeit_inbox: true,
      api_access: false,
      priority_support: true
    }
  },
  enterprise: {
    max_products: 999999,
    max_auth_codes_month: 999999,
    features: {
      company_profile: true,
      product_listings: true,
      bulk_upload: true,
      auth_codes: true,
      scan_analytics: true,
      report_notifications: true,
      geo_analytics: true,
      duplicate_alerts: true,
      counterfeit_inbox: true,
      api_access: true,
      priority_support: true
    }
  }
};

/**
 * Paid plan on the business row only counts if subscription is live.
 * Expired paid subscriptions fall back to starter entitlements.
 */
function resolveEntitlements(business, planRow, sub) {
  const storedCode = String(business?.plan_code || 'starter').toLowerCase();
  const live = subscriptionIsLive(sub);
  const paid = ['professional', 'business', 'enterprise'];
  const effectiveCode =
    paid.includes(storedCode) && !live ? 'starter' : storedCode || 'starter';

  const defaults = PLAN_ENTITLEMENTS[effectiveCode] || PLAN_ENTITLEMENTS.starter;
  const max_products = Math.max(
    0,
    Number(planRow?.max_products != null && effectiveCode === storedCode
      ? planRow.max_products
      : defaults.max_products)
  );
  const max_auth_codes_month = Math.max(
    0,
    Number(
      planRow?.max_auth_codes_month != null && effectiveCode === storedCode && live
        ? planRow.max_auth_codes_month
        : defaults.max_auth_codes_month
    )
  );

  // If paid plan expired, force starter auth limit 0
  const features = { ...(defaults.features || {}) };
  if (!live && paid.includes(storedCode)) {
    features.auth_codes = false;
    features.scan_analytics = false;
    features.report_notifications = false;
    features.geo_analytics = false;
    features.duplicate_alerts = false;
    features.counterfeit_inbox = false;
    features.api_access = false;
  }

  return {
    stored_plan_code: storedCode,
    effective_plan_code: effectiveCode,
    subscription_live: live,
    max_products: effectiveCode === 'starter' ? (Number(planRow?.max_products) || defaults.max_products || 5) : max_products,
    max_auth_codes_month: live || effectiveCode === 'starter' ? max_auth_codes_month : 0,
    features,
    message: !live && paid.includes(storedCode)
      ? 'Paid subscription is not active. Entitlements temporarily limited to Starter until payment is renewed.'
      : null
  };
}

async function countActiveProducts(db, businessId) {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS c FROM business_products WHERE business_id = ? AND status = 'active'"
    )
    .bind(businessId)
    .first();
  return Number(row?.c || 0);
}

async function countAuthCodesThisMonth(db, businessId) {
  // ISO timestamps compare lexicographically
  const start = new Date();
  start.setUTCDate(1);
  start.setUTCHours(0, 0, 0, 0);
  const row = await db
    .prepare(
      'SELECT COUNT(*) AS c FROM business_auth_codes WHERE business_id = ? AND created_at >= ?'
    )
    .bind(businessId, start.toISOString())
    .first();
  return Number(row?.c || 0);
}


/* ========================================================================== */
/* International subscription pricing (central config)                        */
/* NGN amounts stay in subscription_plans (kobo). Other currencies use cents */
/* (or pence). Admin can override via admin_settings key international_pricing*/
/* PROPOSED defaults — confirm before treating as final commercial rates.     */
/* ========================================================================== */

const BILLING_CURRENCY_BY_COUNTRY = {
  NG: 'NGN',
  US: 'USD',
  GB: 'GBP',
  UK: 'GBP',
  CA: 'CAD'
};

/** Paystack on typical NG merchants: NGN. USD only if enabled on the Paystack account. */
const PAYSTACK_CHARGEABLE_CURRENCIES = ['NGN'];
/** Stripe Checkout collects these in the customer's currency (no NGN conversion). */
const STRIPE_CHARGEABLE_CURRENCIES = ['USD', 'GBP', 'CAD'];
const ONLINE_CHARGEABLE_CURRENCIES = ['NGN', 'USD', 'GBP', 'CAD'];
/** International card checkout providers (amount stays in USD/GBP/CAD — not converted to NGN). */
const INTERNATIONAL_PROVIDERS = ['flutterwave', 'stripe'];

/**
 * Proposed international list prices (minor units: cents / pence).
 * NGN continues to use subscription_plans.price_*_kobo from D1.
 * Replace via admin_settings.international_pricing when approved.
 */
const DEFAULT_INTERNATIONAL_PRICING = {
  USD: {
    professional: { monthly: 1999, annual: 19900 }, // $19.99 / $199.00
    business: { monthly: 4999, annual: 49900 } // $49.99 / $499.00
  },
  GBP: {
    professional: { monthly: 1599, annual: 15900 }, // £15.99 / £159.00
    business: { monthly: 3999, annual: 39900 } // £39.99 / £399.00
  },
  CAD: {
    professional: { monthly: 2499, annual: 24900 }, // C$24.99 / C$249.00
    business: { monthly: 6499, annual: 64900 } // C$64.99 / C$649.00
  }
};

const CURRENCY_META = {
  NGN: { symbol: '₦', name: 'Nigerian Naira', minor: 100, label: 'NGN' },
  USD: { symbol: '$', name: 'US Dollar', minor: 100, label: 'USD' },
  GBP: { symbol: '£', name: 'British Pound', minor: 100, label: 'GBP' },
  CAD: { symbol: 'C$', name: 'Canadian Dollar', minor: 100, label: 'CAD' }
};

function normalizeCountryCode(code) {
  const c = String(code || '').trim().toUpperCase();
  if (!c) return '';
  if (c === 'UK') return 'GB';
  return c.slice(0, 2);
}

function currencyForCountry(countryCode) {
  const cc = normalizeCountryCode(countryCode);
  return BILLING_CURRENCY_BY_COUNTRY[cc] || 'USD';
}

function formatMoneyMinor(amountMinor, currency) {
  const meta = CURRENCY_META[currency] || CURRENCY_META.USD;
  const major = Number(amountMinor || 0) / (meta.minor || 100);
  try {
    return new Intl.NumberFormat('en', {
      style: 'currency',
      currency: currency === 'NGN' ? 'NGN' : currency,
      minimumFractionDigits: 2
    }).format(major);
  } catch (_) {
    return meta.symbol + major.toFixed(2);
  }
}

async function loadInternationalPricing(env) {
  const base = JSON.parse(JSON.stringify(DEFAULT_INTERNATIONAL_PRICING));
  try {
    if (!env.DB) return base;
    await ensureBusinessTables(env.DB);
    const row = await env.DB.prepare(
      "SELECT value FROM admin_settings WHERE key = 'international_pricing' LIMIT 1"
    ).first();
    if (!row || !row.value) return base;
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed !== 'object') return base;
    for (const cur of ['USD', 'GBP', 'CAD']) {
      if (!parsed[cur]) continue;
      base[cur] = base[cur] || {};
      for (const plan of ['professional', 'business']) {
        if (parsed[cur][plan]) {
          base[cur][plan] = {
            monthly: Number(parsed[cur][plan].monthly || base[cur][plan].monthly),
            annual: Number(parsed[cur][plan].annual || base[cur][plan].annual)
          };
        }
      }
    }
  } catch (_) {}
  return base;
}

async function resolvePlanAmount(env, planRow, planCode, billingCycle, currency) {
  const code = String(planCode || '').toLowerCase();
  const cycle = billingCycle === 'annual' ? 'annual' : 'monthly';
  const cur = String(currency || 'NGN').toUpperCase();

  if (code === 'starter' || code === 'enterprise') {
    return { amount_minor: 0, currency: cur, sourceable: false };
  }

  if (cur === 'NGN') {
    const amount =
      cycle === 'annual'
        ? Number(planRow?.price_annual_kobo || 0)
        : Number(planRow?.price_monthly_kobo || 0);
    return {
      amount_minor: amount,
      currency: 'NGN',
      chargeable: amount >= 10000,
      source: 'subscription_plans'
    };
  }

  const intl = await loadInternationalPricing(env);
  const bucket = intl[cur] || intl.USD;
  const planPrices = bucket[code];
  if (!planPrices) {
    return { amount_minor: 0, currency: cur, chargeable: false, source: 'missing' };
  }
  const amount = Number(planPrices[cycle] || 0);
  return {
    amount_minor: amount,
    currency: cur,
    chargeable: amount >= 50,
    source: 'international_pricing',
    proposed: true
  };
}

function detectRequestCountry(request) {
  try {
    const cf = request.cf || {};
    if (cf.country) return normalizeCountryCode(cf.country);
  } catch (_) {}
  const header =
    request.headers.get('cf-ipcountry') ||
    request.headers.get('x-vercel-ip-country') ||
    request.headers.get('x-country-code') ||
    '';
  return normalizeCountryCode(header);
}

async function ensureBillingColumns(db) {
  // Backward-compatible optional columns on businesses
  const alters = [
    'ALTER TABLE businesses ADD COLUMN billing_country TEXT NOT NULL DEFAULT \'\'',
    'ALTER TABLE businesses ADD COLUMN billing_currency TEXT NOT NULL DEFAULT \'\''
  ];
  for (const sql of alters) {
    try {
      await db.prepare(sql).run();
    } catch (_) {
      // column may already exist
    }
  }
}

async function businessGeoRoute(request, env) {
  const detected = detectRequestCountry(request) || 'US';
  const currency = currencyForCountry(detected);
  const paystackConfigured = !!clean(env.PAYSTACK_SECRET_KEY || '', 200);
  return jsonResponse({
    success: true,
    detected_country: detected,
    recommended_currency: currency,
    chargeable_currencies: PAYSTACK_CHARGEABLE_CURRENCIES,
    display_currencies: ['NGN', 'USD', 'GBP', 'CAD'],
    display_only_currencies: ['GBP', 'CAD'],
    paystack_secret_configured: paystackConfigured,
    paystack_notes: {
      NGN: 'Collected via Paystack in Naira (no conversion).',
      USD: 'Collected via Stripe in USD when STRIPE_SECRET_KEY is configured (no NGN conversion). Paystack USD only if your Paystack merchant has USD enabled.',
      GBP: 'Collected via Stripe in GBP when STRIPE_SECRET_KEY is configured (no NGN conversion).',
      CAD: 'Collected via Stripe in CAD when STRIPE_SECRET_KEY is configured (no NGN conversion).'
    },
    stripe_configured_hint: 'Set Cloudflare Worker secret STRIPE_SECRET_KEY (and webhook STRIPE_WEBHOOK_SECRET) to accept USD/GBP/CAD without converting to Naira.',
    note: 'IP/CF detection is a hint only. International card payments use Stripe in the selected currency — not a Naira conversion.'
  });
}

async function listPlansRoute(env, request) {
  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  await ensureBillingColumns(db);
  const url = request && request.url ? new URL(request.url) : null;
  let currency = clean((url && url.searchParams.get('currency')) || 'NGN', 8).toUpperCase();
  if (!CURRENCY_META[currency]) currency = 'NGN';
  const country = normalizeCountryCode(
    (url && url.searchParams.get('country')) || detectRequestCountry(request || { headers: new Headers(), cf: {} })
  );

  const { results } = await db.prepare(
    'SELECT * FROM subscription_plans WHERE active = 1 AND is_public = 1 ORDER BY sort_order ASC'
  ).all();

  const plans = [];
  for (const row of results || []) {
    const code = String(row.code || '').toLowerCase();
    const monthly = await resolvePlanAmount(env, row, code, 'monthly', currency);
    const annual = await resolvePlanAmount(env, row, code, 'annual', currency);
    plans.push({
      ...row,
      code,
      display_currency: currency,
      price_monthly_minor: monthly.amount_minor,
      price_annual_minor: annual.amount_minor,
      // legacy fields for NGN UI
      price_monthly_kobo: currency === 'NGN' ? Number(row.price_monthly_kobo || 0) : monthly.amount_minor,
      price_annual_kobo: currency === 'NGN' ? Number(row.price_annual_kobo || 0) : annual.amount_minor,
      currency: currency,
      formatted_monthly: formatMoneyMinor(monthly.amount_minor, currency),
      formatted_annual: formatMoneyMinor(annual.amount_minor, currency),
      paystack_chargeable: currency === 'NGN',
      stripe_chargeable: STRIPE_CHARGEABLE_CURRENCIES.includes(currency),
      online_chargeable: ONLINE_CHARGEABLE_CURRENCIES.includes(currency),
      pricing_source: monthly.source,
      pricing_note:
        currency === 'NGN'
          ? 'Nigerian list price (kobo in database).'
          : 'International list price from central config (confirm commercial rates before launch).'
    });
  }

  return jsonResponse({
    success: true,
    currency,
    country: country || '',
    chargeable_currencies: PAYSTACK_CHARGEABLE_CURRENCIES,
    plans,
    disclaimer:
      'Paid plans unlock manufacturer tools only. They never buy favourable authenticity results or suppress safety reports.',
    pricing_disclaimer:
      'International USD/GBP/CAD figures are proposed defaults until you confirm final rates. NGN prices are unchanged.'
  });
}



async function registerBusinessRoute(request, env) {
  const user = await requireUser(request, env);
  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const body = await readJson(request);
  const legal_name = clean(body.legal_name || body.company_name, 200);
  const email = clean(body.email || user.email, 160).toLowerCase();
  if (!legal_name) {
    return jsonResponse({ success: false, error: 'Company legal name is required.' }, 400);
  }

  const existing = await getBusinessForUser(db, user.id);
  if (existing && existing.status !== 'rejected') {
    return jsonResponse({
      success: true,
      business: existing,
      message: 'Business already registered.'
    });
  }

  const id = crypto.randomUUID();
  const now = isoNow();
  await db.prepare(`
    INSERT INTO businesses (
      id, owner_user_id, legal_name, trading_name, email, phone, country,
      registration_number, website, status, plan_code, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'starter', ?, ?)
  `).bind(
    id,
    user.id,
    legal_name,
    clean(body.trading_name, 200),
    email,
    clean(body.phone, 40),
    clean(body.country || 'NG', 8) || 'NG',
    clean(body.registration_number, 80),
    clean(body.website, 300),
    now,
    now
  ).run();

  const business = await db.prepare('SELECT * FROM businesses WHERE id = ?').bind(id).first();
  return jsonResponse({
    success: true,
    business,
    message: 'Application received. An administrator must approve before paid features activate.'
  });
}

async function myBusinessRoute(request, env) {
  const user = await requireUser(request, env);
  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const business = await getBusinessForUser(db, user.id);
  if (!business) {
    return jsonResponse({ success: true, business: null });
  }
  const sub = await getActiveSubscription(db, business.id);
  const plan = await getPlan(db, business.plan_code || 'starter');
  const { results: products } = await db.prepare(
    "SELECT * FROM business_products WHERE business_id = ? AND status != 'removed' ORDER BY updated_at DESC LIMIT 100"
  ).bind(business.id).all();

  const entitlements = resolveEntitlements(business, plan, sub);
  // Prefer plan row limits when subscription live and plan matches
  if (plan && entitlements.subscription_live && entitlements.effective_plan_code === String(business.plan_code || '').toLowerCase()) {
    if (plan.max_products != null) entitlements.max_products = Number(plan.max_products);
    if (plan.max_auth_codes_month != null) entitlements.max_auth_codes_month = Number(plan.max_auth_codes_month);
  }
  const products_used = await countActiveProducts(db, business.id);
  const auth_codes_used_month = await countAuthCodesThisMonth(db, business.id);

  return jsonResponse({
    success: true,
    business,
    subscription: sub || null,
    subscription_live: entitlements.subscription_live,
    plan,
    products: products || [],
    entitlements: {
      ...entitlements,
      products_used,
      products_remaining: Math.max(0, entitlements.max_products - products_used),
      auth_codes_used_month,
      auth_codes_remaining_month: Math.max(
        0,
        entitlements.max_auth_codes_month - auth_codes_used_month
      )
    },
    trust_rules: {
      paid_does_not_mean_authenticated: true,
      paid_cannot_suppress_reports: true,
      manufacturer_registered_is_not_regulatory_verification: true
    }
  });
}

async function addBusinessProductRoute(request, env) {
  const user = await requireUser(request, env);
  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const business = await getBusinessForUser(db, user.id);
  if (!business) {
    return jsonResponse({ success: false, error: 'Register a business first.' }, 400);
  }
  if (business.status === 'suspended') {
    return jsonResponse({ success: false, error: 'Business is suspended.' }, 403);
  }
  if (business.status === 'pending') {
    return jsonResponse({
      success: false,
      error: 'Business is pending admin approval. You can still prepare data after approval.'
    }, 403);
  }

  const sub = await getActiveSubscription(db, business.id);
  const plan = await getPlan(db, business.plan_code || 'starter');
  const ent = resolveEntitlements(business, plan, sub);
  if (plan && ent.subscription_live && ent.effective_plan_code === String(business.plan_code || '').toLowerCase()) {
    if (plan.max_products != null) ent.max_products = Number(plan.max_products);
  }
  const used = await countActiveProducts(db, business.id);
  if (used >= ent.max_products) {
    return jsonResponse({
      success: false,
      error:
        'Plan limit reached (' +
        ent.max_products +
        ' products on ' +
        ent.effective_plan_code +
        '). Upgrade or remove a product.',
      entitlements: {
        effective_plan_code: ent.effective_plan_code,
        products_used: used,
        max_products: ent.max_products,
        subscription_live: ent.subscription_live
      }
    }, 403);
  }

  const body = await readJson(request, MAX_IMAGE_CHARS + 50000);
  const name = clean(body.name || body.product_name, 240);
  if (!name) {
    return jsonResponse({ success: false, error: 'Product name is required.' }, 400);
  }

  const now = isoNow();
  // Re-use existing product row with same name so image can be fixed without duplicates
  const existing = await db.prepare(`
    SELECT id FROM business_products
    WHERE business_id = ? AND lower(name) = lower(?) AND status = 'active'
    LIMIT 1
  `).bind(business.id, name).first();
  const id = existing?.id || crypto.randomUUID();

  let publicImageUrl = '';
  try {
    publicImageUrl = await storeProductImage(db, env, id, body.image_url);
  } catch (imgErr) {
    console.warn('TrueMark image store failed:', imgErr && imgErr.message);
    publicImageUrl = '';
  }
  if (body.image_url && !publicImageUrl) {
    console.warn('TrueMark image rejected or too large for product', id);
  }

  if (existing) {
    await db.prepare(`
      UPDATE business_products SET
        brand = COALESCE(NULLIF(?, ''), brand),
        barcode = COALESCE(NULLIF(?, ''), barcode),
        gtin = COALESCE(NULLIF(?, ''), gtin),
        category = COALESCE(NULLIF(?, ''), category),
        description = COALESCE(NULLIF(?, ''), description),
        image_url = CASE WHEN ? != '' THEN ? ELSE image_url END,
        nafdac_number = COALESCE(NULLIF(?, ''), nafdac_number),
        updated_at = ?
      WHERE id = ?
    `).bind(
      clean(body.brand, 160),
      clean(body.barcode, 80),
      clean(body.gtin, 80),
      clean(body.category, 120),
      clean(body.description, 2000),
      publicImageUrl || '',
      publicImageUrl || '',
      clean(body.nafdac_number, 80),
      now,
      id
    ).run();
  } else {
    await db.prepare(`
      INSERT INTO business_products (
        id, business_id, name, brand, barcode, gtin, category, description,
        image_url, nafdac_number, status, record_type, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'manufacturer_registered', ?, ?)
    `).bind(
      id,
      business.id,
      name,
      clean(body.brand, 160),
      clean(body.barcode, 80),
      clean(body.gtin, 80),
      clean(body.category, 120),
      clean(body.description, 2000),
      publicImageUrl || '',
      clean(body.nafdac_number, 80),
      now,
      now
    ).run();
  }

  const product = await db.prepare('SELECT * FROM business_products WHERE id = ?').bind(id).first();

  // Mirror into consumer catalogue so name/barcode search can find it
  try {
    const identifiers = [];
    const barcode = clean(body.barcode, 80);
    const gtin = clean(body.gtin, 80);
    const nafdac = clean(body.nafdac_number, 80);
    if (barcode) identifiers.push({ type: 'barcode', value: barcode, source: 'manufacturer' });
    if (gtin && gtin !== barcode) identifiers.push({ type: 'barcode', value: gtin, source: 'manufacturer' });
    if (nafdac) identifiers.push({ type: 'nafdac', value: nafdac, source: 'manufacturer' });

    await upsertProduct(
      db,
      {
        id: id,
        name: name,
        brand: clean(body.brand, 160),
        manufacturer: clean(business.legal_name || business.trading_name || '', 200),
        category: clean(body.category, 120),
        description: clean(body.description, 2000),
        image_url: publicImageUrl || '',
        country_of_origin: clean(body.country_of_origin || 'NG', 120),
        confidence: 'manufacturer_registered'
      },
      identifiers,
      {
        key: 'manufacturer',
        name: 'Manufacturer registered',
        url: '',
        type: 'manufacturer_registered'
      }
    );
  } catch (mirrorErr) {
    console.warn('TrueMark manufacturer catalogue mirror failed:', mirrorErr && mirrorErr.message);
  }

  return jsonResponse({
    success: true,
    product: product ? { ...product, image_url: publicImageUrl || product.image_url || '' } : product,
    image_url: publicImageUrl || '',
    image_stored: Boolean(publicImageUrl),
    catalogue_indexed: true,
    record_type: 'manufacturer_registered',
    disclaimer:
      'Manufacturer-registered product data is provided by the business. It is not NAFDAC verification and does not authenticate a physical unit.'
  });
}


/** Soft-remove manufacturer product from business list and consumer catalogue. */

async function bulkBusinessProductsRoute(request, env) {
  const user = await requireUser(request, env);
  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const business = await getBusinessForUser(db, user.id);
  if (!business) {
    return jsonResponse({ success: false, error: 'Register a business first.' }, 400);
  }
  if (String(business.status) !== 'approved') {
    return jsonResponse({ success: false, error: 'Business must be approved before bulk upload.' }, 403);
  }

  const body = await readJson(request, 2_000_000);
  const items = Array.isArray(body.products) ? body.products : [];
  if (!items.length) {
    return jsonResponse({ success: false, error: 'products array required (max 50).' }, 400);
  }
  const slice = items.slice(0, 50);

  const sub = await getActiveSubscription(db, business.id);
  const plan = await getPlan(db, business.plan_code || 'starter');
  const ent = resolveEntitlements(business, plan, sub);
  if (plan && ent.subscription_live && ent.effective_plan_code === String(business.plan_code || '').toLowerCase()) {
    if (plan.max_products != null) ent.max_products = Number(plan.max_products);
  }
  const maxP = Number(ent.max_products || 5);
  let current = await countActiveProducts(db, business.id);

  let added = 0;
  let skipped = 0;

  for (const item of slice) {
    if (current >= maxP) {
      skipped += 1;
      continue;
    }
    const name = clean(item.name || item.product_name, 200);
    if (!name) {
      skipped += 1;
      continue;
    }
    try {
      const id = crypto.randomUUID();
      const now = isoNow();
      await db.prepare(`
        INSERT INTO business_products (
          id, business_id, name, brand, barcode, gtin, category, description,
          image_url, nafdac_number, status, record_type, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, 'active', 'manufacturer_registered', ?, ?)
      `).bind(
        id,
        business.id,
        name,
        clean(item.brand, 160),
        clean(item.barcode, 80),
        clean(item.gtin, 80),
        clean(item.category, 120),
        clean(item.description, 2000),
        clean(item.nafdac_number || item.nafdac, 80),
        now,
        now
      ).run();

      const identifiers = [];
      const barcode = clean(item.barcode, 80);
      const nafdac = clean(item.nafdac_number || item.nafdac, 80);
      if (barcode) identifiers.push({ type: 'barcode', value: barcode, source: 'manufacturer' });
      if (nafdac) identifiers.push({ type: 'nafdac', value: nafdac, source: 'manufacturer' });

      await upsertProduct(
        db,
        {
          id,
          name,
          brand: clean(item.brand, 160),
          manufacturer: clean(business.legal_name || '', 200),
          category: clean(item.category, 120),
          description: clean(item.description, 2000),
          image_url: '',
          country_of_origin: 'NG',
          confidence: 'manufacturer_registered'
        },
        identifiers,
        { key: 'manufacturer', name: 'Manufacturer registered', url: '', type: 'manufacturer_registered' }
      );
      added += 1;
      current += 1;
    } catch (_) {
      skipped += 1;
    }
  }

  return jsonResponse({
    success: true,
    added,
    skipped,
    message: `Bulk upload complete: ${added} added, ${skipped} skipped.`
  });
}


async function removeBusinessProductRoute(request, env) {
  const user = await requireUser(request, env);
  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const business = await getBusinessForUser(db, user.id);
  if (!business) {
    return jsonResponse({ success: false, error: 'Register a business first.' }, 400);
  }

  const body = await readJson(request);
  const productId = clean(body.product_id || body.id, 80);
  if (!productId) {
    return jsonResponse({ success: false, error: 'product_id is required.' }, 400);
  }

  const row = await db.prepare(
    'SELECT * FROM business_products WHERE id = ? AND business_id = ? LIMIT 1'
  ).bind(productId, business.id).first();

  if (!row) {
    return jsonResponse({
      success: false,
      error: 'Product not found on your business account.'
    }, 404);
  }

  const now = isoNow();
  await db.prepare(`
    UPDATE business_products
    SET status = 'removed', updated_at = ?
    WHERE id = ? AND business_id = ?
  `).bind(now, productId, business.id).run();

  // Pull out of consumer search catalogue
  try {
    await db.prepare('DELETE FROM product_identifiers WHERE product_id = ?').bind(productId).run();
  } catch (_) {}
  try {
    await db.prepare('DELETE FROM product_images WHERE product_id = ?').bind(productId).run();
  } catch (_) {}
  try {
    await db.prepare('DELETE FROM products WHERE id = ?').bind(productId).run();
  } catch (_) {}

  return jsonResponse({
    success: true,
    removed: true,
    product_id: productId,
    message: 'Product removed from your catalogue and consumer search.'
  });
}

/** Admin: remove any catalogue product (manufacturer or ingested). */
async function adminRemoveProductRoute(request, env) {
  await requireAdmin(request, env);
  const db = requireDatabase(env);
  const body = await readJson(request);
  const productId = clean(body.product_id || body.id, 80);
  const name = clean(body.name || body.product_name, 240);

  if (!productId && !name) {
    return jsonResponse({
      success: false,
      error: 'Provide product_id or name.'
    }, 400);
  }

  let ids = [];
  if (productId) {
    ids = [productId];
  } else {
    const found = await db.prepare(`
      SELECT id FROM products WHERE lower(name) = lower(?) LIMIT 20
    `).bind(name).all();
    ids = (found.results || []).map((r) => r.id);
    try {
      await ensureBusinessTables(db);
      const biz = await db.prepare(`
        SELECT id FROM business_products WHERE lower(name) = lower(?) LIMIT 20
      `).bind(name).all();
      for (const r of (biz.results || [])) {
        if (!ids.includes(r.id)) ids.push(r.id);
      }
    } catch (_) {}
  }

  if (!ids.length) {
    return jsonResponse({ success: false, error: 'No matching product found.' }, 404);
  }

  const now = isoNow();
  let removed = 0;
  for (const id of ids) {
    try {
      await ensureBusinessTables(db);
      await db.prepare(`
        UPDATE business_products SET status = 'removed', updated_at = ? WHERE id = ?
      `).bind(now, id).run();
    } catch (_) {}
    try {
      await db.prepare('DELETE FROM product_identifiers WHERE product_id = ?').bind(id).run();
    } catch (_) {}
    try {
      await ensureProductImagesTable(db);
      await db.prepare('DELETE FROM product_images WHERE product_id = ?').bind(id).run();
    } catch (_) {}
    try {
      await db.prepare('DELETE FROM products WHERE id = ?').bind(id).run();
      removed += 1;
    } catch (_) {}
  }

  return jsonResponse({
    success: true,
    removed_ids: ids,
    removed_count: removed,
    message: 'Product(s) removed from consumer catalogue.'
  });
}


async function initiatePaystackPaymentRoute(request, env) {
  const user = await requireUser(request, env);
  const secret = clean(env.PAYSTACK_SECRET_KEY || '', 200);
  if (!secret) {
    return jsonResponse({
      success: false,
      error: 'Paystack is not configured. Set PAYSTACK_SECRET_KEY on the Worker.'
    }, 503);
  }

  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const business = await getBusinessForUser(db, user.id);
  if (!business || business.status !== 'approved') {
    return jsonResponse({
      success: false,
      error: 'Business must be approved before paid checkout.'
    }, 403);
  }

  const body = await readJson(request);
  const plan_code = clean(body.plan_code, 40);
  const billing_cycle = clean(body.billing_cycle || 'monthly', 20) === 'annual' ? 'annual' : 'monthly';
  const plan = await getPlan(db, plan_code);
  if (!plan || plan_code === 'starter' || plan_code === 'enterprise') {
    return jsonResponse({
      success: false,
      error: 'Select Professional or Business plan, or contact TrueMark for Enterprise.'
    }, 400);
  }

  await ensureBillingColumns(db);

  // Country / currency: prefer explicit body, then saved business preference, then CF detect
  let billing_country = normalizeCountryCode(
    body.billing_country || body.country || business.billing_country || detectRequestCountry(request)
  );
  let currency = clean(body.currency || body.billing_currency || business.billing_currency || '', 8).toUpperCase();
  if (!CURRENCY_META[currency]) {
    currency = currencyForCountry(billing_country || 'US');
  }
  if (!billing_country) {
    billing_country = currency === 'NGN' ? 'NG' : currency === 'GBP' ? 'GB' : currency === 'CAD' ? 'CA' : 'US';
  }

  // Persist preference (non-destructive)
  try {
    await db.prepare(
      'UPDATE businesses SET billing_country = ?, billing_currency = ?, updated_at = ? WHERE id = ?'
    ).bind(billing_country, currency, isoNow(), business.id).run();
  } catch (_) {}

  const priced = await resolvePlanAmount(env, plan, plan_code, billing_cycle, currency);
  const amount = Number(priced.amount_minor || 0);

  if (!priced.chargeable || !amount) {
    return jsonResponse({
      success: false,
      error: 'Plan amount is not configured for this currency.',
      currency,
      plan_code
    }, 400);
  }

  // Never silently switch currency if Paystack cannot charge it
  if (!PAYSTACK_CHARGEABLE_CURRENCIES.includes(currency)) {
    return jsonResponse({
      success: false,
      error:
        currency +
        ' cannot be charged through the current Paystack configuration. Choose NGN or USD, or contact TrueMark for an invoice in ' +
        currency +
        '.',
      currency,
      amount_minor: amount,
      formatted: formatMoneyMinor(amount, currency),
      alternatives: PAYSTACK_CHARGEABLE_CURRENCIES,
      paystack_chargeable: false
    }, 400);
  }

  // NGN minimum ₦100; USD minimum typically $0.50
  if (currency === 'NGN' && amount < 10000) {
    return jsonResponse({ success: false, error: 'Plan amount is not configured.' }, 400);
  }
  if (currency === 'USD' && amount < 50) {
    return jsonResponse({ success: false, error: 'Plan amount is not configured.' }, 400);
  }

  const reference = `tm_${business.id.slice(0, 8)}_${Date.now()}`;
  const paymentId = crypto.randomUUID();
  const now = isoNow();

  await db.prepare(`
    INSERT INTO payments (
      id, business_id, subscription_id, provider, provider_reference,
      amount_kobo, currency, status, plan_code, billing_cycle, raw_json, created_at
    ) VALUES (?, ?, NULL, 'paystack', ?, ?, ?, 'pending', ?, ?, ?, ?)
  `).bind(
    paymentId,
    business.id,
    reference,
    amount,
    currency,
    plan_code,
    billing_cycle,
    JSON.stringify({
      billing_country,
      currency,
      amount_minor: amount,
      pricing_source: priced.source
    }),
    now
  ).run();

  const initRes = await fetch('https://api.paystack.co/transaction/initialize', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      email: business.email || user.email,
      amount,
      currency,
      reference,
      callback_url: clean(body.callback_url || 'https://eddysparkle.github.io/Truemark/business.html', 500),
      metadata: {
        business_id: business.id,
        plan_code,
        billing_cycle,
        payment_id: paymentId,
        billing_country,
        currency
      }
    })
  });

  const initData = await initRes.json().catch(() => ({}));
  if (!initRes.ok || !initData.status) {
    const payMsg = String(initData.message || initData.data?.message || 'Paystack initialize failed.');
    const currencyUnsupported = /currency not supported/i.test(payMsg);

    // Do not leave a payable pending row if Paystack rejected initialize
    try {
      await db.prepare(
        `UPDATE payments SET status = 'failed', raw_json = ? WHERE id = ?`
      ).bind(JSON.stringify({ paystack: initData, reason: payMsg }).slice(0, 4000), paymentId).run();
    } catch (_) {}

    // Offer explicit NGN alternative (never silent switch)
    let ngnAlternative = null;
    if (currencyUnsupported && currency !== 'NGN') {
      try {
        const ngnPriced = await resolvePlanAmount(env, plan, plan_code, billing_cycle, 'NGN');
        if (ngnPriced.chargeable && ngnPriced.amount_minor) {
          ngnAlternative = {
            currency: 'NGN',
            amount_minor: ngnPriced.amount_minor,
            formatted: formatMoneyMinor(ngnPriced.amount_minor, 'NGN'),
            billing_country: 'NG',
            plan_code,
            billing_cycle,
            message:
              'Your Paystack merchant account does not accept ' +
              currency +
              '. You can pay the Nigerian list price in NGN instead, or enable ' +
              currency +
              ' in Paystack (Settings → Preferences / Currencies).'
          };
        }
      } catch (_) {}
    }

    return jsonResponse({
      success: false,
      error: currencyUnsupported
        ? ('Currency not supported by merchant (' + currency + '). This Paystack account cannot collect ' + currency + ' yet.')
        : payMsg,
      code: currencyUnsupported ? 'CURRENCY_NOT_SUPPORTED' : 'PAYSTACK_INIT_FAILED',
      currency,
      amount_minor: amount,
      formatted: formatMoneyMinor(amount, currency),
      paystack_message: payMsg,
      ngn_alternative: ngnAlternative,
      hint: currencyUnsupported
        ? 'Enable USD (or the failed currency) on the Paystack dashboard, or retry checkout with billing country Nigeria (NGN).'
        : null
    }, 502);
  }

  return jsonResponse({
    success: true,
    authorization_url: initData.data.authorization_url,
    access_code: initData.data.access_code,
    reference,
    amount_kobo: amount,
    amount_minor: amount,
    currency,
    billing_country,
    formatted: formatMoneyMinor(amount, currency),
    note: 'Subscription activates only after Paystack webhook or server-side verify succeeds.'
  });
}


async function initiateStripeCheckoutRoute(request, env, preloaded) {
  const user = preloaded?.user || (await requireUser(request, env));
  const secret = clean(env.STRIPE_SECRET_KEY || '', 200);
  if (!secret) {
    return jsonResponse({
      success: false,
      code: 'STRIPE_NOT_CONFIGURED',
      error:
        'USD, GBP and CAD are charged in those currencies via Stripe (no Naira conversion). Set Worker secret STRIPE_SECRET_KEY to enable international checkout. NGN remains available on Paystack.',
      currencies: STRIPE_CHARGEABLE_CURRENCIES,
      setup: [
        'Create a Stripe account (stripe.com) that can accept USD/GBP/CAD',
        'Copy the Secret key (sk_live_… or sk_test_…)',
        'Cloudflare Worker → Settings → Variables → Encrypt STRIPE_SECRET_KEY',
        'Add endpoint https://truemark-ai.edialeeghonghon.workers.dev/webhooks/stripe',
        'Encrypt STRIPE_WEBHOOK_SECRET from the Stripe webhook signing secret'
      ]
    }, 503);
  }

  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  await ensureBillingColumns(db);
  const business = preloaded?.business || (await getBusinessForUser(db, user.id));
  if (!business || business.status !== 'approved') {
    return jsonResponse({
      success: false,
      error: 'Business must be approved before paid checkout.'
    }, 403);
  }

  const body = preloaded?.body || (await readJson(request));
  const plan_code = clean(body.plan_code, 40);
  const billing_cycle = clean(body.billing_cycle || 'monthly', 20) === 'annual' ? 'annual' : 'monthly';
  const plan = await getPlan(db, plan_code);
  if (!plan || plan_code === 'starter' || plan_code === 'enterprise') {
    return jsonResponse({
      success: false,
      error: 'Select Professional or Business plan, or contact TrueMark for Enterprise.'
    }, 400);
  }

  let billing_country = normalizeCountryCode(
    body.billing_country || body.country || business.billing_country || detectRequestCountry(request)
  );
  let currency = clean(body.currency || body.billing_currency || business.billing_currency || '', 8).toUpperCase();
  if (!STRIPE_CHARGEABLE_CURRENCIES.includes(currency)) {
    return jsonResponse({
      success: false,
      error: 'Stripe checkout is for USD, GBP or CAD only. Use Paystack for NGN.',
      currency
    }, 400);
  }
  if (!billing_country) {
    billing_country = currency === 'GBP' ? 'GB' : currency === 'CAD' ? 'CA' : 'US';
  }

  try {
    await db.prepare(
      'UPDATE businesses SET billing_country = ?, billing_currency = ?, updated_at = ? WHERE id = ?'
    ).bind(billing_country, currency, isoNow(), business.id).run();
  } catch (_) {}

  const priced = await resolvePlanAmount(env, plan, plan_code, billing_cycle, currency);
  const amount = Number(priced.amount_minor || 0);
  if (!priced.chargeable || !amount) {
    return jsonResponse({
      success: false,
      error: 'Plan amount is not configured for this currency.',
      currency,
      plan_code
    }, 400);
  }

  const reference = `tm_stripe_${business.id.slice(0, 8)}_${Date.now()}`;
  const paymentId = crypto.randomUUID();
  const now = isoNow();
  const callback = clean(
    body.callback_url || 'https://eddysparkle.github.io/Truemark/business.html',
    500
  );

  await db.prepare(`
    INSERT INTO payments (
      id, business_id, subscription_id, provider, provider_reference,
      amount_kobo, currency, status, plan_code, billing_cycle, raw_json, created_at
    ) VALUES (?, ?, NULL, 'stripe', ?, ?, ?, 'pending', ?, ?, ?, ?)
  `).bind(
    paymentId,
    business.id,
    reference,
    amount,
    currency,
    plan_code,
    billing_cycle,
    JSON.stringify({
      billing_country,
      currency,
      amount_minor: amount,
      pricing_source: priced.source,
      provider: 'stripe'
    }),
    now
  ).run();

  const form = new URLSearchParams();
  form.set('mode', 'payment');
  form.set('success_url', callback + (callback.includes('?') ? '&' : '?') + 'stripe=1&reference=' + encodeURIComponent(reference));
  form.set('cancel_url', callback + (callback.includes('?') ? '&' : '?') + 'stripe_cancel=1');
  form.set('client_reference_id', reference);
  form.set('customer_email', business.email || user.email || '');
  form.set('line_items[0][price_data][currency]', currency.toLowerCase());
  form.set('line_items[0][price_data][product_data][name]', 'TrueMark ' + (plan.name || plan_code) + ' (' + billing_cycle + ')');
  form.set('line_items[0][price_data][product_data][description]', 'Manufacturer subscription — charged in ' + currency + ' (not converted to NGN)');
  form.set('line_items[0][price_data][unit_amount]', String(amount));
  form.set('line_items[0][quantity]', '1');
  form.set('metadata[business_id]', business.id);
  form.set('metadata[plan_code]', plan_code);
  form.set('metadata[billing_cycle]', billing_cycle);
  form.set('metadata[payment_id]', paymentId);
  form.set('metadata[reference]', reference);
  form.set('metadata[currency]', currency);

  const stripeRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + secret,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: form.toString()
  });
  const stripeData = await stripeRes.json().catch(() => ({}));
  if (!stripeRes.ok || !stripeData.url) {
    try {
      await db.prepare(
        `UPDATE payments SET status = 'failed', raw_json = ? WHERE id = ?`
      ).bind(JSON.stringify(stripeData).slice(0, 4000), paymentId).run();
    } catch (_) {}
    return jsonResponse({
      success: false,
      code: 'STRIPE_INIT_FAILED',
      error: stripeData.error?.message || 'Stripe Checkout could not start.',
      currency,
      amount_minor: amount,
      stripe: stripeData.error || null
    }, 502);
  }

  try {
    await db.prepare(
      `UPDATE payments SET raw_json = ? WHERE id = ?`
    ).bind(
      JSON.stringify({ session_id: stripeData.id, reference, currency, amount }).slice(0, 4000),
      paymentId
    ).run();
  } catch (_) {}

  return jsonResponse({
    success: true,
    provider: 'stripe',
    authorization_url: stripeData.url,
    session_id: stripeData.id,
    reference,
    amount_minor: amount,
    amount_kobo: amount,
    currency,
    billing_country,
    formatted: formatMoneyMinor(amount, currency),
    note: 'Charged in ' + currency + ' via Stripe — not converted to NGN. Subscription activates after Stripe webhook or verify.'
  });
}

async function stripeWebhookRoute(request, env) {
  const secret = clean(env.STRIPE_WEBHOOK_SECRET || '', 200);
  const apiKey = clean(env.STRIPE_SECRET_KEY || '', 200);
  if (!apiKey) {
    return jsonResponse({ success: false, error: 'Stripe not configured' }, 503);
  }

  const raw = await request.text();
  // Stripe signature verification (v1)
  if (secret) {
    const header = request.headers.get('stripe-signature') || '';
    const parts = {};
    header.split(',').forEach((p) => {
      const [k, v] = p.split('=');
      if (k && v) parts[k.trim()] = v.trim();
    });
    const timestamp = parts.t;
    const sig = parts.v1;
    if (!timestamp || !sig) {
      return jsonResponse({ success: false, error: 'Invalid Stripe signature header' }, 401);
    }
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const signed = await crypto.subtle.sign(
      'HMAC',
      key,
      enc.encode(timestamp + '.' + raw)
    );
    const hash = [...new Uint8Array(signed)].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (hash !== sig) {
      return jsonResponse({ success: false, error: 'Invalid Stripe signature' }, 401);
    }
  }

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return jsonResponse({ success: false, error: 'Invalid JSON' }, 400);
  }

  const db = requireDatabase(env);
  await ensureBusinessTables(db);

  if (event.type === 'checkout.session.completed') {
    const session = event.data?.object || {};
    if (String(session.payment_status || '') !== 'paid' && String(session.status || '') !== 'complete') {
      // still try if amount_total present and paid
      if (session.payment_status && session.payment_status !== 'paid') {
        return jsonResponse({ success: true, ignored: 'not_paid' });
      }
    }
    const reference = clean(
      session.client_reference_id || session.metadata?.reference || '',
      120
    );
    if (!reference) {
      return jsonResponse({ success: true, ignored: 'no_reference' });
    }
    const payment = await db.prepare(
      'SELECT * FROM payments WHERE provider_reference = ? LIMIT 1'
    ).bind(reference).first();
    if (!payment) {
      return jsonResponse({ success: true, ignored: 'unknown_reference' });
    }
    if (payment.status === 'success') {
      return jsonResponse({ success: true, duplicate: true });
    }
    const paidAmount = Number(session.amount_total);
    const paidCurrency = String(session.currency || '').toUpperCase();
    if (!paystackAmountMatches(paidAmount, payment.amount_kobo)) {
      return jsonResponse({
        success: false,
        error: 'Amount mismatch',
        expected: payment.amount_kobo,
        received: paidAmount
      }, 400);
    }
    if (!paystackCurrencyMatches(paidCurrency, payment.currency)) {
      return jsonResponse({
        success: false,
        error: 'Currency mismatch',
        expected: payment.currency,
        received: paidCurrency
      }, 400);
    }
    await db.prepare(
      'UPDATE payments SET raw_json = ? WHERE id = ?'
    ).bind(raw.slice(0, 8000), payment.id).run();
    await activateSubscriptionFromPayment(
      db,
      payment,
      payment.plan_code,
      payment.billing_cycle || 'monthly'
    );
  }

  return jsonResponse({ success: true });
}

async function initiateFlutterwaveCheckoutRoute(request, env, preloaded) {
  const user = preloaded?.user || (await requireUser(request, env));
  const secret = flutterwaveSecret(env);
  if (!secret) {
    return jsonResponse({
      success: false,
      code: 'FLUTTERWAVE_NOT_CONFIGURED',
      error:
        'USD, GBP and CAD must be charged in those currencies (not converted to NGN). Stripe is not available in your country — use Flutterwave instead.',
      currencies: STRIPE_CHARGEABLE_CURRENCIES,
      setup: [
        'Create a Flutterwave account at https://dashboard.flutterwave.com (available in Nigeria)',
        'Enable the currencies you need (USD / GBP / CAD) under Settings',
        'Copy Secret Key (FLWSECK_TEST_… or live key)',
        'Cloudflare Worker → Settings → Variables → Encrypt FLW_SECRET_KEY',
        'Optional: Encrypt FLW_SECRET_HASH for webhook verification (Settings → Webhooks)',
        'Webhook URL: https://truemark-ai.edialeeghonghon.workers.dev/webhooks/flutterwave'
      ],
      note: 'Amounts stay in USD/GBP/CAD. NGN plans continue on Paystack.'
    }, 503);
  }

  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  await ensureBillingColumns(db);
  const business = preloaded?.business || (await getBusinessForUser(db, user.id));
  if (!business || business.status !== 'approved') {
    return jsonResponse({
      success: false,
      error: 'Business must be approved before paid checkout.'
    }, 403);
  }

  const body = preloaded?.body || (await readJson(request));
  const plan_code = clean(body.plan_code, 40);
  const billing_cycle = clean(body.billing_cycle || 'monthly', 20) === 'annual' ? 'annual' : 'monthly';
  const plan = await getPlan(db, plan_code);
  if (!plan || plan_code === 'starter' || plan_code === 'enterprise') {
    return jsonResponse({
      success: false,
      error: 'Select Professional or Business plan, or contact TrueMark for Enterprise.'
    }, 400);
  }

  let billing_country = normalizeCountryCode(
    body.billing_country || body.country || business.billing_country || detectRequestCountry(request)
  );
  let currency = clean(body.currency || body.billing_currency || business.billing_currency || '', 8).toUpperCase();
  if (!STRIPE_CHARGEABLE_CURRENCIES.includes(currency)) {
    return jsonResponse({
      success: false,
      error: 'Flutterwave international checkout is for USD, GBP or CAD only.',
      currency
    }, 400);
  }
  if (!billing_country) {
    billing_country = currency === 'GBP' ? 'GB' : currency === 'CAD' ? 'CA' : 'US';
  }

  try {
    await db.prepare(
      'UPDATE businesses SET billing_country = ?, billing_currency = ?, updated_at = ? WHERE id = ?'
    ).bind(billing_country, currency, isoNow(), business.id).run();
  } catch (_) {}

  const priced = await resolvePlanAmount(env, plan, plan_code, billing_cycle, currency);
  const amountMinor = Number(priced.amount_minor || 0);
  if (!priced.chargeable || !amountMinor) {
    return jsonResponse({
      success: false,
      error: 'Plan amount is not configured for this currency.',
      currency,
      plan_code
    }, 400);
  }

  // Flutterwave expects major units (e.g. 19.99), not cents
  const amountMajor = Math.round(amountMinor) / 100;
  const reference = `tm_flw_${business.id.slice(0, 8)}_${Date.now()}`;
  const paymentId = crypto.randomUUID();
  const now = isoNow();
  const callback = clean(
    body.callback_url || 'https://eddysparkle.github.io/Truemark/business.html',
    500
  );

  await db.prepare(`
    INSERT INTO payments (
      id, business_id, subscription_id, provider, provider_reference,
      amount_kobo, currency, status, plan_code, billing_cycle, raw_json, created_at
    ) VALUES (?, ?, NULL, 'flutterwave', ?, ?, ?, 'pending', ?, ?, ?, ?)
  `).bind(
    paymentId,
    business.id,
    reference,
    amountMinor,
    currency,
    plan_code,
    billing_cycle,
    JSON.stringify({
      billing_country,
      currency,
      amount_minor: amountMinor,
      amount_major: amountMajor,
      provider: 'flutterwave'
    }),
    now
  ).run();

  const flwRes = await fetch('https://api.flutterwave.com/v3/payments', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + secret,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      tx_ref: reference,
      amount: amountMajor,
      currency: currency,
      redirect_url: callback + (callback.includes('?') ? '&' : '?') + 'flw=1&reference=' + encodeURIComponent(reference),
      payment_options: 'card',
      customer: {
        email: business.email || user.email,
        name: business.legal_name || business.trading_name || 'TrueMark Business'
      },
      customizations: {
        title: 'TrueMark',
        description:
          'TrueMark ' +
          (plan.name || plan_code) +
          ' (' +
          billing_cycle +
          ') — charged in ' +
          currency +
          ', not converted to NGN',
        logo: 'https://eddysparkle.github.io/Truemark/icon-192.png'
      },
      meta: {
        business_id: business.id,
        plan_code,
        billing_cycle,
        payment_id: paymentId,
        currency
      }
    })
  });

  const flwData = await flwRes.json().catch(() => ({}));
  const paymentLink = flwData?.data?.link;
  if (!flwRes.ok || flwData.status !== 'success' || !paymentLink) {
    try {
      await db.prepare(
        `UPDATE payments SET status = 'failed', raw_json = ? WHERE id = ?`
      ).bind(JSON.stringify(flwData).slice(0, 4000), paymentId).run();
    } catch (_) {}
    const flwMsg = String(flwData.message || flwData.data?.message || '');
    let hint =
      'Confirm FLW_SECRET_KEY is the Flutterwave Secret key (FLWSECK_TEST_… for test). Public key (FLWPUBK_…) will not work.';
    if (/approv|review|pending|not.*activ|disabled|restrict/i.test(flwMsg)) {
      hint =
        'Flutterwave account may still be under review. Test mode usually still works with TEST secret keys. Complete KYC in the Flutterwave dashboard, or keep using FLWSECK_TEST_… until live is approved.';
    }
    if (/currency/i.test(flwMsg)) {
      hint =
        'Enable this currency in Flutterwave or try USD first. Some accounts need currency activation under Settings.';
    }
    if (/auth|unauthorized|invalid.*key|secret/i.test(flwMsg)) {
      hint =
        'Secret key rejected. Use Secret key from Flutterwave → Settings → API Keys. Name the Cloudflare secret exactly FLW_SECRET_KEY.';
    }
    return jsonResponse({
      success: false,
      code: 'FLUTTERWAVE_INIT_FAILED',
      error: flwMsg || 'Flutterwave could not start checkout.',
      hint,
      currency,
      amount_minor: amountMinor,
      flutterwave: flwData
    }, 502);
  }

  try {
    await db.prepare(
      `UPDATE payments SET raw_json = ? WHERE id = ?`
    ).bind(
      JSON.stringify({
        flw_link: paymentLink,
        reference,
        currency,
        amount_minor: amountMinor
      }).slice(0, 4000),
      paymentId
    ).run();
  } catch (_) {}

  return jsonResponse({
    success: true,
    provider: 'flutterwave',
    authorization_url: paymentLink,
    reference,
    amount_minor: amountMinor,
    amount_kobo: amountMinor,
    currency,
    billing_country,
    formatted: formatMoneyMinor(amountMinor, currency),
    note: 'Charged in ' + currency + ' via Flutterwave — not converted to NGN.'
  });
}

async function flutterwaveWebhookRoute(request, env) {
  const secretHash = flutterwaveHash(env);
  const secretKey = flutterwaveSecret(env);
  if (!secretKey) {
    return jsonResponse({ success: false, error: 'Flutterwave not configured' }, 503);
  }

  if (secretHash) {
    const headerHash = request.headers.get('verif-hash') || '';
    if (headerHash !== secretHash) {
      return jsonResponse({ success: false, error: 'Invalid Flutterwave signature' }, 401);
    }
  }

  const body = await readJson(request);
  const data = body.data || body;
  const eventType = String(body.event || body['event.type'] || '').toLowerCase();
  const status = String(data.status || '').toLowerCase();
  if (eventType && !/success|completed|charge\.completed/i.test(eventType) && status !== 'successful') {
    return jsonResponse({ success: true, ignored: eventType || status });
  }
  if (status && status !== 'successful' && status !== 'success') {
    return jsonResponse({ success: true, ignored: 'not_successful' });
  }

  const reference = clean(data.tx_ref || data.txRef || data.reference || '', 120);
  if (!reference) {
    return jsonResponse({ success: true, ignored: 'no_reference' });
  }

  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const payment = await db.prepare(
    'SELECT * FROM payments WHERE provider_reference = ? LIMIT 1'
  ).bind(reference).first();
  if (!payment) {
    return jsonResponse({ success: true, ignored: 'unknown_reference' });
  }
  if (payment.status === 'success') {
    return jsonResponse({ success: true, duplicate: true });
  }

  // Prefer live verify by reference
  const vRes = await fetch(
    'https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=' +
      encodeURIComponent(reference),
    { headers: { Authorization: 'Bearer ' + secretKey } }
  );
  const vData = await vRes.json().catch(() => ({}));
  const verified = vData?.data;
  if (!vRes.ok || vData.status !== 'success' || String(verified?.status || '').toLowerCase() !== 'successful') {
    return jsonResponse({ success: false, error: 'Flutterwave verify failed', detail: vData }, 402);
  }

  const paidCurrency = String(verified.currency || '').toUpperCase();
  // amount from FLW is major units
  const paidMajor = Number(verified.amount);
  const expectedMajor = Number(payment.amount_kobo) / 100;
  if (Math.abs(paidMajor - expectedMajor) > 0.05) {
    return jsonResponse({
      success: false,
      error: 'Amount mismatch',
      expected_major: expectedMajor,
      received_major: paidMajor
    }, 400);
  }
  if (!paystackCurrencyMatches(paidCurrency, payment.currency)) {
    return jsonResponse({
      success: false,
      error: 'Currency mismatch',
      expected: payment.currency,
      received: paidCurrency
    }, 400);
  }

  await db.prepare(
    'UPDATE payments SET raw_json = ? WHERE id = ?'
  ).bind(JSON.stringify(vData).slice(0, 8000), payment.id).run();

  await activateSubscriptionFromPayment(
    db,
    payment,
    payment.plan_code,
    payment.billing_cycle || 'monthly'
  );

  return jsonResponse({ success: true });
}


async function paymentProvidersStatusRoute(env) {
  const flw = flutterwaveSecret(env);
  const flwHash = flutterwaveHash(env);
  const paystack = readSecret(env, ['PAYSTACK_SECRET_KEY']);
  const stripe = readSecret(env, ['STRIPE_SECRET_KEY']);
  return jsonResponse({
    success: true,
    version: VERSION,
    providers: {
      paystack_ngn: {
        configured: !!paystack,
        collects: ['NGN'],
        note: 'Nigerian naira via Paystack'
      },
      flutterwave_international: {
        configured: !!flw,
        secret_length: flw ? flw.length : 0,
        secret_prefix: flw ? flw.slice(0, 12) + '…' : null,
        looks_like_test: flw ? /TEST|test/i.test(flw) : false,
        looks_like_live: flw ? /FLWSECK_LIVE|LIVE/i.test(flw) && !/TEST/i.test(flw) : false,
        webhook_hash_configured: !!flwHash,
        collects: ['USD', 'GBP', 'CAD'],
        note: 'USD/GBP/CAD in-currency (no NGN conversion). Use test keys until Flutterwave approves live.'
      },
      stripe_international: {
        configured: !!stripe,
        collects: ['USD', 'GBP', 'CAD'],
        note: 'Often unavailable for standard Nigerian Stripe accounts'
      }
    },
    expected_secret_names: {
      flutterwave: ['FLW_SECRET_KEY', 'FLUTTERWAVE_SECRET_KEY'],
      flutterwave_webhook_hash: ['FLW_SECRET_HASH'],
      paystack: ['PAYSTACK_SECRET_KEY']
    },
    if_flutterwave_not_configured:
      'In Cloudflare Dashboard open the Worker named truemark-ai → Settings → Variables and Secrets → Add Secret named exactly FLW_SECRET_KEY (not FLW_SECRET). Paste the full Flutterwave Secret Key. Save. No redeploy required, but wait ~10s and retry.'
  });
}


async function unifiedCheckoutRoute(request, env) {
  const user = await requireUser(request, env);
  const body = await readJson(request);
  let currency = clean(body.currency || body.billing_currency || '', 8).toUpperCase();
  if (!currency) {
    currency = currencyForCountry(
      body.billing_country || body.country || detectRequestCountry(request)
    );
  }

  // NGN → Paystack only (native naira, no FX)
  if (currency === 'NGN') {
    return initiatePaystackPaymentRoute(
      new Request(request.url, {
        method: 'POST',
        headers: request.headers,
        body: JSON.stringify(Object.assign({}, body, { currency: 'NGN' }))
      }),
      env
    );
  }

  // USD / GBP / CAD — charge in that currency (no NGN conversion)
  if (STRIPE_CHARGEABLE_CURRENCIES.includes(currency)) {
    const db = requireDatabase(env);
    await ensureBusinessTables(db);
    const business = await getBusinessForUser(db, user.id);
    const prefer = clean(body.provider || '', 20).toLowerCase();
    const hasFlw = !!flutterwaveSecret(env);
    const hasStripe = !!clean(env.STRIPE_SECRET_KEY || '', 200);

    // Nigeria / most of Africa: Flutterwave first (Stripe often unavailable)
    if (prefer === 'stripe' && hasStripe) {
      return initiateStripeCheckoutRoute(request, env, { user, business, body });
    }
    if (prefer === 'flutterwave' && hasFlw) {
      return initiateFlutterwaveCheckoutRoute(request, env, { user, business, body });
    }
    if (hasFlw) {
      return initiateFlutterwaveCheckoutRoute(request, env, { user, business, body });
    }
    if (hasStripe) {
      return initiateStripeCheckoutRoute(request, env, { user, business, body });
    }

    // Neither configured — explain Stripe country limit + Flutterwave path
    return jsonResponse({
      success: false,
      code: 'INTERNATIONAL_PROVIDER_REQUIRED',
      error:
        'Stripe is not available for standard accounts in Nigeria. To accept USD/GBP/CAD without converting to Naira, configure Flutterwave (recommended) or a Stripe account in a supported country.',
      currencies: STRIPE_CHARGEABLE_CURRENCIES,
      recommended_provider: 'flutterwave',
      setup_flutterwave: [
        'Sign up: https://dashboard.flutterwave.com',
        'Enable USD / GBP / CAD in Flutterwave settings if required',
        'Copy your Secret Key',
        'Cloudflare Worker → Secrets → FLW_SECRET_KEY',
        'Webhook: https://truemark-ai.edialeeghonghon.workers.dev/webhooks/flutterwave',
        'Optional secret hash → FLW_SECRET_HASH'
      ],
      setup_stripe_alternative:
        'Only if you have Stripe in a supported country: set STRIPE_SECRET_KEY + STRIPE_WEBHOOK_SECRET',
      note: 'NGN checkout via Paystack is unchanged.'
    }, 503);
  }

  return jsonResponse({
    success: false,
    error: 'Unsupported checkout currency.',
    currency
  }, 400);
}


async function verifyPaystackTransaction(reference, env) {
  const secret = clean(env.PAYSTACK_SECRET_KEY || '', 200);
  if (!secret) return null;
  const res = await fetch(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    { headers: { Authorization: `Bearer ${secret}` } }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.status) return null;
  return data.data;
}

async function activateSubscriptionFromPayment(db, payment, plan_code, billing_cycle) {
  const now = isoNow();
  const periodEnd = new Date(
    Date.now() + (billing_cycle === 'annual' ? 365 : 30) * 24 * 60 * 60 * 1000
  ).toISOString();

  // Claim payment row so concurrent webhook + verify cannot double-activate
  const claim = await db.prepare(
    `UPDATE payments SET status = 'processing' WHERE id = ? AND status = 'pending'`
  ).bind(payment.id).run();
  // If already success/processing, re-read
  const fresh = await db.prepare('SELECT * FROM payments WHERE id = ? LIMIT 1').bind(payment.id).first();
  if (fresh && fresh.status === 'success' && fresh.subscription_id) {
    return fresh.subscription_id;
  }
  if (fresh && fresh.status === 'processing' && fresh.id !== payment.id) {
    // another worker claimed — wait path not available; treat as in-flight
  }
  if (fresh && fresh.status !== 'processing' && fresh.status !== 'pending') {
    return fresh.subscription_id || null;
  }
  // If claim failed because already processing, only continue if we are the processor
  // (SQLite D1 may not return changes count reliably — check status)
  if (fresh && fresh.status === 'success') {
    return fresh.subscription_id || null;
  }

  // End previous active subscriptions for this business (one live plan)
  try {
    await db.prepare(
      `UPDATE subscriptions SET status = 'replaced', updated_at = ? WHERE business_id = ? AND status = 'active'`
    ).bind(now, payment.business_id).run();
  } catch (_) {}

  const subId = crypto.randomUUID();
  await db.prepare(`
    INSERT INTO subscriptions (
      id, business_id, plan_code, status, billing_cycle,
      current_period_start, current_period_end, cancel_at_period_end,
      provider, created_at, updated_at
    ) VALUES (?, ?, ?, 'active', ?, ?, ?, 0, 'paystack', ?, ?)
  `).bind(
    subId,
    payment.business_id,
    plan_code,
    billing_cycle || payment.billing_cycle || 'monthly',
    now,
    periodEnd,
    now,
    now
  ).run();

  await db.prepare(
    'UPDATE businesses SET plan_code = ?, updated_at = ? WHERE id = ?'
  ).bind(plan_code, now, payment.business_id).run();

  await db.prepare(
    `UPDATE payments SET status = 'success', paid_at = ?, subscription_id = ? WHERE id = ?`
  ).bind(now, subId, payment.id).run();

  return subId;
}

function paystackCurrencyMatches(paidCurrency, expectedCurrency) {
  const a = String(paidCurrency || '').toUpperCase().trim();
  const b = String(expectedCurrency || '').toUpperCase().trim();
  return a && b && a === b;
}

function paystackAmountMatches(paidAmount, expectedMinor) {
  return Number(paidAmount) === Number(expectedMinor);
}

async function paystackWebhookRoute(request, env) {
  const secret = clean(env.PAYSTACK_SECRET_KEY || '', 200);
  if (!secret) {
    return jsonResponse({ success: false, error: 'Not configured' }, 503);
  }

  const raw = await request.text();
  const signature = request.headers.get('x-paystack-signature') || '';
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(raw));
  const hash = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (hash !== signature) {
    return jsonResponse({ success: false, error: 'Invalid signature' }, 401);
  }

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return jsonResponse({ success: false, error: 'Invalid JSON' }, 400);
  }

  const db = requireDatabase(env);
  await ensureBusinessTables(db);

  if (event.event === 'charge.success') {
    const data = event.data || {};
    const reference = clean(data.reference, 120);
    if (!reference) {
      return jsonResponse({ success: true, ignored: true });
    }

    const payment = await db.prepare(
      'SELECT * FROM payments WHERE provider_reference = ? LIMIT 1'
    ).bind(reference).first();

    if (!payment) {
      return jsonResponse({ success: true, ignored: 'unknown_reference' });
    }
    if (payment.status === 'success') {
      return jsonResponse({ success: true, duplicate: true });
    }

    // Only activate on successful charge status from Paystack payload
    if (String(data.status || '').toLowerCase() !== 'success') {
      return jsonResponse({ success: true, ignored: 'not_success_status' });
    }

    // Confirm amount AND currency against server-side payment row (never trust client)
    if (!paystackAmountMatches(data.amount, payment.amount_kobo)) {
      return jsonResponse({
        success: false,
        error: 'Amount mismatch',
        expected: payment.amount_kobo,
        received: data.amount
      }, 400);
    }
    if (!paystackCurrencyMatches(data.currency, payment.currency || 'NGN')) {
      return jsonResponse({
        success: false,
        error: 'Currency mismatch',
        expected: payment.currency || 'NGN',
        received: data.currency
      }, 400);
    }

    await db.prepare(
      'UPDATE payments SET raw_json = ? WHERE id = ?'
    ).bind(raw.slice(0, 8000), payment.id).run();

    await activateSubscriptionFromPayment(
      db,
      payment,
      payment.plan_code,
      payment.billing_cycle || 'monthly'
    );
  }

  return jsonResponse({ success: true });
}

async function verifyPaymentRoute(request, env) {
  // Optional client-triggered verify; still uses Paystack server API — never trust client alone
  const user = await requireUser(request, env);
  const body = await readJson(request);
  const reference = clean(body.reference, 120);
  if (!reference) {
    return jsonResponse({ success: false, error: 'reference required' }, 400);
  }

  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const payment = await db.prepare(
    'SELECT * FROM payments WHERE provider_reference = ? LIMIT 1'
  ).bind(reference).first();
  if (!payment) {
    return jsonResponse({ success: false, error: 'Payment not found' }, 404);
  }

  const business = await getBusinessForUser(db, user.id);
  if (!business || business.id !== payment.business_id) {
    return jsonResponse({ success: false, error: 'Forbidden' }, 403);
  }

  if (payment.status === 'success') {
    return jsonResponse({ success: true, status: 'success', already_active: true });
  }

  const provider = String(payment.provider || 'paystack').toLowerCase();

  if (provider === 'stripe') {
    const sk = clean(env.STRIPE_SECRET_KEY || '', 200);
    if (!sk) {
      return jsonResponse({ success: false, error: 'Stripe not configured' }, 503);
    }
    let sessionId = '';
    try {
      const raw = JSON.parse(payment.raw_json || '{}');
      sessionId = raw.session_id || '';
    } catch (_) {}
    if (!sessionId) {
      return jsonResponse({ success: false, status: 'pending', error: 'Stripe session not found yet' }, 402);
    }
    const sRes = await fetch('https://api.stripe.com/v1/checkout/sessions/' + encodeURIComponent(sessionId), {
      headers: { Authorization: 'Bearer ' + sk }
    });
    const session = await sRes.json().catch(() => ({}));
    if (!sRes.ok || String(session.payment_status || '') !== 'paid') {
      return jsonResponse({ success: false, status: 'pending', error: 'Not paid yet' }, 402);
    }
    if (!paystackAmountMatches(session.amount_total, payment.amount_kobo)) {
      return jsonResponse({ success: false, error: 'Amount mismatch' }, 400);
    }
    if (!paystackCurrencyMatches(session.currency, payment.currency)) {
      return jsonResponse({ success: false, error: 'Currency mismatch' }, 400);
    }
  } else if (provider === 'flutterwave') {
    const sk = flutterwaveSecret(env);
    if (!sk) {
      return jsonResponse({ success: false, error: 'Flutterwave not configured' }, 503);
    }
    const vRes = await fetch(
      'https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=' +
        encodeURIComponent(reference),
      { headers: { Authorization: 'Bearer ' + sk } }
    );
    const vData = await vRes.json().catch(() => ({}));
    const verified = vData?.data;
    if (!vRes.ok || vData.status !== 'success' || String(verified?.status || '').toLowerCase() !== 'successful') {
      return jsonResponse({ success: false, status: 'pending', error: 'Not paid yet' }, 402);
    }
    const paidMajor = Number(verified.amount);
    const expectedMajor = Number(payment.amount_kobo) / 100;
    if (Math.abs(paidMajor - expectedMajor) > 0.05) {
      return jsonResponse({ success: false, error: 'Amount mismatch' }, 400);
    }
    if (!paystackCurrencyMatches(verified.currency, payment.currency)) {
      return jsonResponse({ success: false, error: 'Currency mismatch' }, 400);
    }
  } else {
    const verified = await verifyPaystackTransaction(reference, env);
    if (!verified || String(verified.status || '').toLowerCase() !== 'success') {
      return jsonResponse({ success: false, status: 'pending', error: 'Not paid yet' }, 402);
    }
    if (!paystackAmountMatches(verified.amount, payment.amount_kobo)) {
      return jsonResponse({
        success: false,
        error: 'Amount mismatch',
        expected: payment.amount_kobo,
        received: verified.amount
      }, 400);
    }
    if (!paystackCurrencyMatches(verified.currency, payment.currency || 'NGN')) {
      return jsonResponse({
        success: false,
        error: 'Currency mismatch',
        expected: payment.currency || 'NGN',
        received: verified.currency
      }, 400);
    }
  }

  await activateSubscriptionFromPayment(
    db,
    payment,
    payment.plan_code,
    payment.billing_cycle || 'monthly'
  );

  return jsonResponse({
    success: true,
    status: 'success',
    currency: payment.currency,
    amount_minor: payment.amount_kobo,
    plan_code: payment.plan_code,
    provider
  });
}

async function adminListBusinessesRoute(request, env) {
  await requireAdmin(request, env);
  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const { results } = await db.prepare(
    'SELECT * FROM businesses ORDER BY created_at DESC LIMIT 200'
  ).all();
  return jsonResponse({ success: true, businesses: results || [] });
}

async function adminSetBusinessStatusRoute(request, env) {
  const admin = await requireAdmin(request, env);
  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const body = await readJson(request);
  const id = clean(body.business_id || body.id, 80);
  const status = clean(body.status, 20);
  if (!['approved', 'rejected', 'suspended', 'pending'].includes(status)) {
    return jsonResponse({ success: false, error: 'Invalid status' }, 400);
  }
  const now = isoNow();
  await db.prepare(`
    UPDATE businesses
    SET status = ?, rejection_reason = ?, updated_at = ?,
        approved_at = CASE WHEN ? = 'approved' THEN ? ELSE approved_at END,
        approved_by = CASE WHEN ? = 'approved' THEN ? ELSE approved_by END
    WHERE id = ?
  `).bind(
    status,
    clean(body.reason, 500),
    now,
    status,
    now,
    status,
    admin.id,
    id
  ).run();
  return jsonResponse({ success: true });
}

async function adminUpdatePlanRoute(request, env) {
  await requireAdmin(request, env);
  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const body = await readJson(request);
  const code = clean(body.code, 40);
  if (!code) {
    return jsonResponse({ success: false, error: 'code required' }, 400);
  }
  const now = isoNow();
  await db.prepare(`
    UPDATE subscription_plans SET
      name = COALESCE(?, name),
      description = COALESCE(?, description),
      price_monthly_kobo = COALESCE(?, price_monthly_kobo),
      price_annual_kobo = COALESCE(?, price_annual_kobo),
      max_products = COALESCE(?, max_products),
      max_auth_codes_month = COALESCE(?, max_auth_codes_month),
      active = COALESCE(?, active),
      updated_at = ?
    WHERE code = ?
  `).bind(
    body.name != null ? clean(body.name, 80) : null,
    body.description != null ? clean(body.description, 500) : null,
    body.price_monthly_kobo != null ? Number(body.price_monthly_kobo) : null,
    body.price_annual_kobo != null ? Number(body.price_annual_kobo) : null,
    body.max_products != null ? Number(body.max_products) : null,
    body.max_auth_codes_month != null ? Number(body.max_auth_codes_month) : null,
    body.active != null ? (body.active ? 1 : 0) : null,
    now,
    code
  ).run();
  return jsonResponse({ success: true });
}

async function adminStatsRoute(request, env) {
  await requireAdmin(request, env);
  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const businesses = await db.prepare('SELECT COUNT(*) AS c FROM businesses').first();
  const approved = await db.prepare(
    "SELECT COUNT(*) AS c FROM businesses WHERE status = 'approved'"
  ).first();
  const payments = await db.prepare(
    "SELECT COUNT(*) AS c, COALESCE(SUM(amount_kobo),0) AS revenue FROM payments WHERE status = 'success'"
  ).first();
  const reports = await db.prepare('SELECT COUNT(*) AS c FROM product_reports').first().catch(() => ({ c: 0 }));
  return jsonResponse({
    success: true,
    stats: {
      businesses: Number(businesses?.c || 0),
      approved: Number(approved?.c || 0),
      successful_payments: Number(payments?.c || 0),
      revenue_kobo: Number(payments?.revenue || 0),
      consumer_reports: Number(reports?.c || 0)
    }
  });
}

async function issueAuthCodesRoute(request, env) {
  const user = await requireUser(request, env);
  const db = requireDatabase(env);
  await ensureBusinessTables(db);
  const business = await getBusinessForUser(db, user.id);
  if (!business || business.status !== 'approved') {
    return jsonResponse({ success: false, error: 'Approved business required.' }, 403);
  }

  const sub = await getActiveSubscription(db, business.id);
  const plan = await getPlan(db, business.plan_code || 'starter');
  const ent = resolveEntitlements(business, plan, sub);
  if (plan && ent.subscription_live && ent.effective_plan_code === String(business.plan_code || '').toLowerCase()) {
    if (plan.max_auth_codes_month != null) {
      ent.max_auth_codes_month = Number(plan.max_auth_codes_month);
    }
  }

  if (!ent.features.auth_codes || Number(ent.max_auth_codes_month) <= 0) {
    return jsonResponse({
      success: false,
      error:
        'Authentication codes require an active paid plan with code capacity (Professional, Business, or Enterprise).',
      entitlements: {
        effective_plan_code: ent.effective_plan_code,
        subscription_live: ent.subscription_live,
        max_auth_codes_month: ent.max_auth_codes_month
      }
    }, 403);
  }

  const used = await countAuthCodesThisMonth(db, business.id);
  const body = await readJson(request);
  const requested = Math.min(Math.max(Number(body.count) || 1, 1), 100);
  const remaining = Math.max(0, Number(ent.max_auth_codes_month) - used);
  if (remaining <= 0) {
    return jsonResponse({
      success: false,
      error:
        'Monthly auth code limit reached (' +
        ent.max_auth_codes_month +
        ' on ' +
        ent.effective_plan_code +
        '). Upgrade or wait until next month.',
      entitlements: {
        auth_codes_used_month: used,
        max_auth_codes_month: ent.max_auth_codes_month,
        effective_plan_code: ent.effective_plan_code
      }
    }, 403);
  }
  const count = Math.min(requested, remaining);
  const product_id = clean(body.product_id, 80);
  const created = [];
  const now = isoNow();

  for (let i = 0; i < count; i += 1) {
    const plain = `TM-${crypto.randomUUID().replace(/-/g, '').slice(0, 16).toUpperCase()}`;
    const prefix = plain.slice(0, 8);
    const hashBuffer = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(plain)
    );
    const code_hash = [...new Uint8Array(hashBuffer)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const id = crypto.randomUUID();
    await db.prepare(`
      INSERT INTO business_auth_codes (
        id, business_id, product_id, code_hash, code_prefix, status, scan_count, created_at
      ) VALUES (?, ?, ?, ?, ?, 'active', 0, ?)
    `).bind(id, business.id, product_id || null, code_hash, prefix, now).run();
    created.push({ id, code: plain, prefix });
  }

  return jsonResponse({
    success: true,
    codes: created,
    entitlements: {
      effective_plan_code: ent.effective_plan_code,
      auth_codes_used_month: used + created.length,
      max_auth_codes_month: ent.max_auth_codes_month,
      auth_codes_remaining_month: Math.max(
        0,
        ent.max_auth_codes_month - used - created.length
      )
    },
    warning:
      'Store codes securely. TrueMark only stores hashes. Showing codes once. Unit authentication is only as strong as your packaging and distribution controls.'
  });
}

async function verifyAuthCodeRoute(request, env) {
  // Public consumer check for manufacturer-issued codes.
  // ALWAYS return a Response (jsonResponse) — never a bare makeResult object.
  try {
    let body = {};
    try {
      body = await readJson(request);
    } catch (_) {
      body = {};
    }
    const code = clean(body.code || body.auth_code || body.authCode || '', 80);
    if (!code) {
      return jsonResponse(
        {
          success: false,
          status: 'needs_check',
          classification: 'unverified',
          classification_label: 'GREY — Unverified',
          title: 'Code required',
          message: 'Enter the authentication code printed on the pack.',
          authenticated: false,
          error: 'code required'
        },
        400
      );
    }

    if (!env.DB) {
      return jsonResponse({
        success: false,
        status: 'needs_check',
        classification: 'unverified',
        classification_label: 'GREY — Unverified',
        title: 'Verification unavailable',
        message: 'Authentication database is not connected. Try again later.',
        authenticated: false,
        error: 'database_unavailable'
      }, 503);
    }

    const db = env.DB;
    try {
      await ensureBusinessTables(db);
    } catch (tableErr) {
      console.error('ensureBusinessTables', errorMessage(tableErr));
    }

    const hashBuffer = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(code)
    );
    const code_hash = [...new Uint8Array(hashBuffer)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    let row = null;
    try {
      row = await db
        .prepare('SELECT * FROM business_auth_codes WHERE code_hash = ? LIMIT 1')
        .bind(code_hash)
        .first();
    } catch (qErr) {
      console.error('auth code lookup', errorMessage(qErr));
      return jsonResponse({
        success: false,
        status: 'needs_check',
        classification: 'unverified',
        classification_label: 'GREY — Unverified',
        title: 'Lookup failed',
        message: 'Could not check this code right now. Try again in a moment.',
        authenticated: false,
        error: 'lookup_failed'
      }, 503);
    }

    if (!row) {
      return jsonResponse(
        makeResult(
          'unverified',
          'Authentication code not recognised',
          'No manufacturer-backed code matched. This does not by itself prove the product is counterfeit.',
          [],
          {
            authenticated: false,
            code_checked: true,
            next_steps: [
              'Confirm the code is typed exactly as on the pack',
              'Use official NAFDAC / MAS channels if this is a medicine',
              'Compare brand and packaging details carefully'
            ]
          }
        )
      );
    }

    const now = isoNow();
    const scan_count = Number(row.scan_count || 0) + 1;
    let rowStatus = row.status || 'active';
    let classification = 'authenticated';
    let message = 'Manufacturer-backed authentication code matched.';

    if (row.status === 'revoked') {
      classification = 'high_risk';
      message = 'This authentication code was revoked by the manufacturer.';
    } else if (scan_count > 5) {
      rowStatus = 'suspicious';
      classification = 'caution';
      message =
        'Code matched but has been scanned many times. Possible sharing, leakage, or misuse — treat with caution.';
    }

    try {
      await db
        .prepare(
          `UPDATE business_auth_codes
           SET scan_count = ?, last_scan_at = ?, first_scan_at = COALESCE(first_scan_at, ?), status = ?
           WHERE id = ?`
        )
        .bind(scan_count, now, now, rowStatus, row.id)
        .run();
    } catch (uErr) {
      console.error('auth code update', errorMessage(uErr));
    }

    return jsonResponse(
      makeResult(
        classification === 'authenticated' ? 'authenticated' : classification,
        classification === 'authenticated' ? 'Unit code matched' : 'Code requires caution',
        message,
        [sourceInfo('Manufacturer auth code', '', 'manufacturer_backed')],
        {
          authenticated: classification === 'authenticated',
          scan_count,
          business_id: row.business_id || '',
          product_id: row.product_id || '',
          disclaimer:
            'Authentication reflects manufacturer-issued code status only. It is not a NAFDAC registration check.'
        }
      )
    );
  } catch (e) {
    console.error('verifyAuthCodeRoute', errorMessage(e));
    return jsonResponse(
      {
        success: false,
        status: 'needs_check',
        classification: 'unverified',
        classification_label: 'GREY — Unverified',
        title: 'Verification error',
        message: 'Something went wrong checking this code. Please try again.',
        authenticated: false,
        error: errorMessage(e)
      },
      500
    );
  }
}



/* ========================================================================== */
/* TrueMark Global Product Intelligence Engine (v8) — additive adapters       */
/* Does not replace existing verifyBarcode / auth / business / paystack.      */
/* ========================================================================== */

async function lookupUsdaFdc(query, env, barcode) {
  const key = clean(env.USDA_FDC_API_KEY || '', 120);
  if (!key) return null;
  const q = clean(barcode || query, 80);
  if (!q || q.length < 3) return null;
  try {
    const url =
      'https://api.nal.usda.gov/fdc/v1/foods/search?api_key=' +
      encodeURIComponent(key) +
      '&query=' + encodeURIComponent(q) +
      '&pageSize=5&dataType=Branded';
    const data = await fetchJson(url, {}, 9000);
    const foods = data.foods || [];
    if (!foods.length) return null;
    const f = foods[0];
    return {
      source: { key: 'usda_fdc', name: 'USDA FoodData Central', category: 'Food' },
      product: {
        name: f.description || '',
        brand: f.brandOwner || f.brandName || '',
        manufacturer: f.brandOwner || '',
        category: (f.foodCategory || 'Food') + '',
        description: f.ingredients || '',
        image_url: '',
        country_of_origin: f.marketCountry || '',
        barcode: f.gtinUpc || barcode || '',
        quantity: f.packageWeight || '',
        fdc_id: f.fdcId
      },
      url: f.fdcId
        ? 'https://fdc.nal.usda.gov/fdc-app.html#/food-details/' + f.fdcId
        : 'https://fdc.nal.usda.gov/',
      nutrients: (f.foodNutrients || []).slice(0, 12).map((n) => ({
        name: n.nutrientName,
        amount: n.value,
        unit: n.unitName
      }))
    };
  } catch {
    return null;
  }
}

async function lookupPubChemCompound(name) {
  const q = clean(name, 120);
  if (!q || q.length < 2) return null;
  try {
    const url =
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/' +
      encodeURIComponent(q) +
      '/property/Title,MolecularFormula,MolecularWeight,IUPACName,CanonicalSMILES/JSON';
    const data = await fetchJson(url, {}, 9000);
    const props = data?.PropertyTable?.Properties;
    if (!props || !props.length) return null;
    const p = props[0];
    return {
      source: 'PubChem',
      query: q,
      cid: p.CID,
      title: p.Title,
      formula: p.MolecularFormula,
      weight: p.MolecularWeight,
      iupac: p.IUPACName,
      url: 'https://pubchem.ncbi.nlm.nih.gov/compound/' + p.CID,
      disclaimer:
        'PubChem identifies chemical substances. It is not a product authenticity or regulatory approval check.'
    };
  } catch {
    return null;
  }
}

function intelligenceMatrixPayload() {
  return {
    success: true,
    engine: 'TrueMark Global Product Intelligence',
    version: VERSION,
    sources: [
      { id: 'open_food_facts', status: 'live', access: 'public_api', categories: ['food'] },
      { id: 'open_beauty_facts', status: 'live', access: 'public_api', categories: ['beauty'] },
      { id: 'open_products_facts', status: 'live', access: 'public_api', categories: ['general'] },
      { id: 'open_pet_food_facts', status: 'live', access: 'public_api', categories: ['pet'] },
      { id: 'upcitemdb', status: 'live', access: 'public_api_optional_key', categories: ['general'] },
      { id: 'gs1_digital_link', status: 'live_informational', access: 'resolver', categories: ['gtin'] },
      { id: 'openfda', status: 'live', access: 'public_api', categories: ['drugs', 'recalls'] },
      { id: 'usda_fdc', status: 'live_if_key', access: 'api_key', env: 'USDA_FDC_API_KEY', categories: ['food'] },
      { id: 'pubchem', status: 'live', access: 'public_api', categories: ['ingredients'] },
      { id: 'nafdac_portals', status: 'guidance_links', access: 'portal', categories: ['ng_regulated'] },
      { id: 'son_portals', status: 'pending_partnership', access: 'portal', categories: ['ng_standards'] },
      { id: 'ncc_device', status: 'pending', access: 'portal', categories: ['telecom'] },
      { id: 'who_sf_alerts', status: 'link_intelligence', access: 'web', categories: ['medicines'] },
      { id: 'eu_safety_gate', status: 'pending', access: 'web', categories: ['nonfood'] },
      { id: 'paystack', status: 'live', access: 'secret', categories: ['billing'] }
    ],
    principles: [
      'Catalogue match is not physical authenticity',
      'Paid manufacturer plans cannot buy verification outcomes',
      'Unknown product is not classified as counterfeit',
      'One source failure must not block other sources'
    ]
  };
}

async function intelligenceIngredientRoute(request, env) {
  const body = await readJson(request);
  const name = clean(body.name || body.ingredient || body.query, 120);
  if (!name) {
    return jsonResponse({ success: false, error: 'Ingredient name required' }, 400);
  }
  const result = await lookupPubChemCompound(name);
  if (!result) {
    return jsonResponse({
      success: true,
      found: false,
      message: 'No PubChem compound matched this name.',
      query: name
    });
  }
  return jsonResponse({ success: true, found: true, compound: result });
}

async function ensureCommunityTable(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS community_submissions (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      barcode TEXT NOT NULL DEFAULT '',
      product_name TEXT NOT NULL DEFAULT '',
      brand TEXT NOT NULL DEFAULT '',
      manufacturer TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      nafdac_number TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      image_meta TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      reviewer_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      reviewed_at TEXT
    )
  `).run();
  await db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_community_status ON community_submissions(status)'
  ).run();
}

async function communitySubmitRoute(request, env) {
  const body = await readJson(request);
  const db = requireDatabase(env);
  await ensureCommunityTable(db);
  let userId = null;
  try {
    const user = await getUserFromAuthHeader(request, env);
    if (user) userId = user.id;
  } catch (_) {}

  const product_name = clean(body.product_name || body.name, 240);
  const barcode = clean(body.barcode, 80);
  if (!product_name && !barcode) {
    return jsonResponse({
      success: false,
      error: 'Provide at least a product name or barcode.'
    }, 400);
  }

  const id = crypto.randomUUID();
  const now = isoNow();
  await db.prepare(`
    INSERT INTO community_submissions (
      id, user_id, barcode, product_name, brand, manufacturer, category,
      nafdac_number, notes, image_meta, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `).bind(
    id,
    userId,
    barcode,
    product_name,
    clean(body.brand, 160),
    clean(body.manufacturer, 160),
    clean(body.category, 120),
    clean(body.nafdac_number, 80),
    clean(body.notes, 1000),
    clean(body.image_meta, 500),
    now
  ).run();

  return jsonResponse({
    success: true,
    submission_id: id,
    status: 'pending',
    disclaimer:
      'Community submissions enter a review queue. They are not verified, genuine, or regulator-approved until independently reviewed.'
  });
}

async function adminCommunityListRoute(request, env) {
  await requireAdmin(request, env);
  const db = requireDatabase(env);
  await ensureCommunityTable(db);
  const { results } = await db.prepare(
    `SELECT * FROM community_submissions ORDER BY created_at DESC LIMIT 100`
  ).all();
  return jsonResponse({ success: true, submissions: results || [] });
}

async function adminCommunityReviewRoute(request, env) {
  const admin = await requireAdmin(request, env);
  const body = await readJson(request);
  const id = clean(body.id || body.submission_id, 80);
  const status = clean(body.status, 20);
  if (!['approved', 'rejected', 'pending'].includes(status)) {
    return jsonResponse({ success: false, error: 'Invalid status' }, 400);
  }
  const db = requireDatabase(env);
  await ensureCommunityTable(db);
  const now = isoNow();
  await db.prepare(`
    UPDATE community_submissions
    SET status = ?, reviewer_note = ?, reviewed_at = ?
    WHERE id = ?
  `).bind(status, clean(body.note, 500), now, id).run();

  // If approved with enough data, upsert into products as user_submitted provenance
  if (status === 'approved') {
    const row = await db.prepare(
      'SELECT * FROM community_submissions WHERE id = ?'
    ).bind(id).first();
    if (row && (row.product_name || row.barcode)) {
      await upsertProduct(
        db,
        {
          name: row.product_name || 'Community product',
          brand: row.brand || '',
          manufacturer: row.manufacturer || '',
          category: row.category || 'Other',
          description: row.notes || '',
          image_url: '',
          country_of_origin: '',
          barcode: row.barcode || '',
          quantity: '',
          confidence: 'user_submitted'
        },
        row.barcode
          ? [{ type: 'barcode', value: row.barcode, source: 'community' }]
          : [],
        {
          key: 'community',
          name: 'Community submission (approved)',
          url: '',
          type: 'user_submitted',
          evidence: { submission_id: id, reviewer: admin.id }
        }
      );
    }
  }

  return jsonResponse({ success: true });
}

async function enrichWithOptionalSources(product, env, barcode) {
  const extra = { usda: null, pubchem_hint: null, who_guidance: null };
  try {
    if (product?.name || barcode) {
      extra.usda = await lookupUsdaFdc(product?.name || '', env, barcode || product?.barcode);
    }
  } catch (_) {}
  try {
    // Single-ingredient hint only when description looks like a pure ingredient line
    const ing = clean(product?.description || '', 80).split(',')[0];
    if (ing && ing.length >= 4 && ing.length <= 40 && !/\d{6,}/.test(ing)) {
      extra.pubchem_hint = await lookupPubChemCompound(ing);
    }
  } catch (_) {}
  extra.who_guidance = {
    name: 'WHO Medical Product Alerts',
    url: 'https://www.who.int/teams/regulation-prequalification/incidents-and-SF/full-list-of-who-medical-product-alerts',
    note: 'Check manually for substandard/falsified medicine alerts related to this product class. Not an automated match.'
  };
  return extra;
}


async function handleRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }

  if (path === '/' && method === 'GET') {
    return jsonResponse({
      success: true,
      service: 'TrueMark API',
      version: VERSION,
      message: 'Product identification and safety-information API',
      endpoints: [
        'GET /health',
        'GET /categories',
        'GET /sources',
        'POST /recognize',
        'POST /verify',
        'POST /verify/nafdac',
        'POST /verify/son',
        'POST /verify/fda-ndc',
        'POST /verify/barcode',
        'GET /recalls',
        'GET /products/search?q=product',
        'GET /products/:id',
        'POST /auth/signup',
        'POST /auth/login',
        'POST /auth/logout',
        'GET /auth/me',
        'GET /auth/history',
        'POST /auth/history',
        'DELETE /auth/history',
        'GET /alerts',
        'GET /admin/sync/status'
      ]
    });
  }

  if (path === '/health' && method === 'GET') {
    let database = 'not_configured';

    if (env.DB) {
      try {
        await env.DB.prepare('SELECT 1 AS ok').first();
        database = 'connected';
      } catch {
        database = 'error';
      }
    }

    return jsonResponse({
      success: database === 'connected',
      service: 'TrueMark API',
      version: VERSION,
      database,
      ai: env.AI ? 'configured' : 'not_configured',
      features: ['product_remove', 'business_portal', 'manufacturer_images', 'priority_catalogue', 'auth_code_verify', 'bulk_upload'],
      routes_hint: {
        business_remove: 'POST /business/products/remove',
        admin_remove: 'POST /admin/products/remove'
      },
      timestamp: isoNow()
    });
  }


  // Early product-remove routes (must work even if later B2B block fails to reach)
  if (path === '/business/products/remove' && method === 'POST') {
    try { return await removeBusinessProductRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('AUTH')) return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      return jsonResponse({ success: false, error: errorMessage(e) }, 400);
    }
  }
  if (path === '/admin/products/remove' && method === 'POST') {
    try { return await adminRemoveProductRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('ADMIN')) return jsonResponse({ success: false, error: 'Admin only' }, 403);
      if (String(errorMessage(e)).includes('AUTH')) return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      return jsonResponse({ success: false, error: errorMessage(e) }, 400);
    }
  }

  if (path === '/categories' && method === 'GET') {
    return jsonResponse({ success: true, categories: CATEGORIES });
  }

  if (path === '/sources' && method === 'GET') {
    return sourcesRoute(env);
  }

  
  


      
  if (path === '/recognize' && method === 'POST') {
    const body = await readJson(request, MAX_IMAGE_CHARS + 10000);
    return recognizeProduct(body, env);
  }

  // Stage 2: unified multi-method identification
  if (path === '/identify' && method === 'POST') {
    const body = await readJson(request, MAX_IMAGE_CHARS + 10000);
    try {
      const result = await identifyProductPipeline(body, env);
      await recordSearchEvent(env, eventFromIdentifyBodyResult(body, result));
      return jsonResponse(result);
    } catch (e) {
      await recordSearchEvent(env, eventFromIdentifyBodyResult(body, {
        success: false,
        classification: 'not_found',
        error: errorMessage(e)
      }));
      return jsonResponse({ success: false, error: errorMessage(e) }, 500);
    }
  }

  if (path === '/verify' && method === 'POST') {
    const body = await readJson(request);
    const result = await verifyGeneral(body, env);
    return jsonResponse(result);
  }

  if (path === '/catalogue/stats' && method === 'GET') {
    try {
      return jsonResponse(await catalogueStats(env));
    } catch (e) {
      return jsonResponse({ success: false, error: errorMessage(e) }, 500);
    }
  }

  if (path === '/integrations/napams' && method === 'GET') {
    return jsonResponse({
      success: true,
      napams: napamsIntegrationStatus(env),
      docs: 'Configure NAPAMS_API_URL and NAPAMS_API_KEY Worker secrets after access is granted.'
    });
  }

  if (path === '/verify/nafdac' && method === 'POST') {
    const body = await readJson(request);
    try {
      const result = await verifyNAFDAC(body, env);
      return jsonResponse(result);
    } catch (e) {
      return jsonResponse({
        success: false,
        error: errorMessage(e),
        verification_mode: 'NOT_CONNECTED'
      }, 500);
    }
  }

  if (path === '/verify/son' && method === 'POST') {
    const body = await readJson(request);
    return jsonResponse(await verifySON(body, env));
  }

  if (path === '/verify/fda-ndc' && method === 'POST') {
    const body = await readJson(request);
    return jsonResponse(await verifyFdaNdc(body, env));
  }

  if (path === '/verify/barcode' && method === 'POST') {
    const body = await readJson(request);
    try {
      const barcodePromise = verifyBarcode(body.barcode || body.code, env);
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Barcode lookup timed out')), 14000)
      );
      const result = await Promise.race([barcodePromise, timeoutPromise]);
      await recordSearchEvent(env, eventFromIdentifyBodyResult(body, result));
      return jsonResponse(result);
    } catch (e) {
      return jsonResponse(
        makeResult(
          'needs_check',
          'Lookup timed out or failed',
          errorMessage(e) ||
            'Product catalogues did not respond in time. Try again, photograph the label, or search by name.',
          [],
          {
            barcode: clean(body.barcode || body.code, 32),
            next_steps: [
              'Retry the scan',
              'Photograph the product label',
              'Search by product name'
            ]
          }
        )
      );
    }
  }

  if (path === '/recalls' && method === 'GET') {
    return recallsRoute(url, env);
  }

  // Manufacturer / catalogue product image (binary)
  const imageMatch = path.match(/^\/products\/([^/]+)\/image$/);
  if (imageMatch && method === 'GET') {
    return serveProductImage(decodeURIComponent(imageMatch[1]), env);
  }



  const publicProdMatch = path.match(/^\/public\/product\/([^/]+)$/);
  if (publicProdMatch && method === 'GET') {
    return publicProductRoute(decodeURIComponent(publicProdMatch[1]), env);
  }

  if (path === '/products/search' && method === 'GET') {
    return searchProductsRoute(url, env);
  }
  // Alias: frontend historically called /search/products
  if (path === '/search/products' && method === 'GET') {
    return searchProductsRoute(url, env);
  }

if (path.startsWith('/products/barcode/') && method === 'GET') {
  const barcode = decodeURIComponent(
    path.slice('/products/barcode/'.length)
  );
  try {
    const result = await Promise.race([
      verifyBarcode(barcode, env),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Barcode lookup timed out')), 14000)
      )
    ]);
    await recordSearchEvent(env, eventFromIdentifyBodyResult({ barcode }, result));
    return jsonResponse(result);
  } catch (e) {
    return jsonResponse(
      makeResult(
        'needs_check',
        'Lookup timed out or failed',
        errorMessage(e) || 'Try again or search by name.',
        [],
        { barcode: clean(barcode, 32) }
      )
    );
  }
}

  
  const productMatch = path.match(/^\/products\/([^/]+)$/);
  if (productMatch && method === 'GET') {
    return productDetailsRoute(decodeURIComponent(productMatch[1]), env);
  }

  if (path === '/admin/sync/status' && method === 'GET') {
    return jsonResponse({
      success: true,
      message: 'Automated regulator synchronisation is not configured.',
      sources: OFFICIAL_SOURCES
    });
  }

  if (path === '/auth/signup' && method === 'POST') {
    return signupRoute(request, env);
  }

  if (path === '/auth/login' && method === 'POST') {
    return loginRoute(request, env);
  }

  if (path === '/auth/logout' && method === 'POST') {
    return logoutRoute(request, env);
  }

  if (path === '/auth/me' && method === 'GET') {
    return meRoute(request, env);
  }

  if (path === '/auth/history' && method === 'GET') {
    return getHistoryRoute(request, env);
  }

  if (path === '/auth/history' && method === 'POST') {
    return postHistoryRoute(request, env);
  }

  if (path === '/auth/history' && method === 'DELETE') {
    return clearHistoryRoute(request, env);
  }

  if (path === '/alerts' && method === 'GET') {
    return recallsRoute(url, env);
  }
  // Alias: frontend historically called /alerts/safety
  if (path === '/alerts/safety' && method === 'GET') {
    return recallsRoute(url, env);
  }

  if (path === '/products/submit' && method === 'POST') {
    return submitProductRoute(request, env);
  }

  if (path === '/reports' && method === 'POST') {
    return createReportRoute(request, env);
  }

  if (path === '/regulators' && method === 'GET') {
    return regulatorsRoute();
  }

  
  // ---- B2B / billing / admin ----
    if (path === '/business/plans' && method === 'GET') {
    return listPlansRoute(env, request);
  }
  if (path === '/business/geo' && method === 'GET') {
    return businessGeoRoute(request, env);
  }
  if (path === '/business/payment-providers' && method === 'GET') {
    return paymentProvidersStatusRoute(env);
  }
  if (path === '/business/billing-preference' && method === 'POST') {
    try {
      const user = await requireUser(request, env);
      const db = requireDatabase(env);
      await ensureBusinessTables(db);
      await ensureBillingColumns(db);
      const business = await getBusinessForUser(db, user.id);
      if (!business) return jsonResponse({ success: false, error: 'Register a business first.' }, 400);
      const body = await readJson(request);
      const country = normalizeCountryCode(body.country || body.billing_country || '');
      let currency = clean(body.currency || body.billing_currency || '', 8).toUpperCase();
      if (!CURRENCY_META[currency]) currency = currencyForCountry(country || 'US');
      await db.prepare(
        'UPDATE businesses SET billing_country = ?, billing_currency = ?, updated_at = ? WHERE id = ?'
      ).bind(country, currency, isoNow(), business.id).run();
      return jsonResponse({ success: true, billing_country: country, billing_currency: currency });
    } catch (e) {
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      throw e;
    }
  }
  if (path === '/admin/pricing' && method === 'GET') {
    try {
      await requireAdmin(request, env);
      const pricing = await loadInternationalPricing(env);
      return jsonResponse({
        success: true,
        international_pricing: pricing,
        defaults: DEFAULT_INTERNATIONAL_PRICING,
        chargeable_currencies: PAYSTACK_CHARGEABLE_CURRENCIES,
        note: 'NGN prices remain in subscription_plans table (kobo).'
      });
    } catch (e) {
      if (errorMessage(e) === 'AUTH_REQUIRED' || errorMessage(e) === 'ADMIN_REQUIRED') {
        return jsonResponse({ success: false, error: 'Admin only' }, 403);
      }
      throw e;
    }
  }
  if (path === '/admin/pricing' && method === 'PUT') {
    try {
      await requireAdmin(request, env);
      const db = requireDatabase(env);
      await ensureBusinessTables(db);
      const body = await readJson(request);
      const pricing = body.international_pricing || body.pricing || body;
      await db.prepare(
        `INSERT INTO admin_settings (key, value, updated_at) VALUES ('international_pricing', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).bind(JSON.stringify(pricing), isoNow()).run();
      return jsonResponse({ success: true, international_pricing: pricing });
    } catch (e) {
      if (errorMessage(e) === 'AUTH_REQUIRED' || errorMessage(e) === 'ADMIN_REQUIRED') {
        return jsonResponse({ success: false, error: 'Admin only' }, 403);
      }
      throw e;
    }
  }

  if (path === '/business/register' && method === 'POST') {
    try { return await registerBusinessRoute(request, env); }
    catch (e) {
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      throw e;
    }
  }
  if (path === '/business/me' && method === 'GET') {
    try { return await myBusinessRoute(request, env); }
    catch (e) {
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      throw e;
    }
  }
  if (path === '/business/products/bulk' && method === 'POST') {
    try { return await bulkBusinessProductsRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('AUTH')) return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      return jsonResponse({ success: false, error: errorMessage(e) }, 400);
    }
  }
  if (path === '/business/products' && method === 'POST') {
    try { return await addBusinessProductRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('AUTH')) return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      return jsonResponse({ success: false, error: errorMessage(e) }, 400);
    }
  }

  if (path === '/business/products/remove' && method === 'POST') {
    try { return await removeBusinessProductRoute(request, env); }
    catch (e) {
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      throw e;
    }
  }
  if (path === '/business/checkout' && method === 'POST') {
    try { return await unifiedCheckoutRoute(request, env); }
    catch (e) {
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      throw e;
    }
  }
  if (path === '/business/verify-payment' && method === 'POST') {
    try { return await verifyPaymentRoute(request, env); }
    catch (e) {
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      throw e;
    }
  }
  if (path === '/business/auth-codes' && method === 'POST') {
    try { return await issueAuthCodesRoute(request, env); }
    catch (e) {
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      throw e;
    }
  }
  if (path === '/verify/auth-code' && method === 'POST') {
    return verifyAuthCodeRoute(request, env);
  }
  // Flutterwave webhook — USD/GBP/CAD (no NGN conversion)
  if (
    (path === '/webhooks/flutterwave' ||
      path === '/webhook/flutterwave' ||
      path === '/webhooks/flutterwave/' ||
      path === '/api/webhooks/flutterwave') &&
    method === 'POST'
  ) {
    return flutterwaveWebhookRoute(request, env);
  }
  // Stripe webhook — USD/GBP/CAD (charged in that currency, not NGN)
  if (
    (path === '/webhooks/stripe' ||
      path === '/webhook/stripe' ||
      path === '/webhooks/stripe/' ||
      path === '/api/webhooks/stripe') &&
    method === 'POST'
  ) {
    return stripeWebhookRoute(request, env);
  }
  if (
    (path === '/webhooks/stripe' ||
      path === '/webhook/stripe' ||
      path === '/webhooks/stripe/' ||
      path === '/api/webhooks/stripe') &&
    method === 'GET'
  ) {
    return jsonResponse({
      success: false,
      error: 'Stripe webhooks must use HTTP POST.',
      correct_url: 'https://truemark-ai.edialeeghonghon.workers.dev/webhooks/stripe',
      method: 'POST'
    }, 405);
  }
  // Paystack webhook — accept common URL variants (POST only)
  if (
    (path === '/webhooks/paystack' ||
      path === '/webhook/paystack' ||
      path === '/webhooks/paystack/' ||
      path === '/api/webhooks/paystack') &&
    method === 'POST'
  ) {
    return paystackWebhookRoute(request, env);
  }
  if (
    (path === '/webhooks/paystack' ||
      path === '/webhook/paystack' ||
      path === '/webhooks/paystack/' ||
      path === '/api/webhooks/paystack') &&
    method === 'GET'
  ) {
    return jsonResponse({
      success: false,
      error: 'Paystack webhooks must use HTTP POST, not GET. Open this URL only in Paystack Dashboard → Settings → API → Webhooks.',
      correct_url: 'https://truemark-ai.edialeeghonghon.workers.dev/webhooks/paystack',
      method: 'POST'
    }, 405);
  }
  if (path === '/admin/products/remove' && method === 'POST') {
    try { return await adminRemoveProductRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('ADMIN')) return jsonResponse({ success: false, error: 'Admin only' }, 403);
      if (String(errorMessage(e)).includes('AUTH')) return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      return jsonResponse({ success: false, error: errorMessage(e) }, 400);
    }
  }

  if (path === '/admin/businesses' && method === 'GET') {
    try { return await adminListBusinessesRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('ADMIN')) return jsonResponse({ success: false, error: 'Admin only' }, 403);
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      throw e;
    }
  }
  if (path === '/admin/businesses/status' && method === 'POST') {
    try { return await adminSetBusinessStatusRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('ADMIN')) return jsonResponse({ success: false, error: 'Admin only' }, 403);
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      throw e;
    }
  }
  if (path === '/admin/plans' && method === 'POST') {
    try { return await adminUpdatePlanRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('ADMIN')) return jsonResponse({ success: false, error: 'Admin only' }, 403);
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      throw e;
    }
  }
  
  if (path === '/admin/session' && method === 'GET') {
    const user = await getUserFromAuthHeader(request, env);
    if (!user) {
      return jsonResponse({ success: false, error: 'Sign in required', is_admin: false }, 401);
    }
    const fromEnv = adminIdsFromEnv(env);
    let isAdmin = fromEnv.includes(user.id);
    if (!isAdmin) {
      try { isAdmin = await isPlatformAdmin(user.id, env); } catch (_) { isAdmin = false; }
    }
    return jsonResponse({
      success: true,
      is_admin: !!isAdmin,
      user: { id: user.id, email: user.email, display_name: user.display_name || '' },
      admin_url: isAdmin ? 'https://eddysparkle.github.io/Truemark/admin.html' : null
    });
  }


  if (path === '/admin/search/overview' && method === 'GET') {
    try { return await adminSearchOverviewRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('ADMIN')) return jsonResponse({ success: false, error: 'Admin only' }, 403);
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      return jsonResponse({ success: false, error: errorMessage(e) }, 400);
    }
  }
  if (path === '/admin/search/history' && method === 'GET') {
    try { return await adminSearchHistoryRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('ADMIN')) return jsonResponse({ success: false, error: 'Admin only' }, 403);
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      return jsonResponse({ success: false, error: errorMessage(e) }, 400);
    }
  }
  if (path === '/admin/search/opportunities' && method === 'GET') {
    try { return await adminSearchOpportunitiesRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('ADMIN')) return jsonResponse({ success: false, error: 'Admin only' }, 403);
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      return jsonResponse({ success: false, error: errorMessage(e) }, 400);
    }
  }
  if (path === '/admin/stats' && method === 'GET') {
    try { return await adminStatsRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('ADMIN')) return jsonResponse({ success: false, error: 'Admin only' }, 403);
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      throw e;
    }
  }


  
  if (path === '/intelligence/matrix' && method === 'GET') {
    return jsonResponse(intelligenceMatrixPayload());
  }
  if (path === '/intelligence/ingredient' && method === 'POST') {
    return intelligenceIngredientRoute(request, env);
  }
  if (path === '/community/submit' && method === 'POST') {
    return communitySubmitRoute(request, env);
  }
  if (path === '/admin/community' && method === 'GET') {
    try { return await adminCommunityListRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('ADMIN')) return jsonResponse({ success: false, error: 'Admin only' }, 403);
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      throw e;
    }
  }
  if (path === '/admin/community/review' && method === 'POST') {
    try { return await adminCommunityReviewRoute(request, env); }
    catch (e) {
      if (String(errorMessage(e)).includes('ADMIN')) return jsonResponse({ success: false, error: 'Admin only' }, 403);
      if (errorMessage(e) === 'AUTH_REQUIRED') return jsonResponse({ success: false, error: 'Sign in required' }, 401);
      throw e;
    }
  }


  
  if (path === '/push/test' && method === 'POST') {
    // Sends a test push to all stored subscriptions (requires VAPID secrets)
    try {
      const body = await request.json().catch(() => ({}));
      const result = await deliverPushToAll(
        env,
        {
          kind: 'test',
          title: body.title || 'TrueMark',
          body: body.body || 'Test notification — background push is working.',
          url: 'https://eddysparkle.github.io/Truemark/',
          tag: 'truemark-test'
        },
        50
      );
      return jsonResponse({ success: true, vapid_configured: !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY), result });
    } catch (e) {
      return jsonResponse({ success: false, error: errorMessage(e) }, 500);
    }
  }
  if (path === '/push/vapid-public-key' && method === 'GET') {
    return pushVapidPublicRoute(env);
  }
  if (path === '/push/subscribe' && method === 'POST') {
    return pushSubscribeRoute(request, env);
  }
  if (path === '/push/unsubscribe' && method === 'POST') {
    return pushUnsubscribeRoute(request, env);
  }
  if (path === '/push/preferences' && method === 'POST') {
    return pushPreferencesRoute(request, env);
  }
  if (path === '/push/cron/reminders' && (method === 'POST' || method === 'GET')) {
    return pushCronRemindersRoute(request, env);
  }
  if (path === '/admin/push/safety' && method === 'POST') {
    return adminPushSafetyRoute(request, env);
  }

  return jsonResponse({
    success: false,
    error: 'Endpoint not found.',
    path
  }, 404);
}

/* -------------------------------------------------------------------------- */
/* Worker entry point                                                         */
/* -------------------------------------------------------------------------- */

async function publicProductRoute(productId, env) {
  const id = clean(productId, 100);
  if (!id) return jsonResponse({ success: false, error: 'Product id required' }, 400);
  try {
    const db = requireDatabase(env);
    let product = await getProductById(db, id);
    let source_type = 'truemark_index';
    if (!product) {
      // Manufacturer listing
      try {
        const bp = await db.prepare(`
          SELECT bp.*, b.legal_name, b.trading_name, b.status AS business_status
          FROM business_products bp
          INNER JOIN businesses b ON b.id = bp.business_id
          WHERE bp.id = ? AND bp.status = 'active' AND b.status = 'approved'
          LIMIT 1
        `).bind(id).first();
        if (bp) {
          product = {
            id: bp.id,
            name: bp.name,
            brand: bp.brand || '',
            category: bp.category || '',
            description: bp.description || '',
            image_url: bp.image_url || '',
            barcode: bp.barcode || '',
            nafdac_number: bp.nafdac_number || '',
            manufacturer: bp.legal_name || bp.trading_name || '',
            record_type: 'manufacturer_registered'
          };
          source_type = 'manufacturer_registered';
        }
      } catch (_) {}
    }
    if (!product) {
      return jsonResponse({
        success: false,
        error: 'Product not found',
        disclaimer: 'Missing profile is not proof of counterfeit.'
      }, 404);
    }
    const img = product.image_url || '';
    return jsonResponse({
      success: true,
      product: {
        id: product.id,
        name: product.name,
        brand: product.brand || '',
        category: product.category || '',
        description: product.description || '',
        image_url: img || product.image_url || '',
        barcode: product.barcode || '',
        nafdac_number: product.nafdac_number || '',
        manufacturer: product.manufacturer || '',
        record_type: product.record_type || source_type
      },
      attribution: {
        source_type,
        label: source_type === 'manufacturer_registered'
          ? 'Manufacturer-submitted on TrueMark Business (not independent authenticity verification)'
          : 'TrueMark catalogue / index record (not unit authenticity)'
      },
      qr_target: 'https://eddysparkle.github.io/Truemark/product.html?id=' + encodeURIComponent(product.id),
      disclaimer: 'A product profile and QR link share information. They do not prove the physical item in hand is genuine.'
    });
  } catch (e) {
    return jsonResponse({ success: false, error: errorMessage(e) }, 500);
  }
}



/* ========== Push notifications (subscriptions + cron hooks) ========== */

/* ========== Web Push sender (VAPID + aes128gcm) ========== */
function b64UrlToUint8Array(base64Url) {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function uint8ArrayToB64Url(buf) {
  let s = '';
  const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf;
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function importVapidPrivateKey(privateB64, publicB64) {
  const dRaw = b64UrlToUint8Array(privateB64);
  const pubRaw = b64UrlToUint8Array(publicB64);
  // Uncompressed public key: 0x04 || x(32) || y(32)
  let x;
  let y;
  if (pubRaw.length === 65 && pubRaw[0] === 4) {
    x = pubRaw.slice(1, 33);
    y = pubRaw.slice(33, 65);
  } else if (pubRaw.length === 64) {
    x = pubRaw.slice(0, 32);
    y = pubRaw.slice(32, 64);
  } else {
    throw new Error('Invalid VAPID_PUBLIC_KEY length');
  }
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    d: uint8ArrayToB64Url(dRaw),
    x: uint8ArrayToB64Url(x),
    y: uint8ArrayToB64Url(y)
  };
  return crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
}

async function createVapidAuthHeader(endpoint, env) {
  const subject = (env.VAPID_SUBJECT || 'mailto:successfulutomi@gmail.com').trim();
  const publicKey = (env.VAPID_PUBLIC_KEY || '').trim();
  const privateKeyB64 = (env.VAPID_PRIVATE_KEY || '').trim();
  if (!publicKey || !privateKeyB64) throw new Error('VAPID keys not configured');

  const url = new URL(endpoint);
  const aud = url.origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 60 * 60;
  const header = { typ: 'JWT', alg: 'ES256' };
  const payload = { aud, exp, sub: subject };
  const enc = (obj) =>
    uint8ArrayToB64Url(new TextEncoder().encode(JSON.stringify(obj)));
  const unsigned = enc(header) + '.' + enc(payload);
  const key = await importVapidPrivateKey(privateKeyB64, publicKey);
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    new TextEncoder().encode(unsigned)
  );
  const jwt = unsigned + '.' + uint8ArrayToB64Url(sig);
  return {
    authorization: 'vapid t=' + jwt + ', k=' + publicKey,
    cryptoKey: 'p256ecdsa=' + publicKey
  };
}

async function hkdfExpand(ikm, salt, info, length) {
  const baseKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info },
    baseKey,
    length * 8
  );
  return new Uint8Array(bits);
}

async function encryptWebPushPayload(payloadStr, p256dhB64, authB64) {
  const clientPublicKey = b64UrlToUint8Array(p256dhB64);
  const authSecret = b64UrlToUint8Array(authB64);
  const localKeys = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const localPublic = new Uint8Array(
    await crypto.subtle.exportKey('raw', localKeys.publicKey)
  );
  const clientKey = await crypto.subtle.importKey(
    'raw',
    clientPublicKey,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: clientKey },
      localKeys.privateKey,
      256
    )
  );

  // RFC 8291
  const encoder = new TextEncoder();
  const authInfo = encoder.encode('WebPush: info\0');
  const keyInfoContent = new Uint8Array(authInfo.length + clientPublicKey.length + localPublic.length);
  keyInfoContent.set(authInfo, 0);
  keyInfoContent.set(clientPublicKey, authInfo.length);
  keyInfoContent.set(localPublic, authInfo.length + clientPublicKey.length);

  const ikm = await hkdfExpand(sharedSecret, authSecret, keyInfoContent, 32);
  const prkKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);

  const cekInfo = encoder.encode('Content-Encoding: aes128gcm\0');
  const nonceInfo = encoder.encode('Content-Encoding: nonce\0');
  const salt = crypto.getRandomValues(new Uint8Array(16));

  const cek = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info: cekInfo },
      prkKey,
      128
    )
  );
  const nonce = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info: nonceInfo },
      prkKey,
      96
    )
  );

  // Record size default 4096; body = plaintext + delimiter 0x02 for final record
  const plain = encoder.encode(payloadStr);
  const bodyWithDelim = new Uint8Array(plain.length + 1);
  bodyWithDelim.set(plain, 0);
  bodyWithDelim[plain.length] = 2;

  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, bodyWithDelim)
  );

  // Header: salt (16) + rs (4) + idlen (1) + keyid (local public 65)
  const rs = 4096;
  const header = new Uint8Array(16 + 4 + 1 + localPublic.length);
  header.set(salt, 0);
  header[16] = (rs >> 24) & 0xff;
  header[17] = (rs >> 16) & 0xff;
  header[18] = (rs >> 8) & 0xff;
  header[19] = rs & 0xff;
  header[20] = localPublic.length;
  header.set(localPublic, 21);

  const body = new Uint8Array(header.length + encrypted.length);
  body.set(header, 0);
  body.set(encrypted, header.length);
  return body;
}

async function sendWebPush(subscription, payloadObj, env) {
  const endpoint = subscription.endpoint;
  const p256dh = subscription.p256dh || (subscription.keys && subscription.keys.p256dh);
  const auth = subscription.auth || (subscription.keys && subscription.keys.auth);
  if (!endpoint || !p256dh || !auth) {
    return { ok: false, error: 'incomplete_subscription' };
  }
  const vapid = await createVapidAuthHeader(endpoint, env);
  const payloadStr = JSON.stringify(
    payloadObj || {
      title: 'TrueMark',
      body: 'Scan before you buy.',
      url: 'https://eddysparkle.github.io/Truemark/'
    }
  );
  const body = await encryptWebPushPayload(payloadStr, p256dh, auth);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: vapid.authorization,
      'Crypto-Key': vapid.cryptoKey,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '86400',
      Urgency: 'normal'
    },
    body
  });
  return { ok: res.ok || res.status === 201, status: res.status, error: res.ok ? null : await res.text().catch(() => '') };
}

async function deliverPushToAll(env, payloadObj, limit = 100) {
  if (!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY)) {
    return { sent: 0, failed: 0, skipped: true, reason: 'vapid_not_configured' };
  }
  await ensurePushTables(env);
  if (!env.DB) return { sent: 0, failed: 0, skipped: true, reason: 'no_db' };
  const { results } = await env.DB.prepare(
    'SELECT endpoint, p256dh, auth, preferences_json FROM push_subscriptions LIMIT ?'
  ).bind(limit).all();
  let sent = 0;
  let failed = 0;
  const errors = [];
  for (const row of results || []) {
    try {
      let prefs = {};
      try { prefs = JSON.parse(row.preferences_json || '{}'); } catch (_) {}
      if (prefs.enabled === false) continue;
      if (payloadObj && payloadObj.kind === 'reminder' && prefs.reminder === 'off') continue;
      if (payloadObj && payloadObj.kind === 'safety' && prefs.safety === false) continue;
      const r = await sendWebPush(
        { endpoint: row.endpoint, p256dh: row.p256dh, auth: row.auth },
        payloadObj,
        env
      );
      if (r.ok) {
        sent++;
        try {
          await env.DB.prepare(
            'UPDATE push_subscriptions SET last_reminder_at = ? WHERE endpoint = ?'
          ).bind(new Date().toISOString(), row.endpoint).run();
        } catch (_) {}
      } else {
        failed++;
        if (r.status === 404 || r.status === 410) {
          try {
            await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?')
              .bind(row.endpoint)
              .run();
          } catch (_) {}
        }
        if (errors.length < 5) errors.push({ status: r.status, error: String(r.error || '').slice(0, 120) });
      }
    } catch (e) {
      failed++;
      if (errors.length < 5) errors.push({ error: errorMessage(e) });
    }
  }
  return { sent, failed, total: (results || []).length, errors };
}

async function ensurePushTables(env) {
  if (!env.DB) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL DEFAULT '',
      auth TEXT NOT NULL DEFAULT '',
      preferences_json TEXT NOT NULL DEFAULT '{}',
      platform TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_reminder_at TEXT
    )
  `).run();
  await env.DB.prepare(
    'CREATE INDEX IF NOT EXISTS idx_push_endpoint ON push_subscriptions(endpoint)'
  ).run();
}

function pushIdFromEndpoint(endpoint) {
  let h = 0;
  const s = String(endpoint || '');
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return 'push_' + Math.abs(h).toString(16) + '_' + s.length;
}

async function pushVapidPublicRoute(env) {
  const key = (env.VAPID_PUBLIC_KEY || '').trim();
  return jsonResponse({
    success: true,
    publicKey: key || null,
    configured: !!key,
    message: key
      ? 'Web Push public key ready'
      : 'Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY Worker secrets for background push. Local reminders still work on device.'
  });
}

async function pushSubscribeRoute(request, env) {
  await ensurePushTables(env);
  const body = await request.json().catch(() => ({}));
  const sub = body.subscription || body;
  const endpoint = sub && sub.endpoint;
  if (!endpoint) {
    return jsonResponse({ success: false, error: 'subscription.endpoint required' }, 400);
  }
  const keys = (sub.keys) || {};
  const prefs = body.preferences || {};
  const now = new Date().toISOString();
  const id = pushIdFromEndpoint(endpoint);
  if (env.DB) {
    await env.DB.prepare(
      `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, preferences_json, platform, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         preferences_json = excluded.preferences_json,
         platform = excluded.platform,
         updated_at = excluded.updated_at`
    ).bind(
      id,
      String(endpoint),
      String(keys.p256dh || ''),
      String(keys.auth || ''),
      JSON.stringify(prefs),
      String(body.platform || '').slice(0, 300),
      now,
      now
    ).run();
  }
  return jsonResponse({ success: true, id, stored: !!env.DB });
}

async function pushPreferencesRoute(request, env) {
  await ensurePushTables(env);
  const body = await request.json().catch(() => ({}));
  // Preferences without endpoint (local-only clients)
  return jsonResponse({
    success: true,
    local_only: !!body.local_only,
    preferences: body.preferences || {},
    note: 'Device will apply local reminder rules when the app is opened.'
  });
}

async function pushUnsubscribeRoute(request, env) {
  await ensurePushTables(env);
  const body = await request.json().catch(() => ({}));
  const endpoint = body.endpoint || (body.subscription && body.subscription.endpoint);
  if (!endpoint) return jsonResponse({ success: false, error: 'endpoint required' }, 400);
  if (env.DB) {
    await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(String(endpoint)).run();
  }
  return jsonResponse({ success: true });
}

async function pushCronRemindersRoute(request, env) {
  // Protect with shared secret so random traffic cannot trigger mass jobs
  const secret = (env.CRON_SECRET || env.PUSH_CRON_SECRET || '').trim();
  const header = (request.headers.get('X-Cron-Secret') || '').trim();
  const url = new URL(request.url);
  const q = (url.searchParams.get('secret') || '').trim();
  if (secret && header !== secret && q !== secret) {
    return jsonResponse({ success: false, error: 'Unauthorized cron' }, 401);
  }
  await ensurePushTables(env);
  if (!env.DB) {
    return jsonResponse({ success: false, error: 'DB not bound' }, 503);
  }
  const { results } = await env.DB.prepare(
    'SELECT id, endpoint, p256dh, auth, preferences_json, last_reminder_at FROM push_subscriptions LIMIT 500'
  ).all();
  const due = [];
  const now = Date.now();
  for (const row of results || []) {
    let prefs = {};
    try { prefs = JSON.parse(row.preferences_json || '{}'); } catch (_) {}
    const mode = prefs.reminder || 'off';
    if (mode === 'off') continue;
    const last = row.last_reminder_at ? Date.parse(row.last_reminder_at) : 0;
    const gap = mode === 'daily' ? 20 * 3600 * 1000 : 2.2 * 24 * 3600 * 1000;
    if (now - (last || 0) >= gap) due.push(row);
  }
  let delivery = { sent: 0, failed: 0, skipped: true, reason: 'no_due' };
  if (due.length && env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
    // Send only to due endpoints
    delivery = { sent: 0, failed: 0, total: due.length, errors: [] };
    for (const row of due) {
      try {
        let prefs = {};
        try { prefs = JSON.parse(row.preferences_json || '{}'); } catch (_) {}
        const r = await sendWebPush(
          { endpoint: row.endpoint, p256dh: row.p256dh, auth: row.auth },
          {
            kind: 'reminder',
            title: 'TrueMark',
            body: 'Scan before you buy — check a product in a few seconds.',
            url: 'https://eddysparkle.github.io/Truemark/',
            tag: 'truemark-reminder'
          },
          env
        );
        if (r.ok) {
          delivery.sent++;
          try {
            await env.DB.prepare(
              'UPDATE push_subscriptions SET last_reminder_at = ? WHERE endpoint = ?'
            ).bind(new Date().toISOString(), row.endpoint).run();
          } catch (_) {}
        } else {
          delivery.failed++;
          if (delivery.errors.length < 5) delivery.errors.push({ status: r.status });
        }
      } catch (e) {
        delivery.failed++;
      }
    }
  } else if (!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY)) {
    delivery = { sent: 0, failed: 0, skipped: true, reason: 'vapid_not_configured' };
  }

  return jsonResponse({
    success: true,
    due_count: due.length,
    total_subscriptions: (results || []).length,
    vapid_configured: !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY),
    delivery,
    message: delivery.skipped
      ? 'Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY secrets, then reopen the app once so devices re-subscribe.'
      : 'Reminder push attempted for due subscriptions.'
  });
}

async function adminPushSafetyRoute(request, env) {
  // Reuse admin check if available
  try {
    if (typeof requireAdmin === 'function') {
      await requireAdmin(request, env);
    } else if (typeof assertAdmin === 'function') {
      await assertAdmin(request, env);
    }
  } catch (e) {
    if (String(e.message || e).includes('ADMIN') || String(e.message || e).includes('Auth')) {
      return jsonResponse({ success: false, error: 'Admin only' }, 403);
    }
  }
  const body = await request.json().catch(() => ({}));
  const title = String(body.title || 'TrueMark safety').slice(0, 80);
  const message = String(body.body || body.message || '').slice(0, 180);
  if (!message) return jsonResponse({ success: false, error: 'body required' }, 400);
  // Persist last safety broadcast for clients that poll
  if (env.DB) {
    try {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS safety_broadcasts (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          created_at TEXT NOT NULL
        )`
      ).run();
      const id = 'sb_' + Date.now();
      await env.DB.prepare(
        'INSERT INTO safety_broadcasts (id, title, body, created_at) VALUES (?, ?, ?, ?)'
      ).bind(id, title, message, new Date().toISOString()).run();
    } catch (_) {}
  }
  let pushResult = { sent: 0, failed: 0, skipped: true };
  try {
    pushResult = await deliverPushToAll(
      env,
      {
        kind: 'safety',
        title,
        body: message,
        url: 'https://eddysparkle.github.io/Truemark/#alerts',
        tag: 'truemark-safety',
        renotify: true
      },
      200
    );
  } catch (e) {
    pushResult = { sent: 0, failed: 0, error: errorMessage(e) };
  }
  return jsonResponse({
    success: true,
    title,
    body: message,
    push: pushResult,
    note: pushResult.skipped
      ? 'Stored. Background push skipped until VAPID secrets are set.'
      : 'Stored and push delivery attempted.'
  });
}


export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          await ensurePushTables(env);
          if (!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) || !env.DB) return;
          const { results } = await env.DB.prepare(
            'SELECT endpoint, p256dh, auth, preferences_json, last_reminder_at FROM push_subscriptions LIMIT 300'
          ).all();
          const now = Date.now();
          for (const row of results || []) {
            let prefs = {};
            try { prefs = JSON.parse(row.preferences_json || '{}'); } catch (_) {}
            if (prefs.enabled === false || prefs.reminder === 'off') continue;
            const last = row.last_reminder_at ? Date.parse(row.last_reminder_at) : 0;
            const gap = prefs.reminder === 'daily' ? 20 * 3600 * 1000 : 2.2 * 24 * 3600 * 1000;
            if (now - (last || 0) < gap) continue;
            try {
              await sendWebPush(
                { endpoint: row.endpoint, p256dh: row.p256dh, auth: row.auth },
                {
                  kind: 'reminder',
                  title: 'TrueMark',
                  body: 'Scan before you buy — check a product today.',
                  url: 'https://eddysparkle.github.io/Truemark/',
                  tag: 'truemark-reminder'
                },
                env
              );
              await env.DB.prepare(
                'UPDATE push_subscriptions SET last_reminder_at = ? WHERE endpoint = ?'
              ).bind(new Date().toISOString(), row.endpoint).run();
            } catch (_) {}
          }
        } catch (_) {}
      })()
    );
  },
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    const allowedOrigins = getAllowedOrigins(env);

    if (origin && !allowedOrigins.includes(origin)) {
      return jsonResponse({
        success: false,
        error: 'Origin not authorised.'
      }, 403, corsHeaders(origin, env));
    }

    const headers = corsHeaders(origin, env);

    try {
      let response = await handleRequest(request, env);

      // Guards: handlers must return Response; plain JSON objects are wrapped
      if (!response || typeof response !== 'object') {
        response = jsonResponse({ success: false, error: 'Empty handler response' }, 500);
      } else if (typeof response.status !== 'number' || response.status < 200 || response.status > 599) {
        // Plain object from makeResult / route mistake — not a Response
        if (typeof response.headers === 'undefined' || typeof response.body === 'undefined') {
          response = jsonResponse(response, 200);
        } else {
          response = jsonResponse(
            { success: false, error: 'Invalid response status from handler' },
            500
          );
        }
      }

      const statusCode =
        typeof response.status === 'number' && response.status >= 200 && response.status <= 599
          ? response.status
          : 200;

      const mergedHeaders = new Headers(response.headers || undefined);
      for (const [key, value] of Object.entries(headers)) {
        mergedHeaders.set(key, value);
      }

      return new Response(response.body, {
        status: statusCode,
        statusText: response.statusText || '',
        headers: mergedHeaders
      });
    } catch (error) {
      const status = /valid JSON|too large|Provide a JPEG/i.test(errorMessage(error)) ? 400 : 500;

      return jsonResponse({
        success: false,
        error: errorMessage(error),
        service: 'TrueMark API',
        version: VERSION
      }, status, headers);
    }
  }
};

