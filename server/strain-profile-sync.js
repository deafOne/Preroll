'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for strain profile sync.');
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Respect the database connection string's TLS settings; never disable certificate checks here.
  max: 5,
  idleTimeoutMillis: 30000,
  statement_timeout: 10000,
  query_timeout: 15000,
  connectionTimeoutMillis: 15000
});

const API = 'https://www.strainapi.com/wp-json/strainapi/v1';
const REQUEST_GAP_MS = 10_000;
const BATCH_SIZE = Math.max(1, Math.min(100, Number(process.env.STRAIN_PROFILE_BATCH_SIZE) || 40));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let lastRequestAt = Date.now();

function normalizeName(value = '') {
  return String(value).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();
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
    try { const url = new URL(String(raw)); if (url.protocol === 'https:' || url.protocol === 'http:') return url.href; } catch {}
  }
  return item && item.slug ? 'https://www.strainapi.com/' + encodeURIComponent(item.slug) + '/' : '';
}
async function fetchJson(url) {
  const wait = Math.max(0, lastRequestAt + REQUEST_GAP_MS - Date.now());
  if (wait) await sleep(wait);
  lastRequestAt = Date.now();
  console.log('[strain-profile-rate-limit] ' + new Date(lastRequestAt).toISOString() + ' ' + url);
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'Preroll.org strain profile catalog (+https://preroll.org)' },
    signal: AbortSignal.timeout(20000)
  });
  if (response.status === 403 || response.status === 406) {
    const error = new Error('Source denied automated access (HTTP ' + response.status + ').');
    error.permanent = true;
    throw error;
  }
  if (response.status === 429) {
    const retry = Number(response.headers.get('retry-after'));
    await sleep(Number.isFinite(retry) && retry > 0 ? Math.min(retry * 1000, 120000) : 60000);
    const error = new Error('Source rate limited the request (HTTP 429).');
    error.permanent = true;
    throw error;
  }
  if (!response.ok) throw new Error('StrainAPI returned HTTP ' + response.status);
  return response.json();
}
async function ensureTables() {
  await pool.query(`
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
  await pool.query("CREATE INDEX IF NOT EXISTS idx_strain_profile_lookup_status ON strain_profile_lookup(status, attempted_at)");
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
  try {
    const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    for (const item of Array.isArray(catalog.strains) ? catalog.strains : []) {
      const name = String(item.name || '').trim();
      const key = normalizeName(name);
      if (key && name && !names.has(key)) names.set(key, name);
    }
  } catch (error) {
    console.warn('Static strain catalog could not be loaded for profile queue:', error.message);
  }
  const entries = [...names.entries()];
  for (let offset = 0; offset < entries.length; offset += 200) {
    const batch = entries.slice(offset, offset + 200);
    const values = [];
    const params = [];
    for (const [key, name] of batch) {
      const n = params.length;
      params.push(key, name);
      values.push('($' + (n + 1) + ',$' + (n + 2) + ')');
    }
    await pool.query(
      'INSERT INTO strain_profile_lookup(name_key,strain_name) VALUES ' + values.join(',') +
      ' ON CONFLICT(name_key) DO NOTHING',
      params
    );
  }
  console.log('[strain-profile] queue contains ' + entries.length + ' unique exact-name strain records.');
}
async function saveProfile(name, key, item) {
  const thc = first(item, ['thc', 'thc_content', 'thc_range', 'total_thc', 'thc_percent', 'thc_percentage']);
  const terpenes = first(item, ['terpenes', 'dominant_terpenes', 'primary_terpenes', 'terpene_profile', 'terpeneProfile']);
  const cbd = first(item, ['cbd', 'cbd_content', 'cbd_range', 'total_cbd']);
  const url = sourceUrl(item);
  const updated = first(item, ['updated_at', 'modified', 'date_modified']);
  await pool.query(`
    INSERT INTO strain_profiles(name_key,strain_name,thc,terpenes,cbd,source_url,source,source_updated_at,fetched_at)
    VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,'StrainAPI',$7,now())
    ON CONFLICT(name_key) DO UPDATE SET
      strain_name=EXCLUDED.strain_name,
      thc=COALESCE(EXCLUDED.thc,strain_profiles.thc),
      terpenes=COALESCE(EXCLUDED.terpenes,strain_profiles.terpenes),
      cbd=COALESCE(EXCLUDED.cbd,strain_profiles.cbd),
      source_url=COALESCE(EXCLUDED.source_url,strain_profiles.source_url),
      source_updated_at=COALESCE(EXCLUDED.source_updated_at,strain_profiles.source_updated_at),
      fetched_at=now()
  `, [
    key, name,
    hasValue(thc) ? JSON.stringify(thc) : null,
    hasValue(terpenes) ? JSON.stringify(terpenes) : null,
    hasValue(cbd) ? JSON.stringify(cbd) : null,
    url || null,
    updated && !Number.isNaN(Date.parse(updated)) ? new Date(updated).toISOString() : null
  ]);
  return { hasThc: hasValue(thc), hasTerpenes: hasValue(terpenes) };
}
async function processOne(row) {
  const key = row.name_key;
  const name = row.strain_name;
  try {
    const search = await fetchJson(API + '/search?q=' + encodeURIComponent(name));
    const match = rowsFrom(search).find(item => normalizeName(item.name || item.display_title || item.title) === key);
    if (!match || !match.slug) {
      await pool.query(
        "UPDATE strain_profile_lookup SET status='not_found',attempted_at=now(),last_error=NULL,updated_at=now() WHERE name_key=$1",
        [key]
      );
      return 'not_found';
    }
    const full = await fetchJson(API + '/strains/' + encodeURIComponent(match.slug));
    if (normalizeName(full.name || full.display_title || full.title) !== key) {
      await pool.query(
        "UPDATE strain_profile_lookup SET status='not_found',attempted_at=now(),last_error='Provider detail name did not exactly match catalog name.',updated_at=now() WHERE name_key=$1",
        [key]
      );
      return 'not_found';
    }
    const fields = await saveProfile(name, key, full);
    const status = fields.hasThc && fields.hasTerpenes ? 'complete' : 'partial';
    await pool.query(
      'UPDATE strain_profile_lookup SET status=$2,attempted_at=now(),last_error=NULL,updated_at=now() WHERE name_key=$1',
      [key, status]
    );
    return status;
  } catch (error) {
    await pool.query(
      "UPDATE strain_profile_lookup SET status='error',attempted_at=now(),last_error=$2,updated_at=now() WHERE name_key=$1",
      [key, String(error.message || error).slice(0, 500)]
    );
    console.warn('[strain-profile] ' + name + ': ' + error.message);
    if (error.permanent) throw error;
    return 'error';
  }
}
(async () => {
  let locked = false;
  try {
    await ensureTables();
    const lock = (await pool.query('SELECT pg_try_advisory_lock(81723452) AS locked')).rows[0].locked;
    if (!lock) {
      console.log('[strain-profile] Another profile sync is already running; exiting.');
      return;
    }
    locked = true;
    await pool.query("UPDATE strain_profile_lookup SET status='pending' WHERE status='processing'");
    await seedQueue();
    const batch = await pool.query(`
      SELECT name_key,strain_name FROM strain_profile_lookup
      WHERE status='pending'
         OR (status='error' AND (attempted_at IS NULL OR attempted_at < now() - interval '6 hours'))
         OR (status IN ('not_found','partial') AND (attempted_at IS NULL OR attempted_at < now() - interval '30 days'))
      ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'error' THEN 1 ELSE 2 END, strain_name
      LIMIT $1
    `, [BATCH_SIZE]);
    let complete = 0, partial = 0, notFound = 0, errors = 0;
    for (const row of batch.rows) {
      await pool.query("UPDATE strain_profile_lookup SET status='processing',updated_at=now() WHERE name_key=$1", [row.name_key]);
      try {
        const result = await processOne(row);
        if (result === 'complete') complete++;
        else if (result === 'partial') partial++;
        else if (result === 'not_found') notFound++;
        else errors++;
      } catch (error) {
        errors++;
        if (error.permanent) {
          console.error('[strain-profile] Pausing this run after upstream access restriction:', error.message);
          break;
        }
      }
    }
    const progress = await pool.query(`
      SELECT status,COUNT(*)::int AS count FROM strain_profile_lookup GROUP BY status ORDER BY status
    `);
    const total = await pool.query('SELECT COUNT(*)::int AS count FROM strain_profile_lookup');
    const completeProfiles = await pool.query(`
      SELECT COUNT(*)::int AS count FROM strain_profiles
      WHERE thc IS NOT NULL AND terpenes IS NOT NULL
    `);
    console.log(JSON.stringify({
      queueTotal: total.rows[0].count,
      completeProfiles: completeProfiles.rows[0].count,
      processedThisRun: batch.rows.length,
      thisRun: { complete, partial, notFound, errors },
      progress: progress.rows
    }));
  } catch (error) {
    console.error('[strain-profile] Sync failed:', error);
    process.exitCode = 1;
  } finally {
    if (locked) {
      try { await pool.query('SELECT pg_advisory_unlock(81723452)'); } catch {}
    }
    await pool.end();
  }
})();
