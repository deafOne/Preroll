'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required');

const pool = new Pool({
  connectionString: DATABASE_URL,
  // Respect the database connection string's TLS settings; never disable certificate checks here.
  max: 5,
  idleTimeoutMillis: 30000,
  statement_timeout: 10000,
  query_timeout: 15000,
  connectionTimeoutMillis: 15000
});
const SOURCES = [
  { name: 'leafly', base: 'https://www.leafly.com/strains?page=', fallbackPages: 517 },
  { name: 'weedmaps', base: 'https://weedmaps.com/strains?page=', fallbackPages: 657 }
];
const MIN_SCRAPED_ROWS = 100;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function stripHtml(v = '') {
  return v.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
}
function cleanStrainName(value,slug='') {
  let name=String(value||'').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,' ')
    .replace(/<[^>]+>/g,' ').replace(/&nbsp;|&#160;/gi,' ')
    .replace(/&amp;/gi,'&').replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'")
    .replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/\{[^{}]*\}/g,' ')
    .replace(/(?:^|\s)@font-face[\s\S]*$/i,' ')
    .replace(/\b(?:font-family|font-face|src|font-weight|font-style)\s*:[^;]+;?/gi,' ')
    .replace(/\s+/g,' ').trim().slice(0,180);
  if(!name||/@font-face|font-family\s*:|url\s*\(|\.woff2?\b|\{[^}]*\}/i.test(name)){
    name=String(slug||'').split(/[-_]+/).filter(Boolean).map(x=>x.length<=3?x.toUpperCase():x[0].toUpperCase()+x.slice(1)).join(' ').slice(0,180);
  }
  return name;
}
function parsePage(html, source, page) {
  const out = new Map(), re = /<a[^>]+href=["'](?:https?:\/\/[^"']+)?\/strains\/([^"'?#/]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const slug = m[1], text = cleanStrainName(stripHtml(m[2]),m[1]);
    if (!text || text.length > 160 || /^(strains|learn more|indica|sativa|hybrid)$/i.test(text)) continue;
    const before = stripHtml(html.slice(Math.max(0, m.index - 700), m.index)).toLowerCase();
    const tm = before.match(/\b(indica|sativa|hybrid)\b/);
    const type = tm ? tm[1][0].toUpperCase() + tm[1].slice(1) : 'Unknown';
    const name = cleanStrainName(text.replace(/^(indica|sativa|hybrid)\s+/i, '').replace(/\s+aka.*$/i, '').trim(),slug);
    if (name.length < 2) continue;
    out.set(slug, { slug, name, type, source, source_page: page });
  }
  return [...out.values()];
}
// One upstream request at a time, with a hard minimum 10-second gap
// shared across Leafly and Weedmaps for the lifetime of this run.
const MIN_REQUEST_GAP_MS = 10_000;
let lastRequestStartedAt = 0;
async function fetchPage(url) {
  const waitMs = Math.max(0, lastRequestStartedAt + MIN_REQUEST_GAP_MS - Date.now());
  if (waitMs) await sleep(waitMs);
  lastRequestStartedAt = Date.now();
  console.log('[rate-limit] requesting ' + url + ' at ' + new Date(lastRequestStartedAt).toISOString());
  const r = await fetch(url, {
    headers: {
      'User-Agent': 'Preroll.org strain catalog importer/1.2 (+https://preroll.org)',
      'Accept': 'text/html,application/xhtml+xml'
    },
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) throw new Error(r.status + ' ' + r.statusText);
  return r.text();
}
function discoverPages(html, fallback) {
  const nums = [...html.matchAll(/[?&]page=(\d+)/gi)].map(m => Number(m[1])).filter(Number.isFinite);
  return Math.max(fallback, ...nums, 1);
}
async function createCatalogBackup() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS strain_catalog_backup (
      backup_id BIGSERIAL PRIMARY KEY,
      original_id BIGINT,
      slug VARCHAR(180) NOT NULL,
      name VARCHAR(180) NOT NULL,
      type VARCHAR(20) NOT NULL DEFAULT 'Unknown',
      source VARCHAR(20) NOT NULL,
      source_page INTEGER,
      original_updated_at TIMESTAMPTZ,
      backed_up_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  const existing = await pool.query('SELECT COUNT(*)::int AS count FROM strain_catalog_backup');
  if (existing.rows[0].count > 0) {
    console.log('Strain catalog backup already exists:', existing.rows[0].count, 'records; preserving original snapshot.');
    return existing.rows[0].count;
  }
  const result = await pool.query(`
    INSERT INTO strain_catalog_backup
      (original_id, slug, name, type, source, source_page, original_updated_at)
    SELECT id, slug, name, type, source, source_page, updated_at
    FROM strains
    ORDER BY id
  `);
  console.log('Created permanent strain catalog backup:', result.rowCount, 'records.');
  return result.rowCount;
}
async function ensureTable() {
  await pool.query('CREATE TABLE IF NOT EXISTS strains(' +
    'id BIGSERIAL PRIMARY KEY, slug VARCHAR(180) NOT NULL, name VARCHAR(180) NOT NULL,' +
    "type VARCHAR(20) NOT NULL DEFAULT 'Unknown', source VARCHAR(20) NOT NULL," +
    'source_page INTEGER, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),' +
    'UNIQUE(slug,source))');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_strains_name ON strains(name)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_strains_source ON strains(source)');
}
async function save(rows) {
  if (!rows.length) return 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const r of rows) {
      await client.query('INSERT INTO strains(slug,name,type,source,source_page,updated_at) ' +
        'VALUES($1,$2,$3,$4,$5,now()) ON CONFLICT(slug,source) DO UPDATE SET ' +
        'name=EXCLUDED.name,type=EXCLUDED.type,source_page=EXCLUDED.source_page,updated_at=now()',
        [r.slug, r.name, r.type || 'Unknown', r.source, r.source_page || null]);
    }
    await client.query('COMMIT');
    return rows.length;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
async function runSource(source) {
  const first = await fetchPage(source.base + '1');
  const pages = Math.min(discoverPages(first, source.fallbackPages), 60);
  console.log('[' + source.name + '] scanning ' + pages + ' pages (safety cap 60; one request every 10 seconds)');
  const all = new Map();
  for (const row of parsePage(first, source.name, 1)) all.set(row.slug, row);
  // Sequential requests are intentional. fetchPage enforces the 10-second
  // minimum globally, so there is no parallel scraping or burst traffic.
  for (let page = 2; page <= pages; page++) {
    try {
      const rows = parsePage(await fetchPage(source.base + page), source.name, page);
      for (const row of rows) all.set(row.slug, row);
      console.log('[' + source.name + '] page ' + page + '/' + pages + ': ' + rows.length + ' records');
    } catch (e) {
      console.warn('[' + source.name + '] page ' + page + ' skipped: ' + e.message);
    }
  }
  const rows = [...all.values()];
  if (rows.length) await save(rows);
  console.log('[' + source.name + '] scraped and upserted ' + rows.length + ' distinct records');
  return rows.length;
}
async function syncStaticCatalog() {
  const file = path.join(__dirname, '..', 'strains', 'catalog.json');
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  const strains = Array.isArray(payload.strains) ? payload.strains : [];
  const rows = [];
  for (const item of strains) {
    const name = cleanStrainName(item.name,item.id||item.slug);
    const slug = String(item.id || item.slug || '').trim().slice(0, 180);
    if (!name || !slug) continue;
    let source = String(item.source || 'catalog').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20);
    if (!source) source = 'catalog';
    const rawType = String(item.type || '');
    const type = /^(indica|sativa|hybrid)$/i.test(rawType) ? rawType[0].toUpperCase() + rawType.slice(1).toLowerCase() : 'Unknown';
    rows.push({ slug, name, type, source, source_page: null });
  }
  if (rows.length) await save(rows);
  console.log('Static catalog fallback synced to database:', rows.length, 'records from', file);
  return rows.length;
}
(async () => {
  let locked = false;
  try {
    await ensureTable();
    const lock = (await pool.query('SELECT pg_try_advisory_lock(81723451) AS locked')).rows[0].locked;
    if (!lock) {
      console.log('Another strain sync is already running; exiting.');
      return;
    }
    locked = true;
    let scraped = 0;
    for (const source of SOURCES) {
      try {
        scraped += await runSource(source);
      } catch (e) {
        console.warn('[' + source.name + '] scrape unavailable:', e.message);
      }
    }
    if (scraped < MIN_SCRAPED_ROWS) {
      console.warn('Live scrape returned only ' + scraped + ' records; syncing known catalog instead of leaving the database stale.');
      await syncStaticCatalog();
    }
    await createCatalogBackup();
    const q = await pool.query('SELECT source,COUNT(*)::int AS count FROM strains GROUP BY source ORDER BY source');
    console.log('Strain catalog sync complete:', q.rows);
  } catch (e) {
    console.error('Strain catalog sync failed:', e);
    process.exitCode = 1;
  } finally {
    if (locked) {
      try { await pool.query('SELECT pg_advisory_unlock(81723451)'); } catch {}
    }
    await pool.end();
  }
})();
