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
const BATCH_SIZE = Math.max(1, Math.min(40, Number(process.env.STRAIN_PROFILE_BATCH_SIZE) || 20));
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
  for (const key of ['strains', 'results', 'data', 'items', 'records']) {
    const value = payload[key];
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') {
      for (const nested of ['strains', 'results', 'items', 'records']) {
        if (Array.isArray(value[nested])) return value[nested];
      }
    }
  }
  return payload.name || payload.display_title || payload.slug ? [payload] : [];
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
    signal: AbortSignal.timeout(120000)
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
  const firstPage = await fetchJson(API + '/strains?per_page=100&page=1');
  const firstRows = rowsFrom(firstPage.payload);
  if (!firstRows.length) throw new Error('StrainAPI returned an empty or unrecognized strain catalog.');

  const pages = Math.max(1, Math.min(50, firstPage.totalPages || 1));
  const all = new Map();

  for (const item of firstRows) {
    const name = String(item.name || item.display_title || item.title || '').trim();
    const key = normalizeName(name);
    if (key && item.slug) all.set(key, item);
  }

  for (let page = 2; page <= pages; page++) {
    const result = await fetchJson(API + '/strains?per_page=100&page=' + page);
    const rows = rowsFrom(result.payload);
    for (const item of rows) {
      const name = String(item.name || item.display_title || item.title || '').trim();
      const key = normalizeName(name);
      if (key && item.slug) all.set(key, item);
    }
  }

  if (!all.size) throw new Error('StrainAPI catalog contained no usable named records.');
  console.log(JSON.stringify({
    event: 'strain_provider_catalog_loaded',
    provider: 'StrainAPI',
    records: all.size,
    pages
  }));
  return all;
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
  return String(value || '').replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/\\s+/g, ' ').trim();
}
function safeUrl(value) {
  try { const url = new URL(String(value || '')); return ['http:','https:'].includes(url.protocol) ? url.href : ''; }
  catch { return ''; }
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
    if (!normalizeName(title).includes(needle)) continue;
    const info = page.imageinfo?.[0] || {};
    const meta = info.extmetadata || {};
    const imageUrl = safeUrl(info.thumburl || info.url);
    const pageUrl = safeUrl(info.descriptionurl);
    const license = plainText(meta.LicenseShortName?.value || meta.UsageTerms?.value || '');
    if (!imageUrl || !pageUrl || !/^(CC BY|CC0|Public domain|PD)/i.test(license)) continue;
    const artist = plainText(meta.Artist?.value || meta.Credit?.value || '');
    const alt = plainText(meta.ImageDescription?.value || title);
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
    return response.ok && /^image\\//i.test(response.headers.get('content-type') || '');
  } catch { return false; }
}
async function saveProfile(name, key, catalogItem) {
  // Fetch each exact strain's individual record; never publish from an index row alone.
  const detailResult = await fetchJson(API + '/strains/' + encodeURIComponent(catalogItem.slug));
  const item = rowsFrom(detailResult.payload)[0] || detailResult.payload;
  const returnedName = String(first(item, ['name','display_title','title']) || '').trim();
  if (normalizeName(returnedName) !== key) throw new Error('Exact-name profile verification failed.');

  const thc = first(item, ['thc','thc_content','thc_range','total_thc','thc_percent','thc_percentage']);
  const cbd = first(item, ['cbd','cbd_content','cbd_range','total_cbd','cbd_percent','cbd_percentage']);
  const terpenes = first(item, ['terpenes','dominant_terpenes','primary_terpenes','terpene_profile','terpeneProfile']);
  const description = plainText(first(item, ['description','excerpt','content','summary']) || '').slice(0,5000);
  const sourceUrl = safeUrl(first(item, ['url','link','permalink'])) || safeUrl(catalogItem.link);
  const genetics = first(item, ['genetics','lineage','genetic_lineage','parentage']);
  const breeder = plainText(first(item, ['breeder','breeder_name','producer']) || '');
  const effects = first(item, ['effects','reported_effects']);
  const flavor = first(item, ['flavor','flavour','flavor_profile']);
  const aroma = first(item, ['aroma','aroma_profile']);
  const flowering = first(item, ['flowering','flowering_time','flowering_days']);
  const yield = first(item, ['yield','yield_potential']);
  const updated = first(item, ['updated_at','modified','date_modified','published_at']);
  const missing = [];
  if (!hasValue(thc)) missing.push('THC');
  if (!hasValue(cbd)) missing.push('CBD');
  if (!hasValue(terpenes)) missing.push('terpene profile');
  if (description.length < 20) missing.push('description');
  if (!sourceUrl) missing.push('source URL');

  let photo = null;
  if (!missing.length) {
    photo = await findLicensedCommonsImage(name);
    if (!photo) missing.push('strain-matched, openly licensed photograph');
    else if (!await imageIsReachable(photo.imageUrl)) {
      photo = null;
      missing.push('reachable strain photograph');
    }
  }

  const additionalFields = {};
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
    hasValue(yield) ? JSON.stringify(yield) : null,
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

    // Load the documented public collection once, then match locally. This avoids
    // thousands of repeated search requests for names the provider does not publish.
    const providerCatalog = await loadProviderCatalog();
    const providerKeys = [...providerCatalog.keys()];

    // Exact-name matches that were previously unmatched are eligible for a fresh individual lookup.
    await pool.query(
      "UPDATE strain_profile_lookup SET status='pending',attempted_at=NULL,last_error=NULL,updated_at=now() WHERE status='not_found' AND name_key=ANY($1::text[])",
      [providerKeys]
    );
    // Names absent from the provider index remain quarantined; they are never public.
    const unmatched = await pool.query(`
      UPDATE strain_profile_lookup
      SET status='not_found',
          attempted_at=now(),
          last_error='No exact-name record in the current public StrainAPI catalog.',
          updated_at=now()
      WHERE status='pending' AND NOT (name_key = ANY($1::text[]))
    `, [providerKeys]);

    // Revalidate records previously marked complete under the older, weaker rules.
    await pool.query(`
      UPDATE strain_profile_lookup l
      SET status='partial',attempted_at=NULL,last_error='Rechecking against full publication requirements.',
          updated_at=now()
      FROM strain_profiles p
      WHERE p.name_key=l.name_key AND l.status='complete'
        AND (p.thc IS NULL OR p.cbd IS NULL OR p.terpenes IS NULL
          OR p.description IS NULL OR p.image_url IS NULL OR p.image_page_url IS NULL
          OR p.image_license IS NULL OR p.source_url IS NULL)
    `);

    const batch = await pool.query(`
      SELECT name_key,strain_name
      FROM strain_profile_lookup
      WHERE name_key = ANY($1::text[])
        AND (
          status='pending'
          OR (status='error' AND (attempted_at IS NULL OR attempted_at < now() - interval '6 hours'))
          OR (status='partial' AND (attempted_at IS NULL OR attempted_at < now() - interval '7 days'))
        )
      ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'error' THEN 1 ELSE 2 END, strain_name
      LIMIT $2
    `, [providerKeys, BATCH_SIZE]);

    let complete = 0, partial = 0, errors = 0;
    for (const row of batch.rows) {
      const item = providerCatalog.get(row.name_key);
      if (!item) continue;

      try {
        const fields = await saveProfile(row.strain_name, row.name_key, item);
        const status = fields.complete ? 'complete' : 'partial';
        await pool.query(
          'UPDATE strain_profile_lookup SET status=$2,attempted_at=now(),last_error=NULL,updated_at=now() WHERE name_key=$1',
          [row.name_key, status]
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
    `);

    console.log(JSON.stringify({
      event: 'strain_profile_sync_complete',
      providerRecords: providerCatalog.size,
      unmatchedMarked: unmatched.rowCount,
      queueTotal: total.rows[0].count,
      completeProfiles: completeProfiles.rows[0].count,
      processedThisRun: batch.rows.length,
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
