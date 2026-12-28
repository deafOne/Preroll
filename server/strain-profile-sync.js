'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for strain profile sync.');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 30000,
  statement_timeout: 10000,
  query_timeout: 15000,
  connectionTimeoutMillis: 15000
});

const API = 'https://www.strainapi.com/wp-json/strainapi/v1';
const REQUEST_GAP_MS = 10000;
const BATCH_SIZE = Math.max(1, Math.min(40, Number(process.env.STRAIN_PROFILE_BATCH_SIZE) || 10));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let lastRequestAt = 0;

function normalizeName(value = '') {
  return String(value).toLowerCase().normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}
function rowsFrom(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  const collections = ['strains', 'results', 'data', 'items', 'records', 'matches', 'posts', 'hits', 'entries', 'cultivars'];
  for (const key of collections) {
    const value = payload[key];
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') {
      for (const nested of collections) {
        if (Array.isArray(value[nested])) return value[nested];
      }
    }
  }
  return payload.name || payload.display_title || payload.slug || payload.strain_name ? [payload] : [];
}

function hasRecognizedRowsContainer(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (Array.isArray(payload)) return true;
  const collections = ['strains', 'results', 'data', 'items', 'records', 'matches', 'posts', 'hits', 'entries', 'cultivars'];
  for (const key of collections) {
    const value = payload[key];
    if (Array.isArray(value)) return true;
    if (value && typeof value === 'object' && hasRecognizedRowsContainer(value)) return true;
  }
  return false;
}
function first(item, keys) {
  for (const key of keys) {
    const value = item && item[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
}
function hasValue(value) {
  if (value === null || value === undefined || value === '') return false;
  if (Array.isArray(value)) return value.some(hasValue);
  if (typeof value === 'object') return Object.values(value).some(hasValue);
  return true;
}
function sourceUrl(item) {
  const raw = first(item, ['url', 'link', 'permalink']);
  if (raw) {
    try {
      const url = new URL(String(raw));
      if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
    } catch {}
  }
  return item && item.slug ? API + '/strains/' + encodeURIComponent(item.slug) : '';
}
async function fetchJson(url) {
  const wait = Math.max(0, lastRequestAt + REQUEST_GAP_MS - Date.now());
  if (wait) await sleep(wait);
  lastRequestAt = Date.now();

  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Preroll.org strain profile catalog (+https://preroll.org)'
    },
    signal: AbortSignal.timeout(30000)
  });

  if (response.status === 403 || response.status === 406) {
    const error = new Error('StrainAPI denied the request (HTTP ' + response.status + ').');
    error.permanent = true;
    throw error;
  }
  if (response.status === 429) {
    const retry = Number(response.headers.get('retry-after'));
    const error = new Error('StrainAPI rate limited the request (HTTP 429).');
    error.permanent = true;
    error.retryAfter = Number.isFinite(retry) ? retry : null;
    throw error;
  }
  if (!response.ok) throw new Error('StrainAPI returned HTTP ' + response.status);
  const payload = await response.json();
  return { payload, totalPages: Number(response.headers.get('x-wp-totalpages')) || null };
}

