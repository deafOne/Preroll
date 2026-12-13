'use strict';
const webpush = require('web-push');

module.exports = async function registerMarketFeatures(app, deps) {
  const { pool, auth, rateLimitWrites, cached, getNyLicenses, isActiveRetailLicense, publicDispensaryRecord, safeHttpUrl } = deps;
  if (!pool) {
    console.warn('NY Market Pulse features are running without database persistence.');
    return;
  }

  const vapidPublicKey=process.env.VAPID_PUBLIC_KEY||'';
  const vapidPrivateKey=process.env.VAPID_PRIVATE_KEY||'';
  const pushReady=Boolean(vapidPublicKey&&vapidPrivateKey);
  if(pushReady){try{webpush.setVapidDetails('https://preroll.org',vapidPublicKey,vapidPrivateKey)}catch(e){console.error('Web Push VAPID configuration invalid:',e.message)}}

  await pool.query(`
    CREATE TABLE IF NOT EXISTS market_price_observations (
      id BIGSERIAL PRIMARY KEY,
      product_key CHAR(64) NOT NULL,
      product_name VARCHAR(180) NOT NULL,
      brand VARCHAR(120),
      retailer_name VARCHAR(180) NOT NULL,
      license_number VARCHAR(100),
      address VARCHAR(180),
      city VARCHAR(100),
      weight VARCHAR(40),
      weight_grams NUMERIC(10,3),
      price NUMERIC(10,2) NOT NULL,
      price_per_gram NUMERIC(10,4),
      product_url TEXT,
      provider VARCHAR(40),
      observed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`CREATE TABLE IF NOT EXISTS strain_profiles(name_key TEXT PRIMARY KEY,strain_name VARCHAR(180) NOT NULL,thc JSONB,terpenes JSONB,cbd JSONB,source_url TEXT,source VARCHAR(40) NOT NULL DEFAULT 'StrainAPI',source_updated_at TIMESTAMPTZ,fetched_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_market_price_key_time ON market_price_observations(product_key, observed_at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_market_price_observed ON market_price_observations(observed_at DESC)');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market_price_alerts (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      product_key CHAR(64) NOT NULL,
      product_label VARCHAR(240) NOT NULL,
      target_price NUMERIC(10,2) NOT NULL CHECK (target_price > 0),
      active BOOLEAN NOT NULL DEFAULT true,
      last_notified_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(user_id, product_key)
    )
  `);
  await pool.query(`CREATE TABLE IF NOT EXISTS market_push_subscriptions(id BIGSERIAL PRIMARY KEY,user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,endpoint TEXT NOT NULL UNIQUE,subscription JSONB NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS market_price_alert_events(id BIGSERIAL PRIMARY KEY,alert_id BIGINT NOT NULL REFERENCES market_price_alerts(id) ON DELETE CASCADE,price NUMERIC(10,2) NOT NULL,retailer_name VARCHAR(180),observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),seen_at TIMESTAMPTZ)`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market_pulse_snapshots (
      snapshot_day DATE PRIMARY KEY,
      total_licenses INTEGER NOT NULL,
      active_retail INTEGER NOT NULL,
      pending_or_other_retail INTEGER NOT NULL,
      new_licenses_7d INTEGER NOT NULL DEFAULT 0,
      source_fetched_at TIMESTAMPTZ NOT NULL,
      payload JSONB NOT NULL DEFAULT '{}'::jsonb
    )
  `);
  await pool.query(`
    ALTER TABLE reviews ADD COLUMN IF NOT EXISTS dispensary_license VARCHAR(100);
    ALTER TABLE reviews ADD COLUMN IF NOT EXISTS product_name VARCHAR(180);
    ALTER TABLE reviews ADD COLUMN IF NOT EXISTS purchase_verified BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE reviews ADD COLUMN IF NOT EXISTS verification_note VARCHAR(240)
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_reviews_dispensary ON reviews(dispensary_license, created_at DESC)');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market_widget_events (
      id BIGSERIAL PRIMARY KEY,
      widget VARCHAR(40) NOT NULL,
      origin VARCHAR(240),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  function parseCsv(text){
    const rows=[];let row=[],field='',quoted=false;
    for(let i=0;i<text.length;i++){
      const ch=text[i];
      if(ch==='"'){
        if(quoted&&text[i+1]==='"'){field+='"';i++}else quoted=!quoted;
      }else if(ch===','&&!quoted){row.push(field);field=''}
      else if((ch==='\n'||ch==='\r')&&!quoted){
        if(ch==='\r'&&text[i+1]==='\n')i++;
        row.push(field);field='';
        if(row.some(v=>String(v).length))rows.push(row);
        row=[];
      }else field+=ch;
    }
    if(field.length||row.length){row.push(field);rows.push(row)}
    if(!rows.length)return [];
    const headers=rows.shift().map(v=>String(v||'').trim());
    return rows.map(values=>Object.fromEntries(headers.map((h,i)=>[h,String(values[i]??'').trim()])));
  }
  async function fetchFindWeedNYDirectory(){
    const [response,metaResponse]=await Promise.all([
      fetch('https://findweedny.com/data/dispensaries.csv',{headers:{'Accept':'text/csv','User-Agent':'Preroll.org NY Market Pulse'},signal:AbortSignal.timeout(25000)}),
      fetch('https://findweedny.com/data',{headers:{'Accept':'text/html','User-Agent':'Preroll.org NY Market Pulse'},signal:AbortSignal.timeout(25000)}).catch(()=>null)
    ]);
    if(!response.ok)throw new Error('FindWeedNY directory returned HTTP '+response.status);
    const csv=await response.text();let sourceUpdatedAt=null;
    if(metaResponse?.ok){const page=await metaResponse.text();const match=page.match(/Licensed Dispensaries[\s\S]{0,800}?Updated ([A-Za-z]+ \d{1,2}, \d{4})/i);if(match){const t=Date.parse(match[1]);if(Number.isFinite(t))sourceUpdatedAt=new Date(t).toISOString()}}
    return {rows:parseCsv(csv),sourceUpdatedAt};
  }

  const norm = v => String(v || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();
  const licenseNumber = row => String(row.license_number || row.license_no || row.license_id || '').trim();
  const licenseType = row => String(row.license_type || row.license_category || row.type || '').trim();
  const licenseStatus = row => String(row.license_status || row.status || row.current_status || '').trim();
  const isRetail = row => /adult.?use.*retail|retail.*dispensary|au retail/i.test(licenseType(row));
  const classify = row => {
    const s = licenseStatus(row).toLowerCase();
    const op = String(row.operational_status || row.operating_status || '').toLowerCase();
    if (/non.?operational|not operational|inactive|closed|suspend|revok|cancel|surrender|expired|denied|terminated/.test(op+' '+s)) return 'inactive';
    if (/operational/.test(op)) return 'active';
    if (/active|operational|issued/.test(s)) return 'active';
    if (/pending|provisional|application|conditional/.test(s)) return 'pending';
    return 'status_unconfirmed';
  };
  const grams = value => {
    const s = String(value || '').toLowerCase().replace(/\s/g, '');
    const f = {'1/8oz':3.5,'⅛oz':3.5,'1/4oz':7,'¼oz':7,'1/2oz':14,'½oz':14,'1oz':28,'ounce':28,'1/8':3.5,'1/4':7,'1/2':14};
    if (f[s]) return f[s];
    const g = s.match(/([0-9]*\.?[0-9]+)(g|gram|grams)$/);
    if (g) return Number(g[1]);
    const oz = s.match(/([0-9]*\.?[0-9]+)(oz|ounce|ounces)$/);
    return oz ? Number(oz[1]) * 28.3495 : null;
  };
  const hash = value => require('crypto').createHash('sha256').update(value).digest('hex');

  async function savePrices(products) {
    const rows = (Array.isArray(products) ? products : []).slice(0, 250);
    const normalized = [];
    for (const p of rows) {
      const price=Number(p.price),weightGrams=grams(p.weight);
      if(!p.productName||!p.retailerName||!Number.isFinite(price)||price<=0)continue;
      const key=hash([norm(p.productName),norm(p.brand),String(weightGrams||p.weight||''),norm(p.retailerName),norm(p.licenseNumber)].join('|'));
      const checked=p.checkedAt&&Number.isFinite(Date.parse(p.checkedAt))?new Date(p.checkedAt).toISOString():null;
      normalized.push({product_key:key,product_name:String(p.productName).slice(0,180),brand:String(p.brand||'').slice(0,120),
        retailer_name:String(p.retailerName).slice(0,180),license_number:String(p.licenseNumber||'').slice(0,100),
        address:String(p.address||'').slice(0,180),city:String(p.city||'').slice(0,100),weight:String(p.weight||'').slice(0,40),
        weight_grams:weightGrams,price,price_per_gram:weightGrams?Number((price/weightGrams).toFixed(4)):null,
        product_url:safeHttpUrl(p.productUrl)||null,provider:String(p.menuProvider||'').slice(0,40),observed_at:checked});
    }
    if(!normalized.length)return;
    await pool.query(
      "INSERT INTO market_price_observations (product_key,product_name,brand,retailer_name,license_number,address,city,weight,weight_grams,price,price_per_gram,product_url,provider,observed_at) " +
      "SELECT x.product_key,x.product_name,x.brand,x.retailer_name,x.license_number,x.address,x.city,x.weight,x.weight_grams,x.price,x.price_per_gram,x.product_url,x.provider,COALESCE(x.observed_at,now()) " +
      "FROM jsonb_to_recordset($1::jsonb) AS x(product_key char(64),product_name varchar(180),brand varchar(120),retailer_name varchar(180),license_number varchar(100),address varchar(180),city varchar(100),weight varchar(40),weight_grams numeric,price numeric,price_per_gram numeric,product_url text,provider varchar(40),observed_at timestamptz)",
      [JSON.stringify(normalized)]
    );
    const alerts=await pool.query(
      "SELECT a.id,a.user_id,a.product_label,o.price,o.retailer_name,o.observed_at FROM market_price_alerts a " +
      "JOIN jsonb_to_recordset($1::jsonb) AS o(product_key char(64),price numeric,retailer_name varchar(180),observed_at timestamptz) ON a.product_key=o.product_key " +
      "WHERE a.active=true AND a.target_price>=o.price",
      [JSON.stringify(normalized.map(x=>({product_key:x.product_key,price:x.price,retailer_name:x.retailer_name,observed_at:x.observed_at})))]
    );
    for(const alert of alerts.rows){
      const recent=await pool.query("SELECT 1 FROM market_price_alert_events WHERE alert_id=$1 AND observed_at > now()-interval '24 hours' LIMIT 1",[alert.id]);
      if(recent.rowCount)continue;
      await pool.query('INSERT INTO market_price_alert_events(alert_id,price,retailer_name,observed_at) VALUES($1,$2,$3,COALESCE($4::timestamptz,now()))',[alert.id,alert.price,alert.retailer_name,alert.observed_at]);
      if(pushReady){
        const subs=await pool.query('SELECT id,subscription FROM market_push_subscriptions WHERE user_id=$1',[alert.user_id]);
        for(const sub of subs.rows){
          webpush.sendNotification(sub.subscription,JSON.stringify({title:'Preroll price alert',body:alert.product_label+' is now listed at $'+Number(alert.price).toFixed(2)+' at '+alert.retailer_name,url:'https://preroll.org/market-pulse/?label='+encodeURIComponent(alert.product_label)})).catch(async err=>{
            if(err.statusCode===404||err.statusCode===410)await pool.query('DELETE FROM market_push_subscriptions WHERE id=$1',[sub.id]).catch(()=>{});
            else console.error('Price alert push failed:',err.message);
          });
        }
      }
    }
  }

  // Persist only provider-returned listings; this does not generate or estimate prices.
  const originalJson = app.response.json;
  app.response.json = function patchedJson(body) {
    if (this.req && this.req.method === 'GET' && this.req.path === '/api/market/flower' &&
        body && Array.isArray(body.products) && body.products.length) {
      const response = this;
      const enriched = {...body, products: body.products.map(p => { const g=grams(p.weight); const k=hash([norm(p.productName),norm(p.brand),String(g||p.weight||''),norm(p.retailerName),norm(p.licenseNumber)].join('|')); return {...p,productKey:k,pricePerGram:g?Number((Number(p.price)/g).toFixed(4)):null}; })};
      savePrices(enriched.products).then(() => originalJson.call(response, enriched))
        .catch(err => { console.error('Price-history snapshot write failed:', err.message); originalJson.call(response, enriched); });
      return this;
    }
    return originalJson.call(this, body);
  };

  app.get('/api/ny/license-check', async (req,res) => {
    try {
      const q = norm(String(req.query.q || '').slice(0,140));
      if (!q) return res.status(400).json({error:'Enter a dispensary name, address, or OCM license number.'});
      const data = await cached('nylicenses',10*60*1000,getNyLicenses);
      const records = (data.licenses || []).filter(isRetail).map(row => {
        const rec = publicDispensaryRecord(row);
        return {...rec, classification:classify(row), sourceStatus:licenseStatus(row), matchText:norm([rec.name,rec.address,rec.city,rec.county,rec.licenseNumber].join(' '))};
      });
      const matches = records.filter(r => r.matchText.includes(q) || norm(r.licenseNumber) === q.replace(/ /g,'')).slice(0,30);
      res.setHeader('Cache-Control','no-store');
      res.json({source:data.source,checkedAt:data.fetchedAt,query:q,matchCount:matches.length,
        result:matches.length?'matched':'not_found',
        message:matches.length?'Matched against the current New York OCM retail-license dataset.':'No matching adult-use retail license was found. This is not proof that a business is unlicensed; confirm directly with OCM.',
        dispensaries:matches.map(({matchText,...r})=>r)});
    } catch(e) { res.status(502).json({error:'The current OCM license dataset could not be checked.'}); }
  });

  app.get('/api/market-pulse', async (req,res) => {
    try {
      const data = await cached('nylicenses',10*60*1000,getNyLicenses);
      const retail = (data.licenses || []).filter(isRetail);
      const active = retail.filter(r => classify(r) === 'active');
      const today = new Date().toISOString().slice(0,10);
      const previous = await pool.query('SELECT total_licenses,active_retail,snapshot_day FROM market_pulse_snapshots ORDER BY snapshot_day DESC LIMIT 1');
      let new7 = 0;
      const dated = retail.map(r => {
        const raw = r.license_issue_date || r.issue_date || r.issued_date || r.created_date || r.application_date;
        const t = raw ? Date.parse(raw) : NaN;
        return Number.isFinite(t) ? t : null;
      }).filter(Boolean);
      if (dated.length) new7 = dated.filter(t => t >= Date.now()-7*86400000).length;
      const payload = {source:data.source,sourceFetchedAt:data.fetchedAt,totalRetailLicenses:retail.length,activeRetail:active.length,
        otherStatus:retail.length-active.length,newLicenses7d:new7,previousSnapshot:previous.rows[0]||null,
        methodology:'Counts are calculated from the current OCM/Open Data retail-license feed. New-license count uses published issue/creation dates when present; it is not a confirmed opening count.'};
      await pool.query(`
        INSERT INTO market_pulse_snapshots(snapshot_day,total_licenses,active_retail,pending_or_other_retail,new_licenses_7d,source_fetched_at,payload)
        VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)
        ON CONFLICT(snapshot_day) DO UPDATE SET total_licenses=EXCLUDED.total_licenses,active_retail=EXCLUDED.active_retail,
          pending_or_other_retail=EXCLUDED.pending_or_other_retail,new_licenses_7d=EXCLUDED.new_licenses_7d,
          source_fetched_at=EXCLUDED.source_fetched_at,payload=EXCLUDED.payload
      `,[today,retail.length,active.length,retail.length-active.length,new7,data.fetchedAt,JSON.stringify(payload)]);
      const history = await pool.query('SELECT snapshot_day,total_licenses,active_retail,new_licenses_7d,source_fetched_at FROM market_pulse_snapshots ORDER BY snapshot_day DESC LIMIT 12');
      res.setHeader('Cache-Control','no-store');
      res.json({...payload,history:history.rows.reverse()});
    } catch(e) { console.error('Market Pulse failed:',e.message);res.status(502).json({error:'Current OCM market data is unavailable.'}); }
  });

  app.get('/api/strain-match', async (req,res) => {
    try {
      const requested=String(req.query.terpenes||'').split(',').map(x=>norm(x)).filter(Boolean).slice(0,8);
      const effect=norm(req.query.effect||'');
      if(!requested.length&&!effect)return res.status(400).json({error:'Choose at least one terpene or reported effect.'});
      const records=typeof deps.fetchVerifiedStrainCatalog==='function'
        ? await cached('verified-strain-catalog',6*60*60*1000,deps.fetchVerifiedStrainCatalog)
        : [];
      const matches=(records||[]).map(row=>{
        const profile=row.profile||row;
        const terp=JSON.stringify(profile.terpenes||[]).toLowerCase();
        const effects=JSON.stringify(profile.effects||'').toLowerCase();
        const hits=requested.filter(t=>terp.includes(t));
        const effectMatch=!effect||effects.includes(effect);
        const extras=profile.additionalFields||{};
        const labLinks=Object.entries(extras).filter(([k,v])=>/coa|certificate.of.analysis|lab.report/i.test(k)&&typeof v==='string'&&safeHttpUrl(v)).map(([label,url])=>({label,url:safeHttpUrl(url)}));
        return {strain_name:row.name,thc:profile.thc??null,cbd:profile.cbd??null,terpenes:profile.terpenes||[],effects:profile.effects||null,
          source_url:safeHttpUrl(profile.sourceUrl||row.url),source:row.provider||row.source||'StrainAPI',matchedTerpenes:hits,
          matchScore:requested.length?hits.length/requested.length:0,effectMatch,labLinks,
          coaSearchUrl:'https://checkweedny.com/?q='+encodeURIComponent(row.name||'')};
      }).filter(r=>(requested.length?r.matchedTerpenes.length>0:true)&&r.effectMatch)
        .sort((a,b)=>b.matchScore-a.matchScore).slice(0,50);
      res.json({matches,requestedTerpenes:requested,reportedEffectFilter:effect||null,
        note:'Matches use the connected strain source and its reported strain-level chemistry/effect fields. Source-supplied lab links are displayed only when present; they are not assumed to be lot-specific COAs.'});
    } catch(e) { console.error('Terpene strain matching failed:',e.message);res.status(502).json({error:'The connected strain source is temporarily unavailable.'}); }
  });

  app.get('/api/market/prices/history', async (req,res) => {
    try {
      const key = String(req.query.key || '').trim().slice(0,64);
      if (!/^[a-f0-9]{64}$/.test(key)) return res.status(400).json({error:'A valid product key is required.'});
      const q = await pool.query(`
        SELECT product_name,brand,retailer_name,weight,price,price_per_gram,observed_at,product_url,provider
        FROM market_price_observations WHERE product_key=$1 ORDER BY observed_at DESC LIMIT 180
      `,[key]);
      res.json({history:q.rows.reverse(),observations:q.rowCount});
    } catch(e) { res.status(500).json({error:'Price history could not be loaded.'}); }
  });

  app.get('/api/market/push/public-key', (req,res) => {
    if(!pushReady)return res.status(503).json({error:'Browser push notifications are not configured on this server.'});
    res.setHeader('Cache-Control','public,max-age=3600');
    res.json({publicKey:vapidPublicKey});
  });
  app.post('/api/market/push/subscribe', rateLimitWrites, auth, async (req,res) => {
    if(!pushReady)return res.status(503).json({error:'Browser push notifications are not configured on this server.'});
    try{
      const sub=req.body?.subscription;
      const endpoint=String(sub?.endpoint||'');
      let host='';try{host=new URL(endpoint).hostname.toLowerCase()}catch{}
      const trustedPushHost=/(^|\.)fcm\.googleapis\.com$|(^|\.)push\.services\.mozilla\.com$|(^|\.)web\.push\.apple\.com$|(^|\.)notify\.windows\.com$/i.test(host);
      if(!/^https:\/\//i.test(endpoint)||!trustedPushHost||!sub?.keys?.p256dh||!sub?.keys?.auth)return res.status(400).json({error:'A valid browser push subscription from a supported push service is required.'});
      await pool.query("INSERT INTO market_push_subscriptions(user_id,endpoint,subscription) VALUES($1,$2,$3::jsonb) ON CONFLICT(endpoint) DO UPDATE SET user_id=EXCLUDED.user_id,subscription=EXCLUDED.subscription,updated_at=now()",[req.user.id,endpoint,JSON.stringify(sub)]);
      res.status(201).json({ok:true,delivery:'web push enabled'});
    }catch(e){res.status(500).json({error:'Push subscription could not be saved.'})}
  });
  app.delete('/api/market/push/subscribe', auth, async (req,res) => {
    try{const endpoint=String(req.body?.endpoint||'');await pool.query('DELETE FROM market_push_subscriptions WHERE user_id=$1 AND endpoint=$2',[req.user.id,endpoint]);res.json({ok:true})}
    catch(e){res.status(500).json({error:'Push subscription could not be removed.'})}
  });

  app.get('/api/market/price-alerts', auth, async (req,res) => {
    try {
      const q = await pool.query('SELECT id,product_key,product_label,target_price,active,created_at,last_notified_at FROM market_price_alerts WHERE user_id=$1 ORDER BY created_at DESC',[req.user.id]);
      const events=await pool.query('SELECT e.id,e.alert_id,e.price,e.retailer_name,e.observed_at,e.seen_at,a.product_label FROM market_price_alert_events e JOIN market_price_alerts a ON a.id=e.alert_id WHERE a.user_id=$1 ORDER BY e.observed_at DESC LIMIT 50',[req.user.id]);
      res.json({alerts:q.rows,events:events.rows,delivery:'in-app watchlist only; email and web-push delivery are not configured'});
    } catch(e) { res.status(500).json({error:'Price alerts could not be loaded.'}); }
  });
  app.post('/api/market/price-alerts', rateLimitWrites, auth, async (req,res) => {
    try {
      const key=String(req.body?.productKey||'').trim(), label=String(req.body?.productLabel||'').trim().slice(0,240), target=Number(req.body?.targetPrice);
      if(!/^[a-f0-9]{64}$/.test(key)||!label||!Number.isFinite(target)||target<=0||target>10000) return res.status(400).json({error:'Provide a valid product and target price.'});
      const q=await pool.query(`
        INSERT INTO market_price_alerts(user_id,product_key,product_label,target_price)
        VALUES($1,$2,$3,$4)
        ON CONFLICT(user_id,product_key) DO UPDATE SET product_label=EXCLUDED.product_label,target_price=EXCLUDED.target_price,active=true
        RETURNING id,product_key,product_label,target_price,active,created_at
      `,[req.user.id,key,label,target]);
      res.status(201).json({alert:q.rows[0],delivery:'in-app watchlist only'});
    } catch(e) { res.status(500).json({error:'Price alert could not be saved.'}); }
  });
  app.delete('/api/market/price-alerts/:id', auth, async (req,res) => {
    if(!/^[1-9][0-9]{0,17}$/.test(String(req.params.id))) return res.status(400).json({error:'Invalid alert ID.'});
    try { await pool.query('DELETE FROM market_price_alerts WHERE id=$1 AND user_id=$2',[req.params.id,req.user.id]);res.json({ok:true}); }
    catch(e) { res.status(500).json({error:'Price alert could not be deleted.'}); }
  });

  app.get('/api/community/product-reviews', async (req,res) => {
    try {
      const license=String(req.query.license||'').trim().slice(0,100);
      const product=String(req.query.product||'').trim().slice(0,180);
      const args=[],where=[];
      if(license){args.push(license);where.push('dispensary_license=$'+args.length)}
      if(product){args.push(product);where.push('product_name ILIKE $'+args.length)}
      args.push(Math.min(100,Math.max(1,Number.parseInt(req.query.limit,10)||50)));
      const q=await pool.query(`
        SELECT id,strain,product_name,dispensary_license,'Community member' AS author,text,overall,burn,flavor,value,purchase_verified,created_at
        FROM reviews ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY created_at DESC LIMIT $${args.length}
      `,args);
      res.json({reviews:q.rows,verification:'A verified-purchase label is shown only after a retailer/POS receipt integration confirms the transaction.'});
    } catch(e) { res.status(500).json({error:'Product reviews could not be loaded.'}); }
  });
  app.post('/api/community/product-reviews', rateLimitWrites, auth, async (req,res) => {
    try {
      const license=String(req.body?.licenseNumber||'').trim().slice(0,100);
      const product=String(req.body?.productName||'').trim().slice(0,180);
      const strain=String(req.body?.strain||'').trim().slice(0,80);
      const review=String(req.body?.text||'').trim().slice(0,600);
      const scores=['overall','burn','flavor','value'].map(k=>Number(req.body?.[k]));
      if(!license||!product||!review||scores.some(v=>!Number.isInteger(v)||v<1||v>5)) return res.status(400).json({error:'Select a licensed dispensary, product, review text and four 1–5 scores.'});
      const data=await cached('nylicenses',10*60*1000,getNyLicenses);
      const match=(data.licenses||[]).find(r=>licenseNumber(r).toLowerCase()===license.toLowerCase()&&isActiveRetailLicense(r));
      if(!match) return res.status(400).json({error:'Reviews can only be linked to a currently active OCM adult-use retail license.'});
      const q=await pool.query(`
        INSERT INTO reviews(strain,author,text,overall,burn,flavor,value,dispensary_license,product_name,purchase_verified)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,false)
        RETURNING id,strain,author,text,overall,burn,flavor,value,dispensary_license,product_name,purchase_verified,created_at
      `,[strain,req.user.username,review,...scores,license,product]);
      res.status(201).json({review:q.rows[0],notice:'Review saved as a community review. Purchase is not verified; no verified-purchase badge is applied.'});
    } catch(e) { res.status(500).json({error:'Product review could not be saved.'}); }
  });

  app.get('/api/widgets/dispensaries', async (req,res) => {
    try {
      const data=await cached('nylicenses',10*60*1000,getNyLicenses);
      let geo=new Map(),geoUpdatedAt=null;
      try{
        const dataset=await cached('findweedny-geocoded-directory',24*60*60*1000,fetchFindWeedNYDirectory),rows=dataset.rows||[];
        for(const row of rows){const key=String(row.id||row.licenseNumber||row.license_number||'').trim().toLowerCase();if(key)geo.set(key,row)}
        geoUpdatedAt=dataset.sourceUpdatedAt||'publication date not supplied';
      }catch(e){console.warn('Optional FindWeedNY geocodes unavailable:',e.message)}
      const records=(data.licenses||[]).filter(isActiveRetailLicense).map(row=>{
        const base=publicDispensaryRecord(row),extra=geo.get(String(base.licenseNumber||'').toLowerCase())||{};
        const lat=Number(extra.latitude||extra.lat),lng=Number(extra.longitude||extra.lng||extra.lon);
        return {...base,latitude:Number.isFinite(lat)&&lat!==0?lat:base.latitude,longitude:Number.isFinite(lng)&&lng!==0?lng:base.longitude,
          geocodeAccuracy:extra.geocodeAccuracy||extra.geocode_accuracy||null,
          geocodeSource:extra.latitude||extra.lat?'FindWeedNY / OpenStreetMap':'OCM source'};
      }).filter(x=>x.name&&x.licenseNumber);
      res.setHeader('Access-Control-Allow-Origin','*');
      res.setHeader('Cache-Control','public,max-age=300');
      res.json({source:data.source,updatedAt:data.fetchedAt,geocodeSource:'FindWeedNY open geocoded dataset (CC BY 4.0)',geocodeUpdatedAt:geoUpdatedAt,count:records.length,dispensaries:records.slice(0,500)});
    } catch(e) { res.status(502).json({error:'OCM directory widget data unavailable.'}); }
  });

  app.get('/api/widgets/price-ticker', async (req,res) => {
    try {
      const q=await pool.query(`
        SELECT DISTINCT ON (product_key) product_key,product_name,brand,retailer_name,weight,price,price_per_gram,observed_at,product_url
        FROM market_price_observations ORDER BY product_key,observed_at DESC LIMIT 20
      `);
      res.setHeader('Access-Control-Allow-Origin','*');
      res.setHeader('Cache-Control','public,max-age=120');
      res.json({source:'Observed public retailer menu listings',updatedAt:new Date().toISOString(),products:q.rows});
    } catch(e) { res.status(500).json({error:'Price ticker data unavailable.'}); }
  });

  app.get('/api/market-pulse/weekly', async (req,res) => {
    try {
      const q=await pool.query('SELECT snapshot_day,total_licenses,active_retail,new_licenses_7d,source_fetched_at FROM market_pulse_snapshots ORDER BY snapshot_day DESC LIMIT 7');
      const trend=await pool.query(`SELECT AVG(price_per_gram) FILTER (WHERE observed_at >= now()-interval '7 days') AS current_avg,
        AVG(price_per_gram) FILTER (WHERE observed_at >= now()-interval '14 days' AND observed_at < now()-interval '7 days') AS previous_avg,
        COUNT(*) FILTER (WHERE observed_at >= now()-interval '7 days' AND price_per_gram IS NOT NULL)::int AS current_observations
        FROM market_price_observations`);
      let newOpenings7d=null,openingDataSource=null;
      try{const dataset=await cached('findweedny-geocoded-directory',24*60*60*1000,fetchFindWeedNYDirectory);const rows=dataset.rows||[],updated=dataset.sourceUpdatedAt?Date.parse(dataset.sourceUpdatedAt):NaN;if(Number.isFinite(updated)&&Date.now()-updated<=7*86400000){const dates=rows.map(r=>Date.parse(r.retailDateOpenedToPublic||r.retail_date_opened_to_public||r.openedDate||r.opened_date||'')).filter(Number.isFinite);newOpenings7d=dates.filter(t=>t>=Date.now()-7*86400000).length;openingDataSource='FindWeedNY published retail opening dates · dataset updated '+new Date(updated).toLocaleDateString()}else{openingDataSource=Number.isFinite(updated)?'FindWeedNY dataset last updated '+new Date(updated).toLocaleDateString()+'; too old for a current 7-day count':'FindWeedNY publication date unavailable; no 7-day opening count shown'}}catch(e){console.warn('Opening-date feed unavailable:',e.message)}
      const t=trend.rows[0]||{};
      const current=t.current_avg===null?null:Number(t.current_avg),previous=t.previous_avg===null?null:Number(t.previous_avg);
      const priceChangePct=current!==null&&previous!==null&&previous>0?Number(((current-previous)/previous*100).toFixed(2)):null;
      res.json({title:'NY Market Pulse',generatedAt:new Date().toISOString(),source:'New York State OCM / Open Data',snapshots:q.rows.reverse(),
        priceTrend:{currentAveragePerGram:current,previousAveragePerGram:previous,changePercent:priceChangePct,currentObservations:Number(t.current_observations||0)},
        newOpenings7d,openingDataSource,
        note:'A weekly report requires seven days of daily snapshots. Price movement compares observed price-per-gram records across the latest and preceding seven-day windows. New openings are counted only from published retail opening dates when present; license issuance is reported separately and is not treated as an opening.'});
    } catch(e) { res.status(500).json({error:'Weekly report unavailable.'}); }
  });

  console.log('Preroll NY Market Pulse, license checker, price-history and community endpoints registered.');
};
        }
      }
    }
  }

  // Persist only provider-returned listings; this does not generate or estimate prices.
  const originalJson = app.response.json;
  app.response.json = function patchedJson(body) {
    if (this.req && this.req.method === 'GET' && this.req.path === '/api/market/flower' &&
        body && Array.isArray(body.products) && body.products.length) {
      const response = this;
      const enriched = {...body, products: body.products.map(p => { const g=grams(p.weight); const k=hash([norm(p.productName),norm(p.brand),String(g||p.weight||''),norm(p.retailerName),norm(p.licenseNumber)].join('|')); return {...p,productKey:k,pricePerGram:g?Number((Number(p.price)/g).toFixed(4)):null}; })};
      savePrices(enriched.products).then(() => originalJson.call(response, enriched))
        .catch(err => { console.error('Price-history snapshot write failed:', err.message); originalJson.call(response, enriched); });
      return this;
    }
    return originalJson.call(this, body);
  };

  app.get('/api/ny/license-check', async (req,res) => {
    try {
      const q = norm(String(req.query.q || '').slice(0,140));
      if (!q) return res.status(400).json({error:'Enter a dispensary name, address, or OCM license number.'});
      const data = await cached('nylicenses',10*60*1000,getNyLicenses);
      const records = (data.licenses || []).filter(isRetail).map(row => {
        const rec = publicDispensaryRecord(row);
        return {...rec, classification:classify(row), sourceStatus:licenseStatus(row), matchText:norm([rec.name,rec.address,rec.city,rec.county,rec.licenseNumber].join(' '))};
      });
      const matches = records.filter(r => r.matchText.includes(q) || norm(r.licenseNumber) === q.replace(/ /g,'')).slice(0,30);
      res.setHeader('Cache-Control','no-store');
      res.json({source:data.source,checkedAt:data.fetchedAt,query:q,matchCount:matches.length,
        result:matches.length?'matched':'not_found',
        message:matches.length?'Matched against the current New York OCM retail-license dataset.':'No matching adult-use retail license was found. This is not proof that a business is unlicensed; confirm directly with OCM.',
        dispensaries:matches.map(({matchText,...r})=>r)});
    } catch(e) { res.status(502).json({error:'The current OCM license dataset could not be checked.'}); }
  });

  app.get('/api/market-pulse', async (req,res) => {
    try {
      const data = await cached('nylicenses',10*60*1000,getNyLicenses);
      const retail = (data.licenses || []).filter(isRetail);
      const active = retail.filter(r => classify(r) === 'active');
      const today = new Date().toISOString().slice(0,10);
      const previous = await pool.query('SELECT total_licenses,active_retail,snapshot_day FROM market_pulse_snapshots ORDER BY snapshot_day DESC LIMIT 1');
      let new7 = 0;
      const dated = retail.map(r => {
        const raw = r.license_issue_date || r.issue_date || r.issued_date || r.created_date || r.application_date;
        const t = raw ? Date.parse(raw) : NaN;
        return Number.isFinite(t) ? t : null;
      }).filter(Boolean);
      if (dated.length) new7 = dated.filter(t => t >= Date.now()-7*86400000).length;
      const payload = {source:data.source,sourceFetchedAt:data.fetchedAt,totalRetailLicenses:retail.length,activeRetail:active.length,
        otherStatus:retail.length-active.length,newLicenses7d:new7,previousSnapshot:previous.rows[0]||null,
        methodology:'Counts are calculated from the current OCM/Open Data retail-license feed. New-license count uses published issue/creation dates when present; it is not a confirmed opening count.'};
      await pool.query(`
        INSERT INTO market_pulse_snapshots(snapshot_day,total_licenses,active_retail,pending_or_other_retail,new_licenses_7d,source_fetched_at,payload)
        VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)
        ON CONFLICT(snapshot_day) DO UPDATE SET total_licenses=EXCLUDED.total_licenses,active_retail=EXCLUDED.active_retail,
          pending_or_other_retail=EXCLUDED.pending_or_other_retail,new_licenses_7d=EXCLUDED.new_licenses_7d,
          source_fetched_at=EXCLUDED.source_fetched_at,payload=EXCLUDED.payload
      `,[today,retail.length,active.length,retail.length-active.length,new7,data.fetchedAt,JSON.stringify(payload)]);
      const history = await pool.query('SELECT snapshot_day,total_licenses,active_retail,new_licenses_7d,source_fetched_at FROM market_pulse_snapshots ORDER BY snapshot_day DESC LIMIT 12');
      res.setHeader('Cache-Control','no-store');
      res.json({...payload,history:history.rows.reverse()});
    } catch(e) { console.error('Market Pulse failed:',e.message);res.status(502).json({error:'Current OCM market data is unavailable.'}); }
  });

  app.get('/api/strain-match', async (req,res) => {
    try {
      const requested=String(req.query.terpenes||'').split(',').map(x=>norm(x)).filter(Boolean).slice(0,8);
      const effect=norm(req.query.effect||'');
      if(!requested.length&&!effect)return res.status(400).json({error:'Choose at least one terpene or reported effect.'});
      const records=typeof deps.fetchVerifiedStrainCatalog==='function'
        ? await cached('verified-strain-catalog',6*60*60*1000,deps.fetchVerifiedStrainCatalog)
        : [];
      const matches=(records||[]).map(row=>{
        const profile=row.profile||row;
        const terp=JSON.stringify(profile.terpenes||[]).toLowerCase();
        const effects=JSON.stringify(profile.effects||'').toLowerCase();
        const hits=requested.filter(t=>terp.includes(t));
        const effectMatch=!effect||effects.includes(effect);
        const extras=profile.additionalFields||{};
        const labLinks=Object.entries(extras).filter(([k,v])=>/coa|certificate.of.analysis|lab.report/i.test(k)&&typeof v==='string'&&safeHttpUrl(v)).map(([label,url])=>({label,url:safeHttpUrl(url)}));
        return {strain_name:row.name,thc:profile.thc??null,cbd:profile.cbd??null,terpenes:profile.terpenes||[],effects:profile.effects||null,
          source_url:safeHttpUrl(profile.sourceUrl||row.url),source:row.provider||row.source||'StrainAPI',matchedTerpenes:hits,
          matchScore:requested.length?hits.length/requested.length:0,effectMatch,labLinks};
      }).filter(r=>(requested.length?r.matchedTerpenes.length>0:true)&&r.effectMatch)
        .sort((a,b)=>b.matchScore-a.matchScore).slice(0,50);
      res.json({matches,requestedTerpenes:requested,reportedEffectFilter:effect||null,
        note:'Matches use the connected strain source and its reported strain-level chemistry/effect fields. Source-supplied lab links are displayed only when present; they are not assumed to be lot-specific COAs.'});
    } catch(e) { console.error('Terpene strain matching failed:',e.message);res.status(502).json({error:'The connected strain source is temporarily unavailable.'}); }
  });

  app.get('/api/market/prices/history', async (req,res) => {
    try {
      const key = String(req.query.key || '').trim().slice(0,64);
      if (!/^[a-f0-9]{64}$/.test(key)) return res.status(400).json({error:'A valid product key is required.'});
      const q = await pool.query(`
        SELECT product_name,brand,retailer_name,weight,price,price_per_gram,observed_at,product_url,provider
        FROM market_price_observations WHERE product_key=$1 ORDER BY observed_at DESC LIMIT 180
      `,[key]);
      res.json({history:q.rows.reverse(),observations:q.rowCount});
    } catch(e) { res.status(500).json({error:'Price history could not be loaded.'}); }
  });

  app.get('/api/market/price-alerts', auth, async (req,res) => {
    try {
      const q = await pool.query('SELECT id,product_key,product_label,target_price,active,created_at,last_notified_at FROM market_price_alerts WHERE user_id=$1 ORDER BY created_at DESC',[req.user.id]);
      const events=await pool.query('SELECT e.id,e.alert_id,e.price,e.retailer_name,e.observed_at,e.seen_at,a.product_label FROM market_price_alert_events e JOIN market_price_alerts a ON a.id=e.alert_id WHERE a.user_id=$1 ORDER BY e.observed_at DESC LIMIT 50',[req.user.id]);
      res.json({alerts:q.rows,events:events.rows,delivery:'in-app watchlist only; email and web-push delivery are not configured'});
    } catch(e) { res.status(500).json({error:'Price alerts could not be loaded.'}); }
  });
  app.post('/api/market/price-alerts', rateLimitWrites, auth, async (req,res) => {
    try {
      const key=String(req.body?.productKey||'').trim(), label=String(req.body?.productLabel||'').trim().slice(0,240), target=Number(req.body?.targetPrice);
      if(!/^[a-f0-9]{64}$/.test(key)||!label||!Number.isFinite(target)||target<=0||target>10000) return res.status(400).json({error:'Provide a valid product and target price.'});
      const q=await pool.query(`
        INSERT INTO market_price_alerts(user_id,product_key,product_label,target_price)
        VALUES($1,$2,$3,$4)
        ON CONFLICT(user_id,product_key) DO UPDATE SET product_label=EXCLUDED.product_label,target_price=EXCLUDED.target_price,active=true
        RETURNING id,product_key,product_label,target_price,active,created_at
      `,[req.user.id,key,label,target]);
      res.status(201).json({alert:q.rows[0],delivery:'in-app watchlist only'});
    } catch(e) { res.status(500).json({error:'Price alert could not be saved.'}); }
  });
  app.delete('/api/market/price-alerts/:id', auth, async (req,res) => {
    if(!/^[1-9][0-9]{0,17}$/.test(String(req.params.id))) return res.status(400).json({error:'Invalid alert ID.'});
    try { await pool.query('DELETE FROM market_price_alerts WHERE id=$1 AND user_id=$2',[req.params.id,req.user.id]);res.json({ok:true}); }
    catch(e) { res.status(500).json({error:'Price alert could not be deleted.'}); }
  });

  app.get('/api/community/product-reviews', async (req,res) => {
    try {
      const license=String(req.query.license||'').trim().slice(0,100);
      const product=String(req.query.product||'').trim().slice(0,180);
      const args=[],where=[];
      if(license){args.push(license);where.push('dispensary_license=$'+args.length)}
      if(product){args.push(product);where.push('product_name ILIKE $'+args.length)}
      args.push(Math.min(100,Math.max(1,Number.parseInt(req.query.limit,10)||50)));
      const q=await pool.query(`
        SELECT id,strain,product_name,dispensary_license,'Community member' AS author,text,overall,burn,flavor,value,purchase_verified,created_at
        FROM reviews ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY created_at DESC LIMIT $${args.length}
      `,args);
      res.json({reviews:q.rows,verification:'A verified-purchase label is shown only after a retailer/POS receipt integration confirms the transaction.'});
    } catch(e) { res.status(500).json({error:'Product reviews could not be loaded.'}); }
  });
  app.post('/api/community/product-reviews', rateLimitWrites, auth, async (req,res) => {
    try {
      const license=String(req.body?.licenseNumber||'').trim().slice(0,100);
      const product=String(req.body?.productName||'').trim().slice(0,180);
      const strain=String(req.body?.strain||'').trim().slice(0,80);
      const review=String(req.body?.text||'').trim().slice(0,600);
      const scores=['overall','burn','flavor','value'].map(k=>Number(req.body?.[k]));
      if(!license||!product||!review||scores.some(v=>!Number.isInteger(v)||v<1||v>5)) return res.status(400).json({error:'Select a licensed dispensary, product, review text and four 1–5 scores.'});
      const data=await cached('nylicenses',10*60*1000,getNyLicenses);
      const match=(data.licenses||[]).find(r=>licenseNumber(r).toLowerCase()===license.toLowerCase()&&isActiveRetailLicense(r));
      if(!match) return res.status(400).json({error:'Reviews can only be linked to a currently active OCM adult-use retail license.'});
      const q=await pool.query(`
        INSERT INTO reviews(strain,author,text,overall,burn,flavor,value,dispensary_license,product_name,purchase_verified)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,false)
        RETURNING id,strain,author,text,overall,burn,flavor,value,dispensary_license,product_name,purchase_verified,created_at
      `,[strain,req.user.username,review,...scores,license,product]);
      res.status(201).json({review:q.rows[0],notice:'Review saved as a community review. Purchase is not verified; no verified-purchase badge is applied.'});
    } catch(e) { res.status(500).json({error:'Product review could not be saved.'}); }
  });

  app.get('/api/widgets/dispensaries', async (req,res) => {
    try {
      const data=await cached('nylicenses',10*60*1000,getNyLicenses);
      const records=(data.licenses||[]).filter(isActiveRetailLicense).map(publicDispensaryRecord).filter(x=>x.name&&x.licenseNumber);
      res.setHeader('Access-Control-Allow-Origin','*');
      res.setHeader('Cache-Control','public,max-age=300');
      res.json({source:data.source,updatedAt:data.fetchedAt,count:records.length,dispensaries:records.slice(0,500)});
    } catch(e) { res.status(502).json({error:'OCM directory widget data unavailable.'}); }
  });

  app.get('/api/widgets/price-ticker', async (req,res) => {
    try {
      const q=await pool.query(`
        SELECT DISTINCT ON (product_key) product_key,product_name,brand,retailer_name,weight,price,price_per_gram,observed_at,product_url
        FROM market_price_observations ORDER BY product_key,observed_at DESC LIMIT 20
      `);
      res.setHeader('Access-Control-Allow-Origin','*');
      res.setHeader('Cache-Control','public,max-age=120');
      res.json({source:'Observed public retailer menu listings',updatedAt:new Date().toISOString(),products:q.rows});
    } catch(e) { res.status(500).json({error:'Price ticker data unavailable.'}); }
  });

  app.get('/api/market-pulse/weekly', async (req,res) => {
    try {
      const q=await pool.query('SELECT snapshot_day,total_licenses,active_retail,new_licenses_7d,source_fetched_at FROM market_pulse_snapshots ORDER BY snapshot_day DESC LIMIT 7');
      const trend=await pool.query(`SELECT AVG(price_per_gram) FILTER (WHERE observed_at >= now()-interval '7 days') AS current_avg,
        AVG(price_per_gram) FILTER (WHERE observed_at >= now()-interval '14 days' AND observed_at < now()-interval '7 days') AS previous_avg,
        COUNT(*) FILTER (WHERE observed_at >= now()-interval '7 days' AND price_per_gram IS NOT NULL)::int AS current_observations
        FROM market_price_observations`);
      const t=trend.rows[0]||{};
      const current=t.current_avg===null?null:Number(t.current_avg),previous=t.previous_avg===null?null:Number(t.previous_avg);
      const priceChangePct=current!==null&&previous!==null&&previous>0?Number(((current-previous)/previous*100).toFixed(2)):null;
      res.json({title:'NY Market Pulse',generatedAt:new Date().toISOString(),source:'New York State OCM / Open Data',snapshots:q.rows.reverse(),
        priceTrend:{currentAveragePerGram:current,previousAveragePerGram:previous,changePercent:priceChangePct,currentObservations:Number(t.current_observations||0)},
        note:'A weekly report requires seven days of daily snapshots. Price movement compares observed price-per-gram records across the latest and preceding seven-day windows. Openings are not inferred from license issuance alone.'});
    } catch(e) { res.status(500).json({error:'Weekly report unavailable.'}); }
  });

  console.log('Preroll NY Market Pulse, license checker, price-history and community endpoints registered.');
};
