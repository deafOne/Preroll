'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for strain catalog sync.');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 30000,
  statement_timeout: 10000,
  query_timeout: 15000,
  connectionTimeoutMillis: 15000
});

async function ensureTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS strains (
      id BIGSERIAL PRIMARY KEY,
      slug VARCHAR(180) NOT NULL,
      name VARCHAR(180) NOT NULL,
      type VARCHAR(20) NOT NULL DEFAULT 'Unknown',
      source VARCHAR(20) NOT NULL,
      source_page INTEGER,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(slug, source)
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_strains_name ON strains(name)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_strains_source ON strains(source)');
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
}

function cleanName(value, slug = '') {
  let name = String(value || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/\{[^{}]*\}/g, ' ')
    .replace(/(?:^|\s)@font-face[\s\S]*$/i, ' ')
    .replace(/\b(?:font-family|font-face|src|font-weight|font-style)\s*:[^;]+;?/gi, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 180);

  if (!name || /@font-face|font-family\s*:|url\s*\(|\.woff2?\b|\{[^}]*\}/i.test(name) || name.length < 2) {
    name = String(slug || '').split(/[-_]+/).filter(Boolean)
      .map(part => part.length <= 3 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1))
      .join(' ').slice(0, 180);
  }
  if (!name || /^(all strains|strains|learn more)$/i.test(name)) return '';
  return name;
}

async function syncStaticCatalog() {
  const file = path.join(__dirname, '..', 'strains', 'catalog.json');
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  const items = Array.isArray(payload.strains) ? payload.strains : [];
  const rows = new Map();

  for (const item of items) {
    const slug = String(item.id || item.slug || '').trim().slice(0, 180);
    const name = cleanName(item.name, slug);
    if (!slug || !name) continue;

    const rawType = String(item.type || '');
    const type = /^(indica|sativa|hybrid)$/i.test(rawType)
      ? rawType[0].toUpperCase() + rawType.slice(1).toLowerCase()
      : 'Unknown';
    const source = String(item.source || 'catalog')
      .toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20) || 'catalog';

    rows.set(source + ':' + slug, { slug, name, type, source });
  }

  if (!rows.size) throw new Error('Static strain catalog is empty or contains no valid strain names.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const entries = [...rows.values()];
    const batchSize = 500;
    for (let offset = 0; offset < entries.length; offset += batchSize) {
      const batch = entries.slice(offset, offset + batchSize);
      const params = [];
      const values = [];
      for (const row of batch) {
        const n = params.length;
        params.push(row.slug, row.name, row.type, row.source);
        values.push('($' + (n + 1) + ',$' + (n + 2) + ',$' + (n + 3) + ',$' + (n + 4) + ',now())');
      }
      await client.query(
        'INSERT INTO strains(slug,name,type,source,updated_at) VALUES ' + values.join(',') +
        ' ON CONFLICT(slug,source) DO UPDATE SET name=EXCLUDED.name,type=EXCLUDED.type,updated_at=now()',
        params
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  console.log(JSON.stringify({
    event: 'static_catalog_synced',
    records: rows.size,
    source: 'repository strains/catalog.json',
    externalScraping: 'disabled: Leafly and Weedmaps reject automated requests; no access controls are bypassed'
  }));
  return rows.size;
}

async function createCatalogBackup() {
  const existing = await pool.query('SELECT COUNT(*)::int AS count FROM strain_catalog_backup');
  if (existing.rows[0].count > 0) {
    console.log('Existing permanent strain catalog backup preserved:', existing.rows[0].count);
    return existing.rows[0].count;
  }

  const result = await pool.query(`
    INSERT INTO strain_catalog_backup
      (original_id, slug, name, type, source, source_page, original_updated_at)
    SELECT id, slug, name, type, source, source_page, updated_at
    FROM strains
    ORDER BY id
  `);
  console.log('Created permanent strain catalog backup:', result.rowCount);
  return result.rowCount;
}

(async () => {
  let locked = false;
  try {
    await ensureTables();
    const lock = (await pool.query('SELECT pg_try_advisory_lock(81723451) AS locked')).rows[0].locked;
    if (!lock) {
      console.log('Another strain catalog sync is already running; exiting cleanly.');
      return;
    }
    locked = true;

    const synced = await syncStaticCatalog();
    await createCatalogBackup();
    const counts = await pool.query(
      'SELECT source, COUNT(*)::int AS count FROM strains GROUP BY source ORDER BY source'
    );
    const total = await pool.query('SELECT COUNT(*)::int AS count FROM strains');

    console.log(JSON.stringify({
      event: 'strain_catalog_sync_complete',
      syncedFromRepository: synced,
      databaseTotal: total.rows[0].count,
      sourceCounts: counts.rows
    }));
  } catch (error) {
    console.error('Strain catalog sync failed:', error.message);
    process.exitCode = 1;
  } finally {
    if (locked) {
      try { await pool.query('SELECT pg_advisory_unlock(81723451)'); } catch {}
    }
    await pool.end();
  }
})();