async function loadProviderCatalog() {
  const state = await pool.query(`
    SELECT complete,records,pages,total_pages
    FROM strain_provider_catalog_state
    WHERE singleton=true AND synced_at > now() - interval '24 hours'
  `);
  if (state.rowCount && state.rows[0].complete) {
    const cached = await pool.query('SELECT name_key,provider_record FROM strain_provider_catalog');
    const items = new Map(cached.rows.map(row => [row.name_key, row.provider_record]));
    const knownNames = ['Blue Dream','OG Kush','Sour Diesel','Girl Scout Cookies','Gelato','Northern Lights'];
    console.log(JSON.stringify({
      event: 'strain_provider_catalog_cache_hit',
      records: items.size,
      pages: state.rows[0].pages,
      totalPages: state.rows[0].total_pages,
      knownNameCoverage: knownNames.map(name => ({ name, exactMatch: items.has(normalizeName(name)) })),
      sampleNames: [...items.values()].slice(0, 8).map(recordName)
    }));
    return { items, complete: true, pages: state.rows[0].pages, totalPages: state.rows[0].total_pages };
  }

  const firstPage = await fetchJson(API + '/strains?per_page=100&page=1');
  const firstRows = rowsFrom(firstPage.payload);
  if (!firstRows.length) throw new Error('StrainAPI returned an empty or unrecognized strain catalog.');

  const totalPages = Math.max(1, firstPage.totalPages || 1);
  const maxPages = Math.min(50, totalPages);
  const items = new Map();

  async function storeRows(rows) {
    const valid = [];
    for (const item of rows) {
      const name = recordName(item);
      const key = normalizeName(name);
      if (key && (item.slug || item.id || item.post_name)) {
        items.set(key, item);
        valid.push([key, name, JSON.stringify(item)]);
      }
    }
    for (let offset = 0; offset < valid.length; offset += 100) {
      const batch = valid.slice(offset, offset + 100);
      const params = [];
      const values = [];
      for (const [key, name, record] of batch) {
        const n = params.length;
        params.push(key, name, record);
        values.push('($' + (n + 1) + ',$' + (n + 2) + ',$' + (n + 3) + '::jsonb)');
      }
      if (values.length) {
        await pool.query(
          'INSERT INTO strain_provider_catalog(name_key,strain_name,provider_record) VALUES ' +
          values.join(',') +
          ' ON CONFLICT(name_key) DO UPDATE SET strain_name=EXCLUDED.strain_name,provider_record=EXCLUDED.provider_record,synced_at=now()',
          params
        );
      }
    }
  }

  await storeRows(firstRows);
  for (let page = 2; page <= maxPages; page++) {
    const result = await fetchJson(API + '/strains?per_page=100&page=' + page);
    await storeRows(rowsFrom(result.payload));
  }

  const complete = maxPages === totalPages;
  await pool.query(`
    INSERT INTO strain_provider_catalog_state(singleton,synced_at,complete,records,pages,total_pages)
    VALUES(true,now(),$1,$2,$3,$4)
    ON CONFLICT(singleton) DO UPDATE SET
      synced_at=EXCLUDED.synced_at,complete=EXCLUDED.complete,
      records=EXCLUDED.records,pages=EXCLUDED.pages,total_pages=EXCLUDED.total_pages
  `, [complete, items.size, maxPages, totalPages]);

  const knownNames = ['Blue Dream','OG Kush','Sour Diesel','Girl Scout Cookies','Gelato','Northern Lights'];
  console.log(JSON.stringify({
    event: 'strain_provider_catalog_loaded',
    provider: 'StrainAPI',
    records: items.size,
    pages: maxPages,
    totalPages,
    complete,
    knownNameCoverage: knownNames.map(name => ({ name, exactMatch: items.has(normalizeName(name)) })),
    sampleNames: [...items.values()].slice(0, 8).map(recordName)
  }));
  return { items, complete, pages: maxPages, totalPages };
}

