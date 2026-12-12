'use strict';

const fs = require('node:fs');
const path = require('node:path');

const API = 'https://www.strainapi.com/wp-json/strainapi/v1';
const PER_PAGE = 100;
const REQUEST_GAP_MS = 1500;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function normalize(value = '') {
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
  return [];
}
async function fetchPage(page) {
  const url = API + '/strains?per_page=' + PER_PAGE + '&page=' + page;
  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Preroll.org verified strain catalog (+https://preroll.org)'
    },
    signal: AbortSignal.timeout(45000)
  });
  if (!response.ok) throw new Error('StrainAPI page ' + page + ' returned HTTP ' + response.status);
  const payload = await response.json();
  const rows = rowsFrom(payload);
  if (!rows.length) throw new Error('StrainAPI page ' + page + ' returned no recognized records.');
  return {
    rows,
    totalPages: Math.max(1, Number(response.headers.get('x-wp-totalpages')) || 1)
  };
}
function cleanRecord(item) {
  const name = String(item.name || item.display_title || item.title || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  const id = String(item.slug || item.id || '').trim().slice(0, 180);
  if (!name || !id || name.length < 2) return null;
  const typeRaw = String(item.type || '');
  const type = /^(indica|sativa|hybrid)$/i.test(typeRaw)
    ? typeRaw[0].toUpperCase() + typeRaw.slice(1).toLowerCase()
    : 'Unknown';
  const record = {
    id,
    name,
    type,
    source: 'strainapi',
    url: typeof item.url === 'string' && /^https:\/\//i.test(item.url)
      ? item.url
      : API + '/strains/' + encodeURIComponent(id)
  };
  for (const key of ['breeder', 'genetics', 'thc', 'cbd', 'terpenes', 'image', 'excerpt', 'updated_at']) {
    if (item[key] !== undefined && item[key] !== null && item[key] !== '') record[key] = item[key];
  }
  return record;
}

(async () => {
  const startedAt = new Date().toISOString();
  const first = await fetchPage(1);
  const pages = Math.min(50, first.totalPages);
  const provider = new Map();

  for (const item of first.rows) {
    const record = cleanRecord(item);
    if (record) provider.set(normalize(record.name), record);
  }
  for (let page = 2; page <= pages; page++) {
    await sleep(REQUEST_GAP_MS);
    const result = await fetchPage(page);
    for (const item of result.rows) {
      const record = cleanRecord(item);
      if (record) provider.set(normalize(record.name), record);
    }
  }
  if (provider.size < 100) {
    throw new Error('Validation failed: only ' + provider.size + ' verified provider records were received.');
  }

  const catalogPath = path.join(__dirname, '..', 'strains', 'catalog.json');
  const previous = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const strains = Array.isArray(previous.strains) ? previous.strains : [];
  const existingByName = new Map();
  for (const item of strains) {
    const key = normalize(item.name);
    if (key && !existingByName.has(key)) existingByName.set(key, item);
  }

  let added = 0, enriched = 0;
  for (const [key, fresh] of provider) {
    const existing = existingByName.get(key);
    if (existing) {
      const before = JSON.stringify([existing.thc, existing.cbd, existing.terpenes, existing.breeder, existing.genetics]);
      // Preserve existing IDs, names, source attribution and URLs. Add only
      // documented fields from the exact-name public StrainAPI record.
      for (const field of ['thc', 'cbd', 'terpenes', 'breeder', 'genetics', 'image', 'excerpt', 'updated_at']) {
        if ((existing[field] === undefined || existing[field] === null || existing[field] === '') &&
            fresh[field] !== undefined && fresh[field] !== null && fresh[field] !== '') {
          existing[field] = fresh[field];
        }
      }
      if (!existing.profileSource) existing.profileSource = 'StrainAPI';
      if (!existing.profileUrl) existing.profileUrl = fresh.url;
      const after = JSON.stringify([existing.thc, existing.cbd, existing.terpenes, existing.breeder, existing.genetics]);
      if (before !== after) enriched++;
    } else {
      strains.push(fresh);
      existingByName.set(key, fresh);
      added++;
    }
  }

  strains.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  const sources = { ...(previous.sources || {}), strainapi: provider.size };
  const payload = {
    ...previous,
    generatedAt: new Date().toISOString(),
    sources,
    pages: { ...(previous.pages || {}), strainapi: pages },
    failedPages: { ...(previous.failedPages || {}), strainapi: 0 },
    total: strains.length,
    strains
  };

  const temporary = catalogPath + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(payload));
  fs.renameSync(temporary, catalogPath);

  console.log(JSON.stringify({
    event: 'verified_strain_catalog_updated',
    startedAt,
    finishedAt: payload.generatedAt,
    provider: 'StrainAPI',
    verifiedProviderRecords: provider.size,
    added,
    enriched,
    totalCatalogRecords: strains.length,
    previousCatalogPreserved: true,
    blockedScrapersDisabled: ['Leafly', 'Weedmaps']
  }));
})().catch(error => {
  console.error('Verified strain catalog update failed:', error.message);
  process.exit(1);
});
