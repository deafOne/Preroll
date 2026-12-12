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
const BATCH_SIZE = Math.max(1, Math.min(100, Number(process.env.STRAIN_PROFILE_BATCH_SIZE) || 40));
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
  await pool.query(\`
    CREATE TABLE IF NOT EXISTS strain_profiles (
      name_key TEXT PRIMARY KEY,
      strain_name VARCHAR(180) NOT NULL,
      thc JSONB,
      terpenes JSONB,
      cbd JSONB,
      source_url TEXT,
      source VARCHAR(40) NOT NULL DEFAULT 'StrainAPI',
      source_updated_at TIMESTAMPTZ,
      fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  \`);
  await pool.query(\`
    CREATE TABLE IF NOT EXISTS strain_profile_lookup (
      name_key TEXT PRIMARY KEY,
      strain_name VARCHAR(180) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      attempted_at TIMESTAMPTZ,
      last_error TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  \`);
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

async function saveProfile(name, key, item) {
  const thc = first(item, ['thc', 'thc_content', 'thc_range', 'total_thc', 'thc_percent', 'thc_percentage']);
  const terpenes = first(item, ['terpenes', 'dominant_terpenes', 'primary_terpenes', 'terpene_profile', 'terpeneProfile']);
  const cbd = first(item, ['cbd', 'cbd_content', 'cbd_range', 'total_cbd']);
  const url = sourceUrl(item);
  const updated = first(item, ['updated_at', 'modified', 'date_modified', 'published_at']);

  await pool.query(\`
    INSERT INTO strain_profiles
      (name_key,strain_name,thc,terpenes,cbd,source_url,source,source_updated_at,fetched_at)
    VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,'StrainAPI',$7,now())
    ON CONFLICT(name_key) DO UPDATE SET
      strain_name=EXCLUDED.strain_name,
      thc=COALESCE(EXCLUDED.thc,strain_profiles.thc),
      terpenes=COALESCE(EXCLUDED.terpenes,strain_profiles.terpenes),
      cbd=COALESCE(EXCLUDED.cbd,strain_profiles.cbd),
      source_url=COALESCE(EXCLUDED.source_url,strain_profiles.source_url),
      source_updated_at=COALESCE(EXCLUDED.source_updated_at,strain_profiles.source_updated_at),
      fetched_at=now()
  \`, [
    key, name,
    hasValue(thc) ? JSON.stringify(thc) : null,
    hasValue(terpenes) ? JSON.stringify(terpenes) : null,
    hasValue(cbd) ? JSON.stringify(cbd) : null,
    url || null,
    updated && !Number.isNaN(Date.parse(updated)) ? new Date(updated).toISOString() : null
  ]);

  return { hasThc: hasValue(thc), hasTerpenes: hasValue(terpenes) };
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

    // Mark only exact names absent from the complete provider catalog as not_found.
    // They remain visible in the strain directory; no THC or terpene values are invented.
    const unmatched = await pool.query(\`
      UPDATE strain_profile_lookup
      SET status='not_found',
          attempted_at=now(),
          last_error='No exact-name record in the current public StrainAPI catalog.',
          updated_at=now()
      WHERE status='pending' AND NOT (name_key = ANY($1::text[]))
    \`, [providerKeys]);

    const batch = await pool.query(\`
      SELECT name_key,strain_name
      FROM strain_profile_lookup
      WHERE name_key = ANY($1::text[])
        AND (
          status='pending'
          OR (status='error' AND (attempted_at IS NULL OR attempted_at < now() - interval '6 hours'))
          OR (status IN ('not_found','partial') AND (attempted_at IS NULL OR attempted_at < now() - interval '30 days'))
        )
      ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'error' THEN 1 ELSE 2 END, strain_name
      LIMIT $2
    \`, [providerKeys, BATCH_SIZE]);

    let complete = 0, partial = 0, errors = 0;
    for (const row of batch.rows) {
      const item = providerCatalog.get(row.name_key);
      if (!item) continue;

      try {
        const fields = await saveProfile(row.strain_name, row.name_key, item);
        const status = fields.hasThc && fields.hasTerpenes ? 'complete' : 'partial';
        await pool.query(
          'UPDATE strain_profile_lookup SET status=$2,attempted_at=now(),last_error=NULL,updated_at=now() WHERE name_key=$1',
          [row.name_key, status]
        );
        if (status === 'complete') complete++;
        else partial++;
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
    const completeProfiles = await pool.query(\`
      SELECT COUNT(*)::int AS count
      FROM strain_profiles
      WHERE thc IS NOT NULL AND terpenes IS NOT NULL
    \`);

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