async function ensureTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS strain_profiles (
      name_key TEXT PRIMARY KEY,
      strain_name VARCHAR(180) NOT NULL,
      thc JSONB, terpenes JSONB, cbd JSONB,
      description TEXT, image_url TEXT, image_page_url TEXT,
      image_artist TEXT, image_license TEXT, image_alt TEXT,
      genetics JSONB, breeder TEXT, effects JSONB, flavor JSONB,
      aroma JSONB, flowering JSONB, yield JSONB, additional_fields JSONB,
      source_url TEXT, source VARCHAR(40) NOT NULL DEFAULT 'StrainAPI',
      source_updated_at TIMESTAMPTZ,
      fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    ALTER TABLE strain_profiles
      ADD COLUMN IF NOT EXISTS description TEXT,
      ADD COLUMN IF NOT EXISTS image_url TEXT,
      ADD COLUMN IF NOT EXISTS image_page_url TEXT,
      ADD COLUMN IF NOT EXISTS image_artist TEXT,
      ADD COLUMN IF NOT EXISTS image_license TEXT,
      ADD COLUMN IF NOT EXISTS image_alt TEXT,
      ADD COLUMN IF NOT EXISTS genetics JSONB,
      ADD COLUMN IF NOT EXISTS breeder TEXT,
      ADD COLUMN IF NOT EXISTS effects JSONB,
      ADD COLUMN IF NOT EXISTS flavor JSONB,
      ADD COLUMN IF NOT EXISTS aroma JSONB,
      ADD COLUMN IF NOT EXISTS flowering JSONB,
      ADD COLUMN IF NOT EXISTS yield JSONB,
      ADD COLUMN IF NOT EXISTS additional_fields JSONB
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS strain_profile_lookup (
      name_key TEXT PRIMARY KEY,
      strain_name VARCHAR(180) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      attempted_at TIMESTAMPTZ,
      last_error TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(
    'CREATE INDEX IF NOT EXISTS idx_strain_profile_lookup_status ON strain_profile_lookup(status, attempted_at)'
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS strain_provider_catalog (
      name_key TEXT PRIMARY KEY,
      strain_name VARCHAR(180) NOT NULL,
      provider_record JSONB NOT NULL,
      synced_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS strain_provider_catalog_state (
      singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
      synced_at TIMESTAMPTZ NOT NULL,
      complete BOOLEAN NOT NULL,
      records INTEGER NOT NULL,
      pages INTEGER NOT NULL,
      total_pages INTEGER NOT NULL
    )
  `);
}

async function seedQueue() {
  const names = new Map();
  const db = await pool.query('SELECT name FROM strains UNION SELECT name FROM strain_catalog_backup');
  for (const row of db.rows) {
    const name = String(row.name || '').trim();
    const key = normalizeName(name);
    if (key && name) names.set(key, name);
  }

  const catalogPath = path.join(__dirname, '..', 'strains', 'catalog.json');
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  for (const item of Array.isArray(catalog.strains) ? catalog.strains : []) {
    const name = String(item.name || '').trim();
    const key = normalizeName(name);
    if (key && name && !names.has(key)) names.set(key, name);
  }

  // Keep canonical provider-confirmed test cultivars in the queue even if a legacy
  // source catalog omitted them; their public profiles still require the full evidence gate.
  for (const name of ['Blue Dream', 'Northern Lights']) {
    const key = normalizeName(name);
    if (key && !names.has(key)) names.set(key, name);
  }

  const entries = [...names.entries()];
  for (let offset = 0; offset < entries.length; offset += 200) {
    const batch = entries.slice(offset, offset + 200);
    const params = [];
    const values = [];
    for (const [key, name] of batch) {
      const n = params.length;
      params.push(key, name);
      values.push('($' + (n + 1) + ',$' + (n + 2) + ')');
    }
    await pool.query(
      'INSERT INTO strain_profile_lookup(name_key,strain_name) VALUES ' +
      values.join(',') + ' ON CONFLICT(name_key) DO NOTHING',
      params
    );
  }
  console.log(JSON.stringify({ event: 'strain_profile_queue_seeded', uniqueNames: entries.length }));
}

function plainText(value='') {
  if (value && typeof value === 'object') value = value.rendered || value.text || value.value || '';
  return String(value || '').replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ').trim();
}
function recordName(item) {
  const direct = first(item, ['name','display_title','strain_name','cultivar_name','post_title','label']);
  if (typeof direct === 'string') return direct.trim();
  if (direct && typeof direct === 'object') return String(direct.rendered || direct.raw || direct.value || direct.text || '').trim();
  const title = item && item.title;
  if (typeof title === 'string') return title.trim();
  if (title && typeof title === 'object') return String(title.rendered || title.raw || title.value || title.text || '').trim();
  const nested = item && (item.strain || item.cultivar);
  if (nested && typeof nested === 'object') return String(nested.name || nested.title || '').trim();
  return '';
}
function recordFrom(payload) {
  const rows = rowsFrom(payload);
  if (rows.length && (recordName(rows[0]) || rows[0].slug || rows[0].id)) return rows[0];
  if (!payload || typeof payload !== 'object') return rows[0] || payload || {};
  for (const key of ['strain','post','record','item','data','result']) {
    if (payload[key] && typeof payload[key] === 'object') {
      const nested = recordFrom(payload[key]);
      if (nested && (recordName(nested) || nested.slug || nested.id)) return nested;
    }
  }
  return rows[0] || payload;
}
function safeUrl(value) {
  try { const url = new URL(String(value || '')); return ['http:','https:'].includes(url.protocol) ? url.href : ''; }
  catch { return ''; }
}

function evidenceState(evidence, aliases) {
  const targets = new Set(aliases.map(normalizeName));
  const states = [];
  const stateFrom = value => {
    if (typeof value === 'string') return value;
    if (!value || typeof value !== 'object') return '';
    return String(first(value, ['status','state','evidence_status','confidence']) || '');
  };
  function visit(node) {
    if (Array.isArray(node)) { for (const item of node) visit(item); return; }
    if (!node || typeof node !== 'object') return;
    const label = first(node, ['field','name','attribute','key','property','claim']);
    const state = stateFrom(node);
    if (label && targets.has(normalizeName(label)) && state) states.push(state.toLowerCase().replace(/[ -]+/g, '_'));
    for (const [key, value] of Object.entries(node)) {
      if (targets.has(normalizeName(key))) {
        const direct = stateFrom(value);
        if (direct) states.push(direct.toLowerCase().replace(/[ -]+/g, '_'));
      }
      visit(value);
    }
  }
  visit(evidence);
  const unique = [...new Set(states)];
  if (unique.includes('disputed')) return 'disputed';
  if (unique.includes('insufficient_data') || unique.includes('insufficient')) return 'insufficient_data';
  if (unique.includes('reported')) return 'reported';
  return unique.length && unique.every(value => value === 'supported') ? 'supported' : 'unverified';
}
function numericValues(value, out = []) {
  if (typeof value === 'number' && Number.isFinite(value)) out.push(value);
  else if (Array.isArray(value)) value.forEach(item => numericValues(item, out));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => numericValues(item, out));
  else if (typeof value === 'string') {
    const matches = value.match(/(?:^|[^a-z])(?:\d+\.?\d*|\.\d+)(?=\s*%?)/gi) || [];
    matches.forEach(match => { const n = Number(match); if (Number.isFinite(n)) out.push(n); });
  }
  return out;
}
async function findLicensedCommonsImage(name) {
  const params = new URLSearchParams({
    action: 'query', generator: 'search',
    gsrsearch: 'filetype:bitmap "' + name + '" cannabis',
    gsrnamespace: '6', gsrlimit: '12', prop: 'imageinfo',
    iiprop: 'url|extmetadata', iiurlwidth: '1200', format: 'json', origin: '*'
  });
  const result = await fetchJson('https://commons.wikimedia.org/w/api.php?' + params.toString());
  const needle = normalizeName(name);
  const pages = Object.values(result.payload?.query?.pages || {});
  for (const page of pages) {
    const title = String(page.title || '').replace(/^File:/i, '');
    const info = page.imageinfo?.[0] || {};
    const meta = info.extmetadata || {};
    const imageDescription = plainText(meta.ImageDescription?.value || '');
    const titleKey = normalizeName(title);
    const descriptionKey = normalizeName(imageDescription);
    // Require the exact cultivar name in the file title or photographer-supplied description.
    if (!titleKey.includes(needle) && !descriptionKey.includes(needle)) continue;
    const imageUrl = safeUrl(info.thumburl || info.url);
    const pageUrl = safeUrl(info.descriptionurl);
    const license = plainText(meta.LicenseShortName?.value || meta.UsageTerms?.value || '');
    if (!imageUrl || !pageUrl || !/^(CC BY|CC0|Public domain|PD)/i.test(license)) continue;
    const artist = plainText(meta.Artist?.value || meta.Credit?.value || '');
    const alt = imageDescription || title;
    if (!artist || !alt || !normalizeName(alt).includes(needle)) continue;
    return { imageUrl, pageUrl, license, artist, alt };
  }
  return null;
}
async function imageIsReachable(url) {
  const wait = Math.max(0, lastRequestAt + REQUEST_GAP_MS - Date.now());
  if (wait) await sleep(wait);
  lastRequestAt = Date.now();
  try {
    const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
    return response.ok && /^image\//i.test(response.headers.get('content-type') || '');
  } catch { return false; }
}
async function saveProfile(name, key, catalogItem) {
  // Fetch each exact strain's individual record; never publish from an index row alone.
  const detailSlug = String(catalogItem.slug || catalogItem.id || '');
  if (!detailSlug) throw new Error('The exact-name search result did not include a profile identifier.');
  let detailResult = await fetchJson(API + '/strains/' + encodeURIComponent(detailSlug));
  let item = recordFrom(detailResult.payload);
  let returnedName = recordName(item);
  if (normalizeName(returnedName) !== key && catalogItem.id && String(catalogItem.id) !== detailSlug) {
    detailResult = await fetchJson(API + '/strains/' + encodeURIComponent(catalogItem.id));
    item = recordFrom(detailResult.payload);
    returnedName = recordName(item);
  }
  if (normalizeName(returnedName) !== key) throw new Error('Exact-name profile verification failed.');

  const thc = first(item, ['thc','thc_content','thc_range','total_thc','thc_percent','thc_percentage']);
  const cbd = first(item, ['cbd','cbd_content','cbd_range','total_cbd','cbd_percent','cbd_percentage']);
  const terpenes = first(item, ['terpenes','dominant_terpenes','primary_terpenes','terpene_profile','terpeneProfile']);
  const description = plainText(first(item, ['description','excerpt','content','summary']) || '').slice(0,5000);
  const sourceUrl = safeUrl(first(item, ['url','link','permalink'])) ||
    safeUrl(catalogItem.url || catalogItem.link) ||
    safeUrl('https://www.strainapi.com/strains/' + encodeURIComponent(detailSlug));
  const genetics = first(item, ['genetics','lineage','genetic_lineage','parentage']);
  const breeder = plainText(first(item, ['breeder','breeder_name','producer']) || '');
  const effects = first(item, ['effects','reported_effects']);
  const flavor = first(item, ['flavor','flavour','flavor_profile']);
  const aroma = first(item, ['aroma','aroma_profile']);
  const flowering = first(item, ['flowering','flowering_time','flowering_days']);
  const yieldValue = first(item, ['yield','yield_potential']);
  const updated = first(item, ['updated_at','modified','date_modified','published_at']);
  const missing = [];
  if (!hasValue(thc)) missing.push('THC');
  if (!hasValue(cbd)) missing.push('CBD');
  if (!hasValue(terpenes)) missing.push('terpene profile');
  if (description.length < 20) missing.push('description');
  if (!sourceUrl) missing.push('source URL');

  // A populated value is not automatically a verified value. Publish only claims
  // explicitly marked "supported" by the source's field-level evidence.
  const evidence = item.evidence || item.evidence_status || null;
  const requiredEvidence = [
    ['THC', ['thc','total thc','thc content','thc percentage','thc range']],
    ['CBD', ['cbd','total cbd','cbd content','cbd percentage','cbd range']],
    ['terpene profile', ['terpenes','terpene','terpene profile','dominant terpenes','terpene composition']]
  ];
  // Minimal publication relaxation: description text must still be present and linked
  // to the provider source, but it does not need a separate field-level evidence flag.
  // THC, CBD, and terpene claims remain explicitly source-supported; photo requirements
  // remain exact-name matched, openly licensed, attributed, and reachable.
  for (const [label, aliases] of requiredEvidence) {
    const state = evidenceState(evidence, aliases);
    if (state !== 'supported') missing.push(label + ' evidence: ' + state);
  }
  if (/\b(not an authentic|not a real|not a genuine) cannabis cultivar\b|\bmisnomer referencing\b|\bdispensary listing rather than a cultivar\b/i.test(description)) {
    missing.push('confirmed cultivar identity');
  }
  const thcNumbers = numericValues(thc);
  if (!thcNumbers.length) missing.push('numeric flower THC range');
  if (thcNumbers.some(value => value > 45 || value < 0)) missing.push('plausible flower THC range');
  const cbdNumbers = numericValues(cbd);
  if (!cbdNumbers.length && !/\btrace\b/i.test(JSON.stringify(cbd))) missing.push('numeric CBD or documented trace value');
  if (cbdNumbers.some(value => value > 40 || value < 0)) missing.push('plausible flower CBD range');
  const terpeneText = JSON.stringify(terpenes || '').toLowerCase();
  if (!/\b(myrcene|limonene|caryophyllene|pinene|linalool|humulene|terpinolene|ocimene|bisabolol|farnesene|nerolidol|geraniol|guaiol|borneol|valencene|terpineol|camphene|eucalyptol|sabinene|cedrene)\b/i.test(terpeneText)) {
    missing.push('recognized strain terpene profile');
  }

  let photo = null;
  if (!missing.length) {
    // A licensed, exact-name image is attached when available, but its absence
    // no longer blocks an otherwise source-verified chemistry profile.
    photo = await findLicensedCommonsImage(name);
    if (photo && !await imageIsReachable(photo.imageUrl)) photo = null;
  }

  const additionalFields = {};
  if (hasValue(evidence)) additionalFields.evidence = evidence;
  const known = new Set([
    'id','name','display_title','title','slug','url','link','permalink','description','excerpt','content','summary',
    'thc','thc_content','thc_range','total_thc','thc_percent','thc_percentage',
    'cbd','cbd_content','cbd_range','total_cbd','cbd_percent','cbd_percentage',
    'terpenes','dominant_terpenes','primary_terpenes','terpene_profile','terpeneProfile',
    'genetics','lineage','genetic_lineage','parentage','breeder','breeder_name','producer',
    'effects','reported_effects','flavor','flavour','flavor_profile','aroma','aroma_profile',
    'flowering','flowering_time','flowering_days','yield','yield_potential',
    'image','featured_image','image_url','imageUrl','photo','photo_url','thumbnail',
    'updated_at','modified','date_modified','published_at'
  ]);
  for (const [field, value] of Object.entries(item || {})) {
    if (known.has(field) || /html|script|style/i.test(field)) continue;
    if (hasValue(value)) additionalFields[field] = value;
  }
  additionalFields.evidenceVerified = missing.length === 0;

  await pool.query(`
    INSERT INTO strain_profiles
      (name_key,strain_name,thc,terpenes,cbd,description,image_url,image_page_url,
       image_artist,image_license,image_alt,genetics,breeder,effects,flavor,aroma,
       flowering,yield,additional_fields,source_url,source,source_updated_at,fetched_at)
    VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,$7,$8,$9,$10,$11,
       $12::jsonb,$13,$14::jsonb,$15::jsonb,$16::jsonb,$17::jsonb,$18::jsonb,$19::jsonb,
       $20,'StrainAPI',$21,now())
    ON CONFLICT(name_key) DO UPDATE SET
      strain_name=EXCLUDED.strain_name, thc=EXCLUDED.thc, terpenes=EXCLUDED.terpenes,
      cbd=EXCLUDED.cbd, description=EXCLUDED.description, image_url=EXCLUDED.image_url,
      image_page_url=EXCLUDED.image_page_url, image_artist=EXCLUDED.image_artist,
      image_license=EXCLUDED.image_license, image_alt=EXCLUDED.image_alt,
      genetics=EXCLUDED.genetics, breeder=EXCLUDED.breeder, effects=EXCLUDED.effects,
      flavor=EXCLUDED.flavor, aroma=EXCLUDED.aroma, flowering=EXCLUDED.flowering,
      yield=EXCLUDED.yield, additional_fields=EXCLUDED.additional_fields,
      source_url=EXCLUDED.source_url, source_updated_at=EXCLUDED.source_updated_at,
      fetched_at=now()
  `, [
    key, name,
    hasValue(thc) ? JSON.stringify(thc) : null,
    hasValue(terpenes) ? JSON.stringify(terpenes) : null,
    hasValue(cbd) ? JSON.stringify(cbd) : null,
    description || null, photo?.imageUrl || null, photo?.pageUrl || null,
    photo?.artist || null, photo?.license || null, photo?.alt || null,
    hasValue(genetics) ? JSON.stringify(genetics) : null,
    breeder || null,
    hasValue(effects) ? JSON.stringify(effects) : null,
    hasValue(flavor) ? JSON.stringify(flavor) : null,
    hasValue(aroma) ? JSON.stringify(aroma) : null,
    hasValue(flowering) ? JSON.stringify(flowering) : null,
    hasValue(yieldValue) ? JSON.stringify(yieldValue) : null,
    JSON.stringify(additionalFields),
    sourceUrl || null,
    updated && !Number.isNaN(Date.parse(updated)) ? new Date(updated).toISOString() : null
  ]);
  return { complete: missing.length === 0, missing };
}

(async () => {
  let locked = false;
  try {
    await ensureTables();
    const lock = (await pool.query('SELECT pg_try_advisory_lock(81723452) AS locked')).rows[0].locked;
    if (!lock) {
      console.log('[strain-profile] Another profile sync is already running; exiting cleanly.');
      return;
    }
    locked = true;

    await pool.query("UPDATE strain_profile_lookup SET status='pending' WHERE status='processing'");
    await seedQueue();

    // Legacy "complete" flags predate the photo/description/CBD publication gate.
    await pool.query(`
      UPDATE strain_profile_lookup l
      SET status='partial',attempted_at=NULL,last_error='Rechecking against full publication requirements.',
          updated_at=now()
      WHERE l.status='complete'
        AND NOT EXISTS (
          SELECT 1 FROM strain_profiles p
          WHERE p.name_key=l.name_key
            AND p.thc IS NOT NULL AND p.cbd IS NOT NULL AND p.terpenes IS NOT NULL
            AND p.description IS NOT NULL AND length(trim(p.description))>=20
            AND p.image_url IS NOT NULL AND p.image_page_url IS NOT NULL
            AND p.image_license IS NOT NULL AND p.source_url IS NOT NULL
            AND p.additional_fields->>'evidenceVerified'='true'
            AND p.thc::text ~ '[0-9]'
            AND (p.cbd::text ~ '[0-9]' OR p.cbd::text ~* 'trace')
            AND p.terpenes::text ~* '(myrcene|limonene|caryophyllene|pinene|linalool|humulene|terpinolene|ocimene|bisabolol|farnesene|nerolidol|geraniol|guaiol|borneol|valencene|terpineol|camphene|eucalyptol|sabinene|cedrene)'
        )
    `);

    // Earlier "not_found" rows came from StrainAPI's fuzzy search endpoint, which
    // returned unrelated suggestions. Recheck those rows against the complete exact-name
    // provider catalog; preserve records already checked against that complete catalog.
    await pool.query(`
      UPDATE strain_profile_lookup
      SET status='pending',attempted_at=NULL,last_error=NULL,updated_at=now()
      WHERE status='not_found'
        AND last_error IS DISTINCT FROM 'No exact-name record in the complete StrainAPI catalog.'
    `);

    // Force canonical test strains to the front of the verification queue even if
    // an earlier fuzzy-search run left them in a recent error/partial state.
    await pool.query(`
      UPDATE strain_profile_lookup
      SET status='pending',attempted_at=NULL,last_error=NULL,updated_at=now()
      WHERE lower(strain_name)=ANY($1::text[]) AND status <> 'complete'
    `, [[
      'blue dream','og kush','sour diesel','girl scout cookies','granddaddy purple',
      'gelato','gorilla glue','white widow','jack herer','northern lights',
      'wedding cake','gelato 41','zkittlez','gorilla glue 4','pineapple express',
      'green crack','purple punch','runtz','do si dos','chemdawg'
    ]]);

    const batch = await pool.query(`
      SELECT name_key,strain_name
      FROM strain_profile_lookup
      WHERE status='pending'
        OR (status='error' AND (attempted_at IS NULL OR attempted_at < now() - interval '6 hours'))
        OR (status='not_found' AND (attempted_at IS NULL OR attempted_at < now() - interval '30 days'))
        OR (status='partial' AND (attempted_at IS NULL OR attempted_at < now() - interval '7 days'))
      ORDER BY
        CASE lower(strain_name)
          WHEN 'blue dream' THEN 0 WHEN 'og kush' THEN 1 WHEN 'sour diesel' THEN 2
          WHEN 'girl scout cookies' THEN 3 WHEN 'granddaddy purple' THEN 4
          WHEN 'gelato' THEN 5 WHEN 'gorilla glue' THEN 6 WHEN 'white widow' THEN 7
          WHEN 'jack herer' THEN 8 WHEN 'northern lights' THEN 9
          WHEN 'wedding cake' THEN 10 WHEN 'gelato 41' THEN 11
          WHEN 'zkittlez' THEN 12 WHEN 'gorilla glue 4' THEN 13
          WHEN 'pineapple express' THEN 14 WHEN 'green crack' THEN 15
          WHEN 'purple punch' THEN 16 WHEN 'runtz' THEN 17
          WHEN 'do si dos' THEN 18 WHEN 'chemdawg' THEN 19
          ELSE 100 END,
        CASE status WHEN 'partial' THEN 0 WHEN 'pending' THEN 1 WHEN 'error' THEN 2 ELSE 3 END,
        CASE WHEN strain_name ~ '^[0-9]' THEN 1 ELSE 0 END,
        length(strain_name), strain_name
      LIMIT $1
    `, [BATCH_SIZE]);

    const providerCatalog = await loadProviderCatalog();
    let complete = 0, partial = 0, errors = 0, matched = 0, searched = 0;
    for (const row of batch.rows) {
      try {
        // Match against the provider's complete paginated catalog, not its fuzzy search endpoint.
        searched++;
        const item = providerCatalog.items.get(row.name_key);
        if (!item) {
          if (!providerCatalog.complete) {
            await pool.query(
              "UPDATE strain_profile_lookup SET status='error',attempted_at=now(),last_error=$2,updated_at=now() WHERE name_key=$1",
              [row.name_key, 'Provider catalog scan was capped before all pages were checked; retry after catalog refresh.']
            );
            errors++;
            continue;
          }
          await pool.query(
            "UPDATE strain_profile_lookup SET status='not_found',attempted_at=now(),last_error='No exact-name record in the complete StrainAPI catalog.',updated_at=now() WHERE name_key=$1",
            [row.name_key]
          );
          continue;
        }

        matched++;
        const fields = await saveProfile(row.strain_name, row.name_key, item);
        const status = fields.complete ? 'complete' : 'partial';
        await pool.query(
          'UPDATE strain_profile_lookup SET status=$2,attempted_at=now(),last_error=$3,updated_at=now() WHERE name_key=$1',
          [row.name_key, status, fields.complete ? null : 'Missing required publication fields: ' + fields.missing.join(', ')]
        );
        if (status === 'complete') complete++;
        else {
          partial++;
          console.log(JSON.stringify({event:'strain_profile_quarantined',strain:row.strain_name,missing:fields.missing}));
        }
      } catch (error) {
        errors++;
        await pool.query(
          "UPDATE strain_profile_lookup SET status='error',attempted_at=now(),last_error=$2,updated_at=now() WHERE name_key=$1",
          [row.name_key, String(error.message || error).slice(0, 500)]
        );
        console.warn('[strain-profile] ' + row.strain_name + ': ' + error.message);
      }
    }

    const progress = await pool.query(
      'SELECT status,COUNT(*)::int AS count FROM strain_profile_lookup GROUP BY status ORDER BY status'
    );
    const total = await pool.query('SELECT COUNT(*)::int AS count FROM strain_profile_lookup');
    const completeProfiles = await pool.query(`
      SELECT COUNT(*)::int AS count
      FROM strain_profiles
      WHERE thc IS NOT NULL AND cbd IS NOT NULL AND terpenes IS NOT NULL
        AND description IS NOT NULL AND image_url IS NOT NULL
        AND image_page_url IS NOT NULL AND image_license IS NOT NULL AND source_url IS NOT NULL
        AND additional_fields->>'evidenceVerified'='true'
    `);

    console.log(JSON.stringify({
      event: 'strain_profile_sync_complete',
      providerCatalogLookups: searched,
      providerCatalogComplete: providerCatalog.complete,
      providerCatalogPages: providerCatalog.pages,
      providerCatalogTotalPages: providerCatalog.totalPages,
      exactMatches: matched,
      queueTotal: total.rows[0].count,
      completeProfiles: completeProfiles.rows[0].count,
      processedThisRun: batch.rows.length,
      processedNames: batch.rows.map(row => row.strain_name),
      thisRun: { complete, partial, errors },
      progress: progress.rows
    }));
  } catch (error) {
    console.error('[strain-profile] Sync failed:', error.message);
    process.exitCode = 1;
  } finally {
    if (locked) {
      try { await pool.query('SELECT pg_advisory_unlock(81723452)'); } catch {}
    }
    await pool.end();
  }
})();
