const express=require('express');
const cors=require('cors');
const bcrypt=require('bcryptjs');
const crypto=require('crypto');
const {Pool}=require('pg');
const cookieParser=require('cookie-parser');
const {spawn}=require('child_process');
const registerMarketFeatures=require('./market-features');
const registerTerpenstein=require('./terpenstein-engine');

// Per-process abuse controls. Use a shared edge limiter when running multiple instances.
const requestHits=new Map();
function rateLimitWindow(req,res,next,{key='api',windowMs=60*1000,max=120,message='Too many requests. Please slow down.'}={}){
 const now=Date.now(),id=(req.ip||'unknown')+'|'+key;
 let item=requestHits.get(id);
 if(!item||now-item.start>=windowMs){
  if(!item&&requestHits.size>=10000)requestHits.delete(requestHits.keys().next().value);
  item={start:now,count:0};requestHits.set(id,item);
 }
 item.count++;
 if(item.count>max)return res.status(429).set('Retry-After',String(Math.max(1,Math.ceil((item.start+windowMs-now)/1000)))).json({error:message});
 next();
}
const rateLimitApi=(req,res,next)=>rateLimitWindow(req,res,next,{key:'api',max:180});
const rateLimitAuth=(req,res,next)=>rateLimitWindow(req,res,next,{key:'auth:'+req.path,windowMs:15*60*1000,max:12,message:'Too many authentication attempts. Please try again later.'});
const rateLimitWrites=(req,res,next)=>rateLimitWindow(req,res,next,{key:'write',max:30});
const rateLimitProfile=(req,res,next)=>rateLimitWindow(req,res,next,{key:'profile-lookup',windowMs:60*1000,max:8,message:'Too many profile lookups. Please wait before trying again.'});
const rateLimitAsk=(req,res,next)=>rateLimitWindow(req,res,next,{key:'terpenstein-ask',windowMs:60*1000,max:12,message:'Dr. Terpenstein is receiving many questions. Please wait a moment.'});
const rateLimitFeedback=(req,res,next)=>rateLimitWindow(req,res,next,{key:'terpenstein-feedback',windowMs:60*60*1000,max:20,message:'Feedback limit reached. Please try again later.'});
setInterval(()=>{const cutoff=Date.now()-30*60*1000;for(const [k,v] of requestHits)if(v.start<cutoff)requestHits.delete(k);if(requestHits.size>10000){const oldest=[...requestHits.entries()].sort((a,b)=>a[1].start-b[1].start).slice(0,requestHits.size-8000);for(const [k] of oldest)requestHits.delete(k)}},5*60*1000).unref();

const app=express();
app.set('trust proxy',1); // Render terminates TLS at one trusted proxy hop.
app.disable('x-powered-by');
const PORT=process.env.PORT||3000;
const ORIGINS=new Set((process.env.ALLOWED_ORIGIN||'https://preroll.org').split(',').map(x=>x.trim()).filter(Boolean));
const DATABASE_URL=process.env.DATABASE_URL;
const CANNMENUS_API_TOKEN=String(process.env.CANNMENUS_API_TOKEN||'').trim();
const APISH_API_KEY=String(process.env.APISH_API_KEY||'').trim();

if(!DATABASE_URL) console.warn('DATABASE_URL is not configured; strain catalog will use its live-source fallback.');

let pool=DATABASE_URL?new Pool({
 connectionString:DATABASE_URL,
 max:10,
 idleTimeoutMillis:30000,
 connectionTimeoutMillis:5000,
 statement_timeout:10000,
 query_timeout:15000
}):null;

app.use((req,res,next)=>{
 res.setHeader('X-Content-Type-Options','nosniff');
 res.setHeader('Referrer-Policy','strict-origin-when-cross-origin');
 res.setHeader('X-Frame-Options','DENY');
 res.setHeader('Permissions-Policy',"camera=(),microphone=(),geolocation=(self)");
 res.setHeader('Cross-Origin-Resource-Policy','same-site');
 res.setHeader('Cache-Control','no-store');
 if(req.secure||req.get('x-forwarded-proto')==='https')res.setHeader('Strict-Transport-Security','max-age=31536000; includeSubDomains');
 next();
});
app.use(cors({origin(origin,callback){if(!origin||ORIGINS.has(origin))return callback(null,true);return callback(null,false);},credentials:true,methods:['GET','POST','OPTIONS'],allowedHeaders:['Content-Type']}));
app.use((req,res,next)=>{if(['POST','PUT','PATCH','DELETE'].includes(req.method)){const origin=req.get('origin');if(!origin||!ORIGINS.has(origin))return res.status(403).json({error:'Origin not allowed'});}next();});
app.use('/api',rateLimitApi);
app.use(express.json({limit:'32kb',strict:true}));
app.use(cookieParser());

const cookie={httpOnly:true,secure:true,sameSite:'none',path:'/',maxAge:7*24*60*60*1000};
const publicUser=u=>({id:u.id,username:u.username,email:u.email});


const cache=new Map();
function cached(key,ttl,value){
 const now=Date.now(),hit=cache.get(key);
 if(hit&&hit.expires>now)return hit.value;
 if(hit)cache.delete(key);
 if(cache.size>=1000){
  for(const [entry,item] of cache)if(item.expires<=now)cache.delete(entry);
  if(cache.size>=1000)cache.delete(cache.keys().next().value);
 }
 const pending=Promise.resolve().then(value);
 cache.set(key,{expires:now+ttl,value:pending});
 pending.catch(()=>cache.delete(key));
 return pending;
}
async function fetchText(url){
 const r=await fetch(url,{headers:{'User-Agent':'Preroll.org/1.0 (+https://preroll.org)','Accept':'application/rss+xml,application/atom+xml,application/xml,text/xml;q=0.9,*/*;q=0.5'},signal:AbortSignal.timeout(12000)});
 if(!r.ok)throw new Error('Upstream returned '+r.status);
 const length=Number(r.headers.get('content-length')||0);
 if(length>2*1024*1024)throw new Error('Upstream feed exceeded the size limit');
 const body=await r.text();
 if(body.length>2*1024*1024)throw new Error('Upstream feed exceeded the size limit');
 return body;
}
async function fetchJson(url,options={}){
 const {timeoutMs=15000,...fetchOptions}=options;
 const r=await fetch(url,{signal:AbortSignal.timeout(timeoutMs),...fetchOptions,headers:{Accept:'application/json',...(fetchOptions.headers||{})}});
 if(!r.ok){
  const detail=(await r.text()).slice(0,400).replace(/[\\r\\n]+/g,' ');
  throw new Error('Upstream '+new URL(url).hostname+' returned HTTP '+r.status+(detail?' — '+detail:''));
 }
 const length=Number(r.headers.get('content-length')||0);
 if(length>12*1024*1024)throw new Error('Upstream response exceeded the size limit');
 const body=await r.text();
 if(body.length>12*1024*1024)throw new Error('Upstream response exceeded the size limit');
 return JSON.parse(body);
}

const apiShLocalUsage=new Map();
function currentUtcMonth(){const d=new Date();return new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),1)).toISOString().slice(0,10)}
async function reserveApiShCredit(){
 const month=currentUtcMonth();
 if(pool){
  const q=await pool.query("INSERT INTO market_provider_credit_usage(provider,month_start,credits_used) VALUES('api.sh',$1,1) ON CONFLICT(provider,month_start) DO UPDATE SET credits_used=market_provider_credit_usage.credits_used+1,updated_at=now() WHERE market_provider_credit_usage.credits_used<900 RETURNING credits_used",[month]);
  if(!q.rowCount){const e=new Error('Preroll monthly free-provider safety budget reached');e.code='MENU_PROVIDER_BUDGET_REACHED';throw e}
  return {month,creditsUsed:q.rows[0].credits_used};
 }
 const used=apiShLocalUsage.get(month)||0;
 if(used>=900){const e=new Error('Preroll monthly free-provider safety budget reached');e.code='MENU_PROVIDER_BUDGET_REACHED';throw e}
 apiShLocalUsage.set(month,used+1);return {month,creditsUsed:used+1};
}
async function releaseApiShCredit(month){
 if(pool)await pool.query("UPDATE market_provider_credit_usage SET credits_used=GREATEST(0,credits_used-1),updated_at=now() WHERE provider='api.sh' AND month_start=$1",[month]).catch(()=>{});
 else apiShLocalUsage.set(month,Math.max(0,(apiShLocalUsage.get(month)||1)-1));
}
async function fetchApiShJson(url,options={}){
 const reservation=await reserveApiShCredit();
 try{
  const {timeoutMs=120000,...fetchOptions}=options;
  const response=await fetch(url,{signal:AbortSignal.timeout(timeoutMs),...fetchOptions,headers:{Accept:'application/json',...(fetchOptions.headers||{})}});
  const body=await response.text();
  let data={};try{data=body?JSON.parse(body):{}}catch{}
  if(!response.ok){
   if(response.status!==404)await releaseApiShCredit(reservation.month);
   const detail=String(data.error||body||'').slice(0,300).replace(/[\\r\\n]+/g,' ');
   const e=new Error('API.SH returned HTTP '+response.status+(detail?' — '+detail:''));e.status=response.status;
   if(response.status===401||response.status===403)e.code='MENU_PROVIDER_AUTH_FAILED';
   else if(response.status===402)e.code='MENU_PROVIDER_CREDITS_EXHAUSTED';
   else if(response.status===429||response.status===503)e.code='MENU_PROVIDER_THROTTLED';
   throw e;
  }
  // API.SH documents these two Dutchie read endpoints at one credit per request.
  // Reserve exactly one credit before each upstream request; the 100-credit buffer remains untouched.
  return data;
 }catch(error){
  // Unknown network outcomes remain reserved: this avoids exceeding the free credit cap if the upstream completed the call before the connection failed.
  throw error;
 }
}
async function saveProviderMenuSnapshot(key,payload){
 if(!pool)return;
 await pool.query("INSERT INTO market_provider_menu_cache(cache_key,payload,fetched_at) VALUES($1,$2::jsonb,COALESCE(NULLIF($3,'')::timestamptz,now())) ON CONFLICT(cache_key) DO UPDATE SET payload=EXCLUDED.payload,fetched_at=EXCLUDED.fetched_at",[key,JSON.stringify(payload),payload.fetched_at||payload.fetchedAt||new Date().toISOString()]);
}
async function readProviderMenuSnapshot(key){
 if(!pool)return null;
 const q=await pool.query('SELECT payload,fetched_at FROM market_provider_menu_cache WHERE cache_key=$1',[key]);
 return q.rowCount?{payload:q.rows[0].payload,fetchedAt:q.rows[0].fetched_at}:null;
}
async function saveMenuSnapshot(key,payload){
 if(!pool)return;
 await pool.query("INSERT INTO market_menu_cache(cache_key,payload,fetched_at) VALUES($1,$2::jsonb,COALESCE(NULLIF($3,'')::timestamptz,now())) ON CONFLICT(cache_key) DO UPDATE SET payload=EXCLUDED.payload,fetched_at=EXCLUDED.fetched_at",[key,JSON.stringify(payload),payload.checkedAt||payload.fetchedAt||new Date().toISOString()]);
}
async function readMenuSnapshot(key){
 if(!pool)return null;
 const q=await pool.query('SELECT payload,fetched_at FROM market_menu_cache WHERE cache_key=$1',[key]);
 return q.rowCount?{payload:q.rows[0].payload,fetchedAt:q.rows[0].fetched_at}:null;
}
async function apiShBudgetStatus(){
 if(!pool)return {creditsUsed:apiShLocalUsage.get(currentUtcMonth())||0,monthlySafetyCap:900};
 const q=await pool.query("SELECT credits_used FROM market_provider_credit_usage WHERE provider='api.sh' AND month_start=$1",[currentUtcMonth()]);
 return {creditsUsed:Number(q.rows[0]?.credits_used||0),monthlySafetyCap:900};
}

function xmlText(v=''){return v.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1').replace(/<[^>]+>/g,' ').replace(/&#(x[0-9a-f]+|\d+);/gi,(_,n)=>{const code=n.toLowerCase().startsWith('x')?parseInt(n.slice(1),16):parseInt(n,10);return Number.isFinite(code)?String.fromCodePoint(code):''}).replace(/&(amp|quot|apos|lt|gt|nbsp);/gi,(_,n)=>({amp:'&',quot:'"',apos:"'",lt:'<',gt:'>',nbsp:' '}[n.toLowerCase()]||'')).replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim()}
async function parseRssFeed(url,source){
 const xml=await fetchText(url),items=[],blocks=xml.match(/<(item|entry)\b[\s\S]*?<\/\1>/gi)||[];
 for(const block of blocks.slice(0,30)){
  const title=xmlText((block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)||[])[1]||'');
  const description=xmlText((block.match(/<(description|summary|content:encoded)[^>]*>([\s\S]*?)<\/\1>/i)||[])[2]||'').slice(0,500);
  const linkTags=block.match(/<link\b[^>]*>/gi)||[];
  let urlValue='';
  for(const tag of linkTags){
   const href=(tag.match(/\bhref=["']([^"']+)["']/i)||[])[1];
   const rel=(tag.match(/\brel=["']([^"']+)["']/i)||[])[1]||'alternate';
   if((rel==='alternate'||!rel)&&href){urlValue=href.trim();break}
  }
  if(!urlValue)urlValue=((block.match(/<link[^>]*>([\s\S]*?)<\/link>/i)||[])[1]||'').trim();
  const date=((block.match(/<(pubDate|published|updated|dc:date|date)[^>]*>([\s\S]*?)<\/\1>/i)||[])[2]||'').trim();
  const parsedDate=date?new Date(date):null;
  const publishedAt=parsedDate&&!Number.isNaN(parsedDate.getTime())?parsedDate.toISOString():null;
  if(title&&urlValue&&publishedAt)items.push({source,title,description,url:urlValue,publishedAt,image:''});
 }
 return items;
}
let lastGoodNews=null;
async function getCannabisNews(){
 const feeds=[
  {url:'https://www.marijuanamoment.net/feed/',source:'Marijuana Moment',focus:'Policy & legislation',tier:'Independent reporting'},
  {url:'https://cannabiswire.com/feed/',source:'Cannabis Wire',focus:'Policy & regulation',tier:'Specialist newsroom'},
  {url:'https://cannabisindustryjournal.com/feed/',source:'Cannabis Industry Journal',focus:'Operations & technology',tier:'Trade publication'},
  {url:'https://mjbizdaily.com/feed/',source:'MJBizDaily',focus:'Business & markets',tier:'Industry newsroom'},
  {url:'https://cannabis.ny.gov/news.xml',source:'New York Office of Cannabis Management',focus:'Official New York notices',tier:'Primary government source'},
  {url:'https://cannabisbusinesstimes.com/rss',source:'Cannabis Business Times',focus:'Cultivation & licensed business',tier:'Trade publication'},
  {url:'https://ganjapreneur.com/feed/',source:'Ganjapreneur',focus:'Business & policy',tier:'Cannabis business journal'},
  {url:'https://hempindustrydaily.com/feed/',source:'Hemp Industry Daily',focus:'Hemp & cannabinoid regulation',tier:'Industry newsroom'},
  {url:'https://blog.norml.org/feed/',source:'NORML',focus:'Law reform & legal updates',tier:'Policy organization'},
  {url:'https://cannabisnow.com/feed/',source:'Cannabis Now',focus:'Culture & industry',tier:'Cannabis publication'}
 ];
 const results=await Promise.allSettled(feeds.map(feed=>parseRssFeed(feed.url,feed.source)));
 const now=Date.now(),maxAge=30*24*60*60*1000,seen=new Set();
 const articles=results.flatMap(r=>r.status==='fulfilled'?r.value:[]).filter(a=>{
  let parsed;try{parsed=new URL(a.url)}catch{return false}
  const feed=feeds.find(item=>item.source===a.source);
  const host=new URL(feed.url).hostname;
  const age=now-Date.parse(a.publishedAt);
  if(parsed.protocol!=='https:'||!(parsed.hostname===host||parsed.hostname.endsWith('.'+host)))return false;
  if(!Number.isFinite(age)||age < -24*60*60*1000||age>maxAge)return false;
  if(a.title.length<8||/^(read more|click here|latest news)$/i.test(a.title))return false;
  const key=a.url.replace(/\/$/,'').toLowerCase();
  const titleKey=a.title.toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
  if(seen.has(key)||seen.has(titleKey))return false;
  seen.add(key);seen.add(titleKey);return true;
 }).sort((a,b)=>Date.parse(b.publishedAt)-Date.parse(a.publishedAt)).slice(0,18);
 if(articles.length){
  const publishers=feeds.map((feed,index)=>({name:feed.source,focus:feed.focus,tier:feed.tier,url:new URL(feed.url).origin,live:results[index].status==='fulfilled',storyCount:articles.filter(a=>a.source===feed.source).length}));
  lastGoodNews={provider:'Verified publisher RSS feeds',configured:true,requiresSignup:false,updatedAt:new Date().toISOString(),stale:false,feedCount:publishers.filter(p=>p.live).length,publishers,articles};
  return lastGoodNews;
 }
 if(lastGoodNews){
  const stillCurrent=lastGoodNews.articles.filter(a=>now-Date.parse(a.publishedAt)<=maxAge);
  if(stillCurrent.length)return {...lastGoodNews,articles:stillCurrent,publishers:lastGoodNews.publishers.map(p=>({...p,live:false})),stale:true,warning:'Live publishers could not be reached; showing the last verified feed snapshot.'};
 }
 throw new Error('No recent, dated articles were returned by the configured publishers');
}
async function getNyLicenses(){
 const url='https://data.ny.gov/resource/jskf-tt3q.json?$limit=50000';
 const rows=await fetchJson(url);
 const pick=(row,names)=>names.map(k=>row[k]).find(v=>v!==undefined&&v!==null&&String(v).trim()!=='')||'';
 const statusKey=row=>String(pick(row,['license_status','status','current_status'])).toLowerCase();
 const typeKey=row=>String(pick(row,['license_type','license_category','type'])).toLowerCase();
 const active=rows.filter(row=>isActiveRetailLicense(row));
 const adultUseRetail=rows.filter(row=>/adult.?use retail|retail dispensary|au retail/.test(typeKey(row)));
 return {provider:'New York State Open Data / OCM',source:'https://data.ny.gov/Economic-Development/Current-OCM-Licenses/jskf-tt3q/about_data',fetchedAt:new Date().toISOString(),count:rows.length,activeCount:active.length,adultUseRetailCount:adultUseRetail.length,licenses:rows};
}

async function init(){
 if(!pool)return;
 try{
 await pool.query(`CREATE TABLE IF NOT EXISTS users(
  id UUID PRIMARY KEY, username VARCHAR(24) UNIQUE NOT NULL, email VARCHAR(254) UNIQUE NOT NULL,
  password_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
 await pool.query(`CREATE TABLE IF NOT EXISTS sessions(
  id UUID PRIMARY KEY, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL, expires_at TIMESTAMPTZ NOT NULL
 )`);
 await pool.query(`CREATE TABLE IF NOT EXISTS posts(
  id BIGSERIAL PRIMARY KEY, title VARCHAR(90) NOT NULL, category VARCHAR(40) NOT NULL,
  body VARCHAR(1000) NOT NULL, author VARCHAR(24) NOT NULL, likes INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
 await pool.query(`CREATE TABLE IF NOT EXISTS strains( id BIGSERIAL PRIMARY KEY, slug VARCHAR(180) NOT NULL, name VARCHAR(180) NOT NULL, type VARCHAR(20) NOT NULL DEFAULT 'Unknown', source VARCHAR(20) NOT NULL, source_page INTEGER, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(slug,source) )`);
 await pool.query("CREATE TABLE IF NOT EXISTS market_provider_credit_usage(provider VARCHAR(40) NOT NULL,month_start DATE NOT NULL,credits_used INTEGER NOT NULL DEFAULT 0 CHECK(credits_used>=0),updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),PRIMARY KEY(provider,month_start))");
 await pool.query("CREATE TABLE IF NOT EXISTS market_provider_menu_cache(cache_key VARCHAR(180) PRIMARY KEY,payload JSONB NOT NULL,fetched_at TIMESTAMPTZ NOT NULL DEFAULT now())");
 await pool.query("CREATE TABLE IF NOT EXISTS market_menu_cache(cache_key VARCHAR(180) PRIMARY KEY,payload JSONB NOT NULL,fetched_at TIMESTAMPTZ NOT NULL DEFAULT now())");
 await pool.query('CREATE INDEX IF NOT EXISTS idx_strains_name ON strains(name)');
 await pool.query('CREATE INDEX IF NOT EXISTS idx_strains_source ON strains(source)');
 await pool.query(`CREATE TABLE IF NOT EXISTS reviews(
  id BIGSERIAL PRIMARY KEY, strain VARCHAR(80) NOT NULL, author VARCHAR(24) NOT NULL,
  text VARCHAR(600) NOT NULL, overall SMALLINT NOT NULL, burn SMALLINT NOT NULL,
  flavor SMALLINT NOT NULL, value SMALLINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
 await pool.query(`CREATE TABLE IF NOT EXISTS strain_catalog_backup (
  backup_id BIGSERIAL PRIMARY KEY,
  original_id BIGINT,
  slug VARCHAR(180) NOT NULL,
  name VARCHAR(180) NOT NULL,
  type VARCHAR(20) NOT NULL DEFAULT 'Unknown',
  source VARCHAR(20) NOT NULL,
  source_page INTEGER,
  original_updated_at TIMESTAMPTZ,
  backed_up_at TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
 await pool.query(`CREATE TABLE IF NOT EXISTS media_network_inquiries(
  id BIGSERIAL PRIMARY KEY,
  business_name VARCHAR(120) NOT NULL,
  contact_name VARCHAR(90) NOT NULL,
  email VARCHAR(180) NOT NULL,
  website VARCHAR(240),
  business_type VARCHAR(100) NOT NULL,
  interest VARCHAR(100) NOT NULL,
  market VARCHAR(140),
  message VARCHAR(1200),
  status VARCHAR(24) NOT NULL DEFAULT 'new',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
 await pool.query('CREATE INDEX IF NOT EXISTS idx_media_inquiries_created ON media_network_inquiries(created_at DESC)');
 await pool.query(`CREATE TABLE IF NOT EXISTS dispensary_claims(
  id BIGSERIAL PRIMARY KEY,
  license_number VARCHAR(100) NOT NULL,
  business_name VARCHAR(180) NOT NULL,
  contact_name VARCHAR(90) NOT NULL,
  email VARCHAR(180) NOT NULL,
  website VARCHAR(240),
  message VARCHAR(1200),
  status VARCHAR(24) NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(license_number,email)
 )`);
 await pool.query('CREATE INDEX IF NOT EXISTS idx_dispensary_claims_status ON dispensary_claims(status,created_at DESC)');
 await pool.query(`CREATE TABLE IF NOT EXISTS cannabis_anonymous_tags(
  id BIGSERIAL PRIMARY KEY,
  message VARCHAR(240) NOT NULL,
  color VARCHAR(24) NOT NULL DEFAULT 'moss',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
 await pool.query('CREATE INDEX IF NOT EXISTS idx_cannabis_anonymous_tags_created ON cannabis_anonymous_tags(created_at DESC)');
 await pool.query("ALTER TABLE cannabis_anonymous_tags ADD COLUMN IF NOT EXISTS strokes JSONB NOT NULL DEFAULT '[]'::jsonb");
 if(process.env.CLEAR_CANNABIS_ANONYMOUS_WALL_ONCE==='true'){
  const cleared=await pool.query('TRUNCATE TABLE cannabis_anonymous_tags RESTART IDENTITY');
  console.log('Cannabis Anonymous wall cleared by authorized one-time request:',cleared.command);
 }
 const backupCount = (await pool.query('SELECT COUNT(*)::int AS count FROM strain_catalog_backup')).rows[0].count;
 if (backupCount === 0) {
  const backupResult = await pool.query(`
   INSERT INTO strain_catalog_backup
    (original_id,slug,name,type,source,source_page,original_updated_at)
   SELECT id,slug,name,type,source,source_page,updated_at FROM strains ORDER BY id
  `);
  console.log('Created permanent strain catalog backup:',backupResult.rowCount,'records');
 } else {
  console.log('Existing strain catalog backup preserved:',backupCount,'records');
 }

 }catch(err){
  console.error('Database initialization failed; continuing in degraded mode:',err.message);
  try{await pool.end()}catch{}
  pool=null;
 }
}

function hashToken(t){return crypto.createHash('sha256').update(t).digest('hex')}
function newToken(){return crypto.randomBytes(32).toString('base64url')}
async function createSession(userId,res){
 const raw=newToken(), expires=new Date(Date.now()+7*86400000);
 await pool.query('DELETE FROM sessions WHERE user_id=$1 OR expires_at<now()',[userId]);
 await pool.query('INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,$4)',[crypto.randomUUID(),userId,hashToken(raw),expires]);
 res.cookie('pr_session',raw,cookie);
}
async function auth(req,res,next){
 if(!pool)return res.status(503).json({error:'Database is not connected yet. Please try again after the production database binding is applied.'});
 try{
  const raw=req.cookies?.pr_session;
  if(!raw)return res.status(401).json({error:'Login required'});
  const q=await pool.query('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()',[hashToken(raw)]);
  if(!q.rowCount)return res.status(401).json({error:'Login required'});
  req.user=q.rows[0];next();
 }catch(e){next(e)}
}

function cleanStrainName(value,slug=''){
 let name=String(value||'').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,' ')
  .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,' ')
  .replace(/<[^>]*>/g,' ')
  .replace(/&nbsp;|&#160;/gi,' ').replace(/&amp;/gi,'&').replace(/&quot;/gi,'"')
  .replace(/&#39;|&apos;/gi,"'").replace(/&lt;/gi,'<').replace(/&gt;/gi,'>')
  .replace(/&#(x[0-9a-f]+|\d+);/gi,(_,n)=>{const code=n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):parseInt(n,10);return Number.isFinite(code)&&code>0&&code<=0x10ffff?String.fromCodePoint(code):' '})
  .replace(/\{[^{}]*\}/g,' ').replace(/(?:^|\s)@font-face[\s\S]*$/i,' ')
  .replace(/\b(?:font-family|font-face|src|font-weight|font-style)\s*:[^;]+;?/gi,' ')
  .replace(/\s+/g,' ').trim().slice(0,180);
 const looksLikeCss=/@font-face|font-family\s*:|url\s*\(|\.woff2?\b|\{[^}]*\}|(?:^|\s)(?:body|html|\.\w+|#\w+)\s*\{/i.test(name);
 if(!name||looksLikeCss||name.length<2)return slugToStrainName(slug);
 return name;
}
function slugToStrainName(slug=''){
 const value=String(slug||'').replace(/\.(?:html?|json)$/i,'').trim();
 if(!value||/@|\{|\}|\.woff|font-family/i.test(value))return '';
 return value.split(/[-_]+/).filter(Boolean).map(part=>part.length<=3?part.toUpperCase():part[0].toUpperCase()+part.slice(1)).join(' ').slice(0,180);
}
function readStaticStrainCatalog(q,limit){
 const fs=require('fs'),path=require('path');
 try{
  const data=JSON.parse(fs.readFileSync(path.join(__dirname,'..','strains','catalog.json'),'utf8'));
  let rows=(Array.isArray(data.strains)?data.strains:[]).map(x=>({...x,name:cleanStrainName(x.name,x.id||x.slug)})).filter(x=>x.name);
  if(q)rows=rows.filter(x=>String(x.name||'').toLowerCase().includes(q)||String(x.id||'').toLowerCase().includes(q));
  return {strains:rows.slice(0,limit),total:rows.length,limit,sources:['leafly','weedmaps'],mode:'static-fallback'};
 }catch(err){
  console.error('Static strain catalog could not be read:',err.message);
  return {strains:[],total:0,limit,sources:['leafly','weedmaps'],mode:'static-fallback',error:'Strain catalog file unavailable'};
 }
}
async function readBackupStrainCatalog(q,limit){
 const pattern=q?('%'+q+'%'):null;
 const filter='($1::text IS NULL OR LOWER(name) LIKE $1 OR LOWER(slug) LIKE $1)';
 const total=(await pool.query('SELECT COUNT(*)::int AS count FROM strain_catalog_backup WHERE '+filter,[pattern])).rows[0].count;
 const rows=(await pool.query(
  'SELECT slug AS id,name,type,source FROM strain_catalog_backup WHERE '+filter+' ORDER BY LOWER(name),source LIMIT $2',
  [pattern,limit]
 )).rows.map(x=>({...x,name:cleanStrainName(x.name,x.id)})).filter(x=>x.name);
 return {strains:rows,total:rows.length,limit,sources:['leafly','weedmaps'],mode:'database-backup'};
}
let strainProfileTableReady;
async function ensureStrainProfileTable(){
 if(!pool)throw new Error('Strain database is unavailable.');
 if(!strainProfileTableReady){
  strainProfileTableReady=pool.query(`
   CREATE TABLE IF NOT EXISTS strain_profiles(
    name_key TEXT PRIMARY KEY,strain_name VARCHAR(180) NOT NULL,
    thc JSONB,terpenes JSONB,cbd JSONB,description TEXT,image_url TEXT,
    image_page_url TEXT,image_artist TEXT,image_license TEXT,image_alt TEXT,
    genetics JSONB,breeder TEXT,effects JSONB,flavor JSONB,aroma JSONB,
    flowering JSONB,yield JSONB,additional_fields JSONB,
    source_url TEXT,source VARCHAR(40) NOT NULL DEFAULT 'StrainAPI',
    source_updated_at TIMESTAMPTZ,fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )
  `).then(()=>pool.query(`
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
  `)).then(()=>pool.query(`
   CREATE TABLE IF NOT EXISTS strain_profile_lookup(
    name_key TEXT PRIMARY KEY,strain_name VARCHAR(180) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    attempted_at TIMESTAMPTZ,last_error TEXT,updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )
  `)).then(()=>pool.query('CREATE INDEX IF NOT EXISTS idx_strain_profiles_name ON strain_profiles(strain_name)'))
   .catch(error=>{strainProfileTableReady=null;throw error});
 }
 await strainProfileTableReady;
}
async function attachStoredStrainProfiles(rows){
 if(!pool||!rows.length)return rows;
 await ensureStrainProfileTable();
 const keys=[...new Set(rows.map(row=>strainKey(row.name)).filter(Boolean))];
 if(!keys.length)return rows;
 const result=await pool.query(
  'SELECT name_key,strain_name,thc,terpenes,cbd,source_url,source,source_updated_at,fetched_at FROM strain_profiles WHERE name_key=ANY($1::text[])',
  [keys]
 );
 const byKey=new Map(result.rows.map(row=>[row.name_key,row]));
 return rows.map(row=>{
  const saved=byKey.get(strainKey(row.name));
  if(!saved)return {...row,profile:null};
  return {...row,profile:{
   name:saved.strain_name,thc:saved.thc,terpenes:saved.terpenes,cbd:saved.cbd,
   sourceUrl:saved.source_url,provider:saved.source||'StrainAPI',
   updatedAt:saved.source_updated_at||saved.fetched_at
  }};
 });
}
function strainProfileCoverage(rows){
 const has=value=>value!==null&&value!==undefined&&value!==''&&(!Array.isArray(value)||value.length>0);
 const complete=rows.filter(row=>row.profile&&has(row.profile.thc)&&has(row.profile.terpenes)).length;
 return {complete,partial:rows.filter(row=>row.profile&&!(has(row.profile.thc)&&has(row.profile.terpenes))).length,unmatched:rows.length-complete-rows.filter(row=>row.profile&&!(has(row.profile.thc)&&has(row.profile.terpenes))).length};
}
app.get('/api/strains',async(req,res,next)=>{
 const q=String(req.query.q||'').trim().toLowerCase().slice(0,100);
 const requestedLimit=Number.parseInt(req.query.limit,10);
 const limit=Number.isInteger(requestedLimit)?Math.min(20000,Math.max(1,requestedLimit)):100;
 if(!pool)return res.json(readStaticStrainCatalog(q,limit));
 try{
  const pattern=q?('%'+q+'%'):null;
  const filter='($1::text IS NULL OR LOWER(name) LIKE $1 OR LOWER(slug) LIKE $1)';
  const total=(await pool.query('SELECT COUNT(*)::int AS count FROM strains WHERE '+filter,[pattern])).rows[0].count;
  if(total>0){
   const rows=(await pool.query(
    'SELECT slug AS id,name,type,source FROM strains WHERE '+filter+' ORDER BY LOWER(name),source LIMIT $2',
    [pattern,limit]
   )).rows.map(x=>({...x,name:cleanStrainName(x.name,x.id)})).filter(x=>x.name);
   if(rows.length){
    const enriched=await attachStoredStrainProfiles(rows);
    return res.json({strains:enriched,total:rows.length,limit,sources:['leafly','weedmaps'],mode:'database',profileCoverage:strainProfileCoverage(enriched)});
   }
  }
  console.warn('Active strain catalog is empty for requested filter; trying permanent backup snapshot.');
  const backup=await readBackupStrainCatalog(q,limit);
  if(backup.total>0){
   backup.strains=await attachStoredStrainProfiles(backup.strains);
   backup.profileCoverage=strainProfileCoverage(backup.strains);
   return res.json(backup);
  }
  return res.json(readStaticStrainCatalog(q,limit));
 }catch(activeError){
  console.error('Active strain catalog query failed; attempting backup:',activeError.message);
  try{
   const backup=await readBackupStrainCatalog(q,limit);
   if(backup.total>0){
    backup.strains=await attachStoredStrainProfiles(backup.strains);
    backup.profileCoverage=strainProfileCoverage(backup.strains);
    return res.json(backup);
   }
  }catch(backupError){
   console.error('Permanent strain backup query failed:',backupError.message);
  }
  return res.json(readStaticStrainCatalog(q,limit));
 }
});
// Public strain directory: only records passing every required field and photo check are returned.
app.get('/api/strains/published',async(req,res)=>{
 if(!pool)return res.status(503).json({error:'Verified strain publication requires the live database.'});
 const limit=Math.min(20000,Math.max(1,Number.parseInt(req.query.limit,10)||24));
 const offset=Math.max(0,Number.parseInt(req.query.offset,10)||0);
 try{
  await ensureStrainProfileTable();
  const publishedWhere=`
   l.status='complete' AND p.thc IS NOT NULL AND p.cbd IS NOT NULL
   AND p.terpenes IS NOT NULL AND p.description IS NOT NULL AND length(trim(p.description))>=20
   AND p.image_url IS NOT NULL AND p.image_page_url IS NOT NULL
   AND p.image_license IS NOT NULL AND p.source_url IS NOT NULL
   AND p.additional_fields->>'evidenceVerified'='true'
   AND p.thc::text ~ '[0-9]'
   AND (p.cbd::text ~ '[0-9]' OR p.cbd::text ~* 'trace')
   AND p.terpenes::text ~* '(myrcene|limonene|caryophyllene|pinene|linalool|humulene|terpinolene|ocimene|bisabolol|farnesene|nerolidol|geraniol|guaiol|borneol|valencene|terpineol|camphene|eucalyptol|sabinene|cedrene)'
  `;
  const [countResult,rowsResult,queueResult]=await Promise.all([
   pool.query(`SELECT COUNT(DISTINCT lower(s.name))::int AS count
    FROM strains s JOIN strain_profile_lookup l ON lower(l.strain_name)=lower(s.name)
    JOIN strain_profiles p ON p.name_key=l.name_key WHERE ${publishedWhere}`),
   pool.query(`SELECT DISTINCT ON (lower(s.name))
     s.slug AS id,s.name,s.type,s.source,
     p.thc,p.cbd,p.terpenes,p.description,p.image_url,p.image_page_url,
     p.image_artist,p.image_license,p.image_alt,p.genetics,p.breeder,p.effects,
     p.flavor,p.aroma,p.flowering,p.yield,p.additional_fields,
     p.source_url,p.source AS profile_source,p.source_updated_at,p.fetched_at
    FROM strains s JOIN strain_profile_lookup l ON lower(l.strain_name)=lower(s.name)
    JOIN strain_profiles p ON p.name_key=l.name_key
    WHERE ${publishedWhere}
    ORDER BY lower(s.name),s.source
    LIMIT $1 OFFSET $2`,[limit,offset]),
   pool.query(`SELECT COUNT(*)::int AS total,
     COUNT(*) FILTER (WHERE status='complete')::int AS complete,
     COUNT(*) FILTER (WHERE status='partial')::int AS partial,
     COUNT(*) FILTER (WHERE status='not_found')::int AS not_found,
     COUNT(*) FILTER (WHERE status='pending' OR status='error')::int AS pending
    FROM strain_profile_lookup`)
  ]);
  const total=countResult.rows[0].count;
  const strains=rowsResult.rows.map(row=>({
   id:row.id,name:row.name,type:row.type,source:row.source,
   profile:{
    name:row.name,description:row.description,thc:row.thc,cbd:row.cbd,
    terpenes:row.terpenes,imageUrl:row.image_url,imagePageUrl:row.image_page_url,
    imageArtist:row.image_artist,imageLicense:row.image_license,imageAlt:row.image_alt,
    genetics:row.genetics,breeder:row.breeder,effects:row.effects,flavor:row.flavor,
    aroma:row.aroma,flowering:row.flowering,yield:row.yield,
    additionalFields:row.additional_fields||{},sourceUrl:row.source_url,
    provider:row.profile_source,updatedAt:row.source_updated_at||row.fetched_at,
    fetchedAt:row.fetched_at
   }
  }));
  res.setHeader('Cache-Control','no-store');
  res.json({strains,total,limit,offset,hasMore:offset+strains.length<total,
   coverage:{published:total,queue:queueResult.rows[0]}});
 }catch(error){
  console.error('Published strain catalog unavailable:',error.message);
  res.status(503).json({error:'The verified strain directory is temporarily unavailable.'});
 }
});

// Verified strain profile enrichment. Resolve the provider's own slug by exact name,
// because the public catalog IDs belong to different source systems.
function plainText(v=''){
 let s=String(v).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,' ').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,' ').replace(/<[^>]*>/g,' ');
 s=s.replace(/&nbsp;/gi,' ').replace(/&amp;/gi,'&').replace(/&quot;/gi,'"').replace(/&#39;/gi,"'");
 return s.replace(/\s+/g,' ').trim();
}
function safeHttpUrl(v){
 try{const u=new URL(String(v||''));return ['http:','https:'].includes(u.protocol)?u.href:''}catch{return ''}
}
function strainKey(v=''){return String(v).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g,' ').trim()}
function profileRows(payload){
 if(Array.isArray(payload))return payload;
 if(!payload||typeof payload!=='object')return [];
 for(const key of ['strains','results','data','items','records']){
  const value=payload[key];
  if(Array.isArray(value))return value;
  if(value&&typeof value==='object'){
   for(const nested of ['strains','results','items','records'])if(Array.isArray(value[nested]))return value[nested];
  }
 }
 if(payload.name||payload.display_title||payload.slug)return [payload];
 return [];
}
function firstValue(item,keys){
 for(const key of keys){const value=item?.[key];if(value!==undefined&&value!==null&&value!=='')return value;}
 return null;
}
function mapStrainRecord(raw){
 const item=raw&&typeof raw==='object'?raw:{};
 const image=firstValue(item,['image','featured_image','featuredImage','photo']);
 const imageUrl=safeHttpUrl(typeof image==='string'?image:(image?.url||image?.src||image?.source_url||firstValue(item,['image_url','imageUrl','photo_url','photoUrl','thumbnail'])));
 const name=String(firstValue(item,['name','display_title','title'])||'').trim();
 const slug=String(firstValue(item,['slug','post_name','id'])||'').trim();
 const profile={
  name,description:plainText(firstValue(item,['description','excerpt','content','summary'])||'').slice(0,5000),
  imageUrl,imageAlt:plainText((image&&typeof image==='object'&&image.alt)||item.image_alt||name+' strain photo'),
  sourceUrl:safeHttpUrl(firstValue(item,['url','link','permalink']))||(slug?'https://www.strainapi.com/'+encodeURIComponent(slug)+'/':''),
  provider:'StrainAPI',providerSlug:slug,
  breeder:firstValue(item,['breeder','breeder_name','producer']),
  genetics:firstValue(item,['genetics','lineage','genetic_lineage','parentage']),
  type:firstValue(item,['type','strain_type','cultivar_type']),
  indicaPercent:firstValue(item,['indica_percent','indica_percentage','indica']),
  sativaPercent:firstValue(item,['sativa_percent','sativa_percentage','sativa']),
  seedType:firstValue(item,['seed_type','seedType']),
  thc:firstValue(item,['thc','thc_content','thc_range','total_thc']),
  cbd:firstValue(item,['cbd','cbd_content','cbd_range','total_cbd']),
  terpenes:firstValue(item,['terpenes','dominant_terpenes','primary_terpenes'])||[],
  effects:firstValue(item,['effects','reported_effects']),
  flavor:firstValue(item,['flavor','flavour','flavor_profile']),
  aroma:firstValue(item,['aroma','aroma_profile']),
  flowering:firstValue(item,['flowering','flowering_time','flowering_days']),
  outdoorHarvest:firstValue(item,['outdoor_harvest','outdoorHarvest','harvest_window']),
  plantStructure:firstValue(item,['plant_structure','plantStructure','structure']),
  yield:firstValue(item,['yield','yield_potential']),
  evidence:firstValue(item,['evidence','data_notes','sources']),
  aliases:firstValue(item,['aliases','also_known_as'])||[],
  publishedAt:firstValue(item,['published_at','publishedAt','date_published']),
  updatedAt:firstValue(item,['updated_at','modified','date_modified']),
  additionalFields:{}
 };
 const known=new Set(['id','name','display_title','title','slug','post_name','url','link','permalink','excerpt','image','featured_image','featuredImage','photo','image_url','imageUrl','photo_url','photoUrl','thumbnail','image_alt','description','content','summary','breeder','breeder_name','producer','genetics','lineage','genetic_lineage','parentage','type','strain_type','cultivar_type','indica_percent','indica_percentage','indica','sativa_percent','sativa_percentage','sativa','seed_type','seedType','thc','thc_content','thc_range','total_thc','cbd','cbd_content','cbd_range','total_cbd','terpenes','dominant_terpenes','primary_terpenes','effects','reported_effects','flavor','flavour','flavor_profile','aroma','aroma_profile','flowering','flowering_time','flowering_days','outdoor_harvest','outdoorHarvest','harvest_window','plant_structure','plantStructure','structure','yield','yield_potential','evidence','data_notes','sources','aliases','also_known_as','published_at','publishedAt','date_published','updated_at','modified','date_modified','content_html']);
 for(const [key,value] of Object.entries(item)){
  if(known.has(key)||/html|script|style/i.test(key))continue;
  const clean=cleanProfileValue(value);
  if(clean!==null&&clean!==''&&(!Array.isArray(clean)||clean.length))profile.additionalFields[key]=clean;
 }
 return {id:slug,name,type:profile.type||'Unknown',source:'StrainAPI',url:profile.sourceUrl,imageUrl,profile};
}
function cleanProfileValue(value,depth=0){
 if(value===null||value===undefined||depth>4)return null;
 if(typeof value==='string')return plainText(value).slice(0,2000);
 if(typeof value==='number'||typeof value==='boolean')return value;
 if(Array.isArray(value))return value.map(v=>cleanProfileValue(v,depth+1)).filter(v=>v!==null&&v!=='');
 if(typeof value==='object'){
  const out={};
  for(const [key,v] of Object.entries(value)){
   if(/html|script|style/i.test(key))continue;
   const clean=cleanProfileValue(v,depth+1);
   if(clean!==null&&clean!=='')out[key]=clean;
  }
  return Object.keys(out).length?out:null;
 }
 return null;
}
function strainDataValueExists(value){
 if(value===null||value===undefined||value==='')return false;
 if(Array.isArray(value))return value.some(strainDataValueExists);
 if(typeof value==='object')return Object.values(value).some(strainDataValueExists);
 return true;
}
function hasDocumentedStrainData(item){
 const p=mapStrainRecord(item).profile;
 return ['breeder','genetics','thc','cbd','terpenes','effects','flavor','aroma','flowering','outdoorHarvest','plantStructure','yield','evidence'].some(key=>strainDataValueExists(p[key]));
}
async function fetchVerifiedStrainCatalog(){
 const base='https://www.strainapi.com/wp-json/strainapi/v1/strains';
 const records=[];let totalPages=1;
 for(let page=1;page<=totalPages&&page<=20;page++){
  const response=await fetch(base+'?per_page=100&page='+page,{headers:{'Accept':'application/json','User-Agent':'Preroll.org verified strain library'},signal:AbortSignal.timeout(20000)});
  if(!response.ok)throw new Error('StrainAPI catalog returned HTTP '+response.status);
  const payload=await response.json();
  const batch=profileRows(payload);
  if(page===1)totalPages=Math.min(20,Number(response.headers.get('X-WP-TotalPages'))||1);
  for(const raw of batch){
   const record=mapStrainRecord(raw);
   if(!record.name||!record.id||!hasDocumentedStrainData(raw))continue;
   records.push(record);
  }
  if(batch.length<100)break;
 }
 const unique=new Map();
 for(const record of records)if(!unique.has(strainKey(record.name)))unique.set(strainKey(record.name),record);
 return [...unique.values()].sort((a,b)=>a.name.localeCompare(b.name));
}
app.get('/api/strains/verified',async(req,res)=>{
 try{
  const strains=await cached('verified-strain-catalog',6*60*60*1000,fetchVerifiedStrainCatalog);
  res.setHeader('Cache-Control','public, max-age=900, s-maxage=3600');
  res.json({strains,total:strains.length,source:'StrainAPI',filter:'at least one documented strain-specific data field'});
 }catch(e){
  console.error('Verified strain catalog unavailable:',e.message);
  res.status(502).json({error:'The verified strain data source is temporarily unavailable.'});
 }
});

app.get('/api/strains/:slug/profile',rateLimitProfile,async(req,res)=>{
 const catalogId=String(req.params.slug||'').slice(0,180);
 const expected=String(req.query.name||'').slice(0,180);
 if(!catalogId||!expected)return res.status(400).json({error:'A catalog ID and exact strain name are required.'});
 try{
  const key=strainKey(expected);
  const profile=await cached('strain-profile-name:'+key,12*60*60*1000,async()=>{
   let candidates=[];
   try{candidates=profileRows(await fetchJson('https://www.strainapi.com/wp-json/strainapi/v1/search?q='+encodeURIComponent(expected)))}catch{}
   let match=candidates.find(x=>strainKey(x.name||x.display_title)===key);
   if(!match){
    const fallbackSlug=catalogId.toLowerCase().replace(/[^a-z0-9-]/g,'').slice(0,180);
    try{const fallback=await fetchJson('https://www.strainapi.com/wp-json/strainapi/v1/strains/'+encodeURIComponent(fallbackSlug));if(strainKey(fallback.name||fallback.display_title)===key)match=fallback}catch{}
   }
   if(!match||!match.slug)return null;
   const full=await fetchJson('https://www.strainapi.com/wp-json/strainapi/v1/strains/'+encodeURIComponent(match.slug));
   if(strainKey(full.name||full.display_title)!==key)return null;
   return full;
  });
  if(!profile)return res.status(404).json({error:'No exact-name detailed profile is available from the connected source.'});
  const returnedName=String(profile.name||profile.display_title||'').trim();
  const image=profile.image||profile.featured_image||{};
  const imageUrl=safeHttpUrl(typeof image==='string'?image:(image.url||image.src||profile.image_url||profile.imageUrl));
  const description=plainText(profile.description||profile.excerpt||profile.content||'').slice(0,5000);
  const sourceUrl=safeHttpUrl(profile.url)||('https://www.strainapi.com/'+encodeURIComponent(profile.slug||'')+'/');
  const known=['id','name','display_title','slug','url','excerpt','image','featured_image','image_url','imageUrl','description','content','content_html','breeder','genetics','type','indica_percent','sativa_percent','seed_type','thc','cbd','terpenes','effects','flavor','aroma','flowering','outdoor_harvest','plant_structure','yield','evidence','aliases','published_at','updated_at'];
  const additionalFields={};
  for(const [k,v] of Object.entries(profile)){
   if(known.includes(k)||/html|script|style/i.test(k))continue;
   const clean=cleanProfileValue(v);if(clean!==null&&clean!==''&&(!Array.isArray(clean)||clean.length))additionalFields[k]=clean;
  }
  res.setHeader('Cache-Control','public, max-age=3600, s-maxage=21600');
  res.json({
   name:returnedName,description,imageUrl,
   imageAlt:plainText((typeof image==='object'&&image.alt)||returnedName+' strain photo'),
   sourceUrl,provider:'StrainAPI',providerSlug:profile.slug,
   breeder:profile.breeder||null,genetics:profile.genetics||null,
   type:profile.type||null,indicaPercent:profile.indica_percent??null,sativaPercent:profile.sativa_percent??null,
   seedType:profile.seed_type||null,thc:profile.thc??null,cbd:profile.cbd??null,
   terpenes:profile.terpenes??[],effects:profile.effects??null,flavor:profile.flavor??null,aroma:profile.aroma??null,
   flowering:profile.flowering??null,outdoorHarvest:profile.outdoor_harvest??null,
   plantStructure:profile.plant_structure??null,yield:profile.yield??null,
   evidence:profile.evidence??null,aliases:profile.aliases??[],
   publishedAt:profile.published_at??null,updatedAt:profile.updated_at??null,
   additionalFields
  });
 }catch(e){
  console.error('Strain profile lookup failed:',e.message);
  res.status(502).json({error:'The detailed strain source is temporarily unavailable.'});
 }
});


function isActiveRetailLicense(row){
 const pick=(keys)=>keys.map(k=>row?.[k]).find(v=>v!==undefined&&v!==null&&String(v).trim()!=='')||'';
 const type=String(pick(['license_type','license_category','type'])).toLowerCase();
 const status=String(pick(['license_status','status','current_status'])).toLowerCase();
 const operational=String(pick(['operational_status','operating_status'])).toLowerCase();
 if(!/adult.?use.*(retail|dispensary)|retail.*dispensary|au retail/.test(type) && !(/adult.?use.*microbusiness/.test(type) && /retail/.test(String(pick(['business_purpose','businessPurpose'])||'')+' '+JSON.stringify(pick(['activities','business_activities'])||''))))return false;
 if(/non.?operational|not operational|inactive|closed|suspend|revok|cancel|surrender|expired|denied|terminated/.test(operational+' '+status))return false;
 if(/operational/.test(operational))return true;
 return /active|operational|issued/.test(status);
}
function publicDispensaryRecord(row){
 const pick=(keys)=>keys.map(k=>row?.[k]).find(v=>v!==undefined&&v!==null&&String(v).trim()!=='')||'';
 const name=String(pick(['entity_name','business_name','dba','licensee_name'])).trim();
 const licenseNumber=String(pick(['license_number','license_no','license_id'])).trim();
 const address=String(pick(['address','location_address','street_address','address_1','address_line_1'])).trim()+(String(pick(['address_line_2'])).trim()?' '+String(pick(['address_line_2'])).trim():'');
 const city=String(pick(['city','location_city','address_city'])).trim();
 const county=String(pick(['county','location_county'])).trim();
 const state=String(pick(['state','location_state','address_state'])).trim()||'NY';
 const zip=String(pick(['zip','zip_code','postal_code','location_zip','address_zip'])).trim();
 const phone=String(pick(['phone','phone_number','business_phone'])).trim();
 const email=String(pick(['email','contact_email','business_email'])).trim();
 const website=safeHttpUrl(pick(['website','website_url','business_website']));
 return {name,licenseNumber,address,city,county,state,zip,phone,email,website,
  licenseType:String(pick(['license_type','license_category','type'])).trim(),
  status:String(pick(['license_status','status','current_status'])).trim(),
  operationalStatus:String(pick(['operational_status','operating_status'])).trim(),
  latitude:Number(pick(['latitude','lat'])||row.geocoded_column?.latitude||row.location?.latitude)||null,
  longitude:Number(pick(['longitude','lng','lon'])||row.geocoded_column?.longitude||row.location?.longitude)||null};
}
app.get('/api/dispensaries',async(req,res)=>{
 try{
  const data=await cached('nylicenses',10*60*1000,getNyLicenses);
  const q=String(req.query.q||'').trim().toLowerCase().slice(0,100);
  const county=String(req.query.county||'').trim().toLowerCase().slice(0,80);
  const records=(data.licenses||[]).filter(isActiveRetailLicense).map(publicDispensaryRecord).filter(x=>x.name&&x.licenseNumber);
  const filtered=records.filter(x=>(!q||[x.name,x.address,x.city,x.county,x.licenseNumber].join(' ').toLowerCase().includes(q))&&(!county||x.county.toLowerCase()===county));
  const counties=[...new Set(records.map(x=>x.county).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
  res.setHeader('Cache-Control','public, max-age=300, s-maxage=600');
  res.json({provider:data.provider,source:data.source,fetchedAt:data.fetchedAt,total:filtered.length,allActiveRetail:records.length,counties,dispensaries:filtered});
 }catch(e){console.error('NY dispensary directory unavailable:',e.message);res.status(502).json({error:'New York OCM dispensary records are temporarily unavailable.'})}
});
function normalizeLicenseNumber(value){return String(value||'').toUpperCase().replace(/[^A-Z0-9]/g,'')}
function milesBetween(lat1,lon1,lat2,lon2){
 const rad=n=>n*Math.PI/180,R=3958.7613,dLat=rad(lat2-lat1),dLon=rad(lon2-lon1);
 const a=Math.sin(dLat/2)**2+Math.cos(rad(lat1))*Math.cos(rad(lat2))*Math.sin(dLon/2)**2;
 return 2*R*Math.atan2(Math.sqrt(a),Math.sqrt(1-a));
}
app.get('/api/market/flower',async(req,res,next)=>{
 if(!CANNMENUS_API_TOKEN&&!APISH_API_KEY)return res.status(503).json({configured:false,code:'MENU_PROVIDER_NOT_CONFIGURED',provider:'Dutchie/API.SH or CannMenus',error:'Live menu pricing has not been connected.'});
 const lat=Number(req.query.lat),lng=Number(req.query.lng),radius=Number(req.query.radius||10);
 const query=String(req.query.query||'').trim().slice(0,100);
 if(!Number.isFinite(lat)||lat < -90||lat > 90||!Number.isFinite(lng)||lng < -180||lng > 180||!Number.isFinite(radius)||radius<1||radius>50)return res.status(400).json({error:'Provide valid coordinates and a search radius from 1 to 50 miles.'});
 const cacheKey='flower-menu:'+lat.toFixed(3)+':'+lng.toFixed(3)+':'+radius;
 let savedSnapshot=null;
 try{
  savedSnapshot=await readMenuSnapshot(cacheKey);
  if(savedSnapshot&&Date.now()-Date.parse(savedSnapshot.fetchedAt)<(savedSnapshot.payload.stale?60*60*1000:23*60*60*1000+55*60*1000)){
   res.setHeader('Cache-Control','private, max-age=300');
   return res.json({...savedSnapshot.payload,cacheState:'fresh-cache',cacheAgeMinutes:Math.max(0,Math.round((Date.now()-Date.parse(savedSnapshot.fetchedAt))/60000)),providerBudget:await apiShBudgetStatus()});
  }
  if(APISH_API_KEY){
   const data=await cached(cacheKey,3*60*1000,async()=>{
    const headers={'x-api-key':APISH_API_KEY};
    const searchParams=new URLSearchParams({state:'NY',lat:String(lat),lng:String(lng),radius_miles:String(radius),recreational:'true',limit:'15',page:'1'});
    searchParams.set('fresh','1');searchParams.set('raw','0');
    const discovery=await fetchApiShJson('https://api.api.sh/dutchie/v1/dispensaries?'+searchParams.toString(),{headers,timeoutMs:120000});
    const licenseData=await cached('nylicenses',10*60*1000,getNyLicenses);
    const normName=v=>String(v||'').toLowerCase().replace(/[^a-z0-9 ]/g,' ').split(' ').filter(w=>w&&!['llc','incorporated','inc','corporation','corp','company','co'].includes(w)).join('');
    const normStreet=v=>String(v||'').toLowerCase().replace(/[^a-z0-9 ]/g,' ').split(' ').map(w=>({street:'st',avenue:'ave',drive:'dr',boulevard:'blvd',road:'rd'}[w]||w)).join('');
    const active=(licenseData.licenses||[]).filter(isActiveRetailLicense).map(row=>{
     const rec=publicDispensaryRecord(row);
     const aliases=[row.entity_name,row.business_name,row.dba,row.licensee_name,rec.name].map(normName).filter(Boolean);
     return {rec,aliases,street:normStreet(rec.address),city:normName(rec.city)};
    });
    const candidates=(discovery.dispensaries||[]).filter(store=>{
     const street=normStreet(store.street||String(store.address||'').split(',')[0]),city=normName(store.city),name=normName(store.name);
     return active.some(x=>x.street&&street===x.street&&x.city===city&&x.aliases.some(alias=>alias===name||alias.includes(name)||name.includes(alias)));
    });
    const verified=candidates.slice(0,15);
    const menus=await Promise.all(verified.map(async store=>{
     const menuCacheKey='dutchie-menu:'+String(store.slug);
     const stored=await readProviderMenuSnapshot(menuCacheKey);
     if(stored&&Date.now()-Date.parse(stored.fetchedAt)<(stored.payload.stale?60*60*1000:23*60*60*1000+55*60*1000))return stored.payload;
     try{
      const result=await cached('apish-menu:'+String(store.slug),23*60*60*1000+55*60*1000,async()=>{
       const menuParams=new URLSearchParams({dispensary:String(store.slug),category:'flower',sort:'price_asc',limit:'50',page:'1',pricing:'rec',fresh:'1',raw:'0'});
       const freshMenu=await fetchApiShJson('https://api.api.sh/dutchie/v1/menu?'+menuParams.toString(),{headers,timeoutMs:120000});
       await saveProviderMenuSnapshot(menuCacheKey,freshMenu);
       return freshMenu;
      });
      return result;
     }catch(error){if(stored)return {...stored.payload,stale:true,fetched_at:stored.fetchedAt};throw error}
    }));
    const checkedAt=new Date().toISOString(),products=[];
    const menuStaleCount=menus.filter(menu=>menu.stale).length;
    const menuFetchTimes=menus.map(menu=>Date.parse(menu.fetched_at||menu.fetchedAt||checkedAt)).filter(Number.isFinite);
    const sourceAsOf=menuFetchTimes.length?new Date(Math.min(...menuFetchTimes)).toISOString():checkedAt;
    verified.forEach((store,index)=>{
     const menu=menus[index],license=active.find(x=>{
      const street=normStreet(store.street||String(store.address||'').split(',')[0]),city=normName(store.city),name=normName(store.name);
      return x.street===street&&x.city===city&&x.aliases.some(alias=>alias===name||alias.includes(name)||name.includes(alias));
     })?.rec;
     for(const item of menu.products||[]){
      if(String(item.category||'').toLowerCase()!=='flower'||String(item.status||'Active').toLowerCase()!=='active')continue;
      for(const option of item.options||[]){
       const price=Number(option.special_price??option.price);
       if(!Number.isFinite(price)||price<0)continue;
       const productUrl=safeHttpUrl(item.url||store.url);
       products.push({
        productName:String(item.name||'').slice(0,180),brand:String(item.brand||'').slice(0,120),
        weight:String(option.option||'').slice(0,40),price,
        thc:item.thc&&Number.isFinite(Number(item.thc.min))?Number(item.thc.min):null,
        cbd:item.cbd&&Number.isFinite(Number(item.cbd.min))?Number(item.cbd.min):null,
        thcMax:item.thc&&Number.isFinite(Number(item.thc.max))?Number(item.thc.max):null,
        cbdMax:item.cbd&&Number.isFinite(Number(item.cbd.max))?Number(item.cbd.max):null,
        strainType:String(item.strain_type||'').slice(0,40),
        totalTerpenes:item.total_terpenes!==null&&item.total_terpenes!==undefined&&Number.isFinite(Number(item.total_terpenes))?Number(item.total_terpenes):null,
        terpenes:Array.isArray(item.terpenes)?item.terpenes.slice(0,12):[],
        cannabinoids:Array.isArray(item.cannabinoids)?item.cannabinoids.slice(0,18):[],
        effects:item.effects&&typeof item.effects==='object'?item.effects:{},
        onSpecial:Boolean(item.on_special||option.special_price!==null&&option.special_price!==undefined),
        originalPrice:Number.isFinite(Number(option.price))?Number(option.price):null,
        specialPrice:option.special_price!==null&&option.special_price!==undefined&&Number.isFinite(Number(option.special_price))?Number(option.special_price):null,
        specials:Array.isArray(item.specials)?item.specials.slice(0,8):[],
        imageUrl:safeHttpUrl(item.image||(Array.isArray(item.images)?item.images[0]:'')),
        labResultsUrl:safeHttpUrl(item.lab_results_url),
        lastMenuUpdatedAt:item.updated_at||null,
        menuProductId:String(item.id||'').slice(0,100),
        menuProvider:'Dutchie',productUrl,retailerName:String(store.name||license?.name||'').slice(0,180),
        address:String(store.street||store.address||license?.address||'').slice(0,180),
        city:String(store.city||license?.city||'').slice(0,100),licenseNumber:license?.licenseNumber||'',
        distanceMiles:store.distance_miles!==null&&store.distance_miles!==undefined&&Number.isFinite(Number(store.distance_miles))?Number(store.distance_miles):null,
        retailerLatitude:Number(store.latitude??store.lat??store.location?.latitude)||null,
        retailerLongitude:Number(store.longitude??store.lng??store.lon??store.location?.longitude)||null,
        checkedAt:menu.fetched_at||checkedAt,quantityAvailable:option.quantity_available!==null&&option.quantity_available!==undefined&&Number.isFinite(Number(option.quantity_available))?Number(option.quantity_available):null
       });
      }
     }
    });
    products.sort((a,b)=>a.price-b.price);
    return {provider:'Dutchie public menu via API.SH; retailer name/address matched to active NY OCM license',fetchedAt:sourceAsOf,checkedAt,stale:menuStaleCount>0,staleMenuCount:menuStaleCount,retailerCount:verified.length,productCount:products.length,coverage:'Dutchie-powered retailers only',products:products.slice(0,250)};
   });
   await saveMenuSnapshot(cacheKey,data);
   res.setHeader('Cache-Control','private, max-age=300');return res.json({...data,cacheState:'refreshed',providerBudget:await apiShBudgetStatus()});
  }
  const data=await cached(cacheKey,3*60*1000,async()=>{
   const headers={'X-Token':CANNMENUS_API_TOKEN};
   const retailerUrl=page=>{const p=new URLSearchParams({state:'New York',lat:String(lat),lng:String(lng),distance:String(radius),is_active:'true',has_menu:'true',is_recreational:'true',page:String(page)});return 'https://api.cannmenus.com/v1/retailers?'+p.toString()};
   const firstRetailers=await fetchJson(retailerUrl(1),{headers});
   const pages=Math.min(3,Math.max(1,Number(firstRetailers.pagination?.total_pages)||1));
   const rest=pages>1?await Promise.all(Array.from({length:pages-1},(_,i)=>fetchJson(retailerUrl(i+2),{headers}))):[];
   const retailers=[...(firstRetailers.data||[]),...rest.flatMap(x=>x.data||[])];
   const productParams=new URLSearchParams({states:'New York',category:'Flower',lat:String(lat),lng:String(lng),distance:String(radius),page:'1',per_page:'100',recreational:'true',include_below_threshold:'false',include_terpenes:'true'});
   if(query)productParams.set('q',query);
   const productData=await fetchJson('https://api.cannmenus.com/v2/products?'+productParams.toString(),{headers});
   const licenseData=await cached('nylicenses',10*60*1000,getNyLicenses);
   const licensed=new Map();
   for(const row of licenseData.licenses||[]){
    if(!isActiveRetailLicense(row))continue;
    const record=publicDispensaryRecord(row),key=normalizeLicenseNumber(record.licenseNumber);
    if(key)licensed.set(key,record);
   }
   const verifiedRetailers=new Map();
   for(const retailer of retailers){
    const license=licensed.get(normalizeLicenseNumber(retailer.license_number));
    if(!license)continue;
    const id=String(retailer.dispensary_id||'');
    if(!id)continue;
    verifiedRetailers.set(id,{name:retailer.dispensary_name||license.name,address:retailer.physical_address||license.address,city:retailer.city||license.city,licenseNumber:license.licenseNumber,lat:retailer.latitude!==null&&retailer.latitude!==undefined&&Number.isFinite(Number(retailer.latitude))?Number(retailer.latitude):null,lng:retailer.longitude!==null&&retailer.longitude!==undefined&&Number.isFinite(Number(retailer.longitude))?Number(retailer.longitude):null});
   }
   const checkedAt=new Date().toISOString(),products=[];
   for(const group of productData.data||[]){
    const retailer=verifiedRetailers.get(String(group.retailer_id||''));
    if(!retailer)continue;
    for(const item of group.products||[]){
     const price=Number(item.latest_price);
     if(!Number.isFinite(price)||price<0||item.is_below_threshold===true)continue;
     const productUrl=safeHttpUrl(item.url);
     const distanceMiles=Number.isFinite(retailer.lat)&&Number.isFinite(retailer.lng)?milesBetween(lat,lng,retailer.lat,retailer.lng):null;
     products.push({
      productName:String(item.product_name||item.raw_product_name||'').slice(0,180),
      brand:String(item.brand_name||'').slice(0,120),
      weight:String(item.display_weight||item.raw_weight_string||'').slice(0,40),
      category:'Flower',price,thc:item.percentage_thc!==null&&item.percentage_thc!==undefined&&Number.isFinite(Number(item.percentage_thc))?Number(item.percentage_thc):null,
      cbd:item.percentage_cbd!==null&&item.percentage_cbd!==undefined&&Number.isFinite(Number(item.percentage_cbd))?Number(item.percentage_cbd):null,
      menuProvider:String(item.menu_provider||'').slice(0,40),productUrl,
      retailerName:String(retailer.name||'').slice(0,180),address:String(retailer.address||'').slice(0,180),
      city:String(retailer.city||'').slice(0,100),licenseNumber:retailer.licenseNumber,
      distanceMiles:distanceMiles===null?null:Number(distanceMiles.toFixed(2)),retailerLatitude:retailer.lat,retailerLongitude:retailer.lng,checkedAt
     });
    }
   }
   products.sort((a,b)=>a.price-b.price);
   return {provider:'CannMenus menu data; active license matched against NY OCM',fetchedAt:checkedAt,retailerCount:verifiedRetailers.size,productCount:products.length,products:products.slice(0,200)};
  });
  await saveMenuSnapshot(cacheKey,data);
  res.setHeader('Cache-Control','private, max-age=300');res.json({...data,cacheState:'refreshed'});
 }catch(error){
  console.error('Flower menu comparison failed:',error.message);
  if(savedSnapshot){
   res.setHeader('Cache-Control','private, max-age=120');
   return res.json({...savedSnapshot.payload,stale:true,cacheState:'stale-fallback',checkedAt:savedSnapshot.fetchedAt,warning:'Provider refresh was unavailable; showing the last verified retailer menu snapshot.'});
  }
  const code=error.code||(/HTTP 401|HTTP 403/.test(error.message)?'MENU_PROVIDER_AUTH_FAILED':'MENU_PROVIDER_UNAVAILABLE');
  const status=code==='MENU_PROVIDER_BUDGET_REACHED'||code==='MENU_PROVIDER_CREDITS_EXHAUSTED'?429:code==='MENU_PROVIDER_AUTH_FAILED'?503:502;
  res.status(status).json({code,error:code==='MENU_PROVIDER_BUDGET_REACHED'?'Preroll reached its protected monthly free-provider budget. Existing saved menus remain available where previously cached.':code==='MENU_PROVIDER_CREDITS_EXHAUSTED'?'The provider reports no remaining credits for this month.':'MENU_PROVIDER_AUTH_FAILED'===code?'The live menu provider rejected the API key. Check that APISH_API_KEY is current and active in Render.':'Live flower menu data is temporarily unavailable.'});
 }
});
app.post('/api/dispensaries/claims',rateLimitAuth,async(req,res,next)=>{
 if(!pool)return res.status(503).json({error:'Business listing storage is temporarily unavailable.'});
 try{
  const body=req.body||{};
  if(String(body.companyFax||'').trim())return res.status(202).json({ok:true});
  const licenseNumber=String(body.licenseNumber||'').trim().slice(0,100);
  const contactName=String(body.contactName||'').trim().slice(0,90);
  const email=String(body.email||'').trim().toLowerCase().slice(0,180);
  const website=String(body.website||'').trim().slice(0,240);
  const message=String(body.message||'').trim().slice(0,1200);
  if(!licenseNumber||!contactName||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||body.consent!=='on')return res.status(400).json({error:'Enter your OCM license number, contact name, valid business email, and consent.'});
  if(website){let parsed;try{parsed=new URL(website)}catch{return res.status(400).json({error:'Website must be a valid http or https URL.'})}if(!['http:','https:'].includes(parsed.protocol))return res.status(400).json({error:'Website must use http or https.'});}
  const data=await cached('nylicenses',10*60*1000,getNyLicenses);
  const row=(data.licenses||[]).find(item=>{
   const number=String(item.license_number||item.license_no||item.license_id||'').trim();
   return number.toLowerCase()===licenseNumber.toLowerCase()&&isActiveRetailLicense(item);
  });
  if(!row)return res.status(400).json({error:'That license number was not found as an active New York adult-use retail dispensary in the current OCM dataset.'});
  const listing=publicDispensaryRecord(row);
  const result=await pool.query(`INSERT INTO dispensary_claims(license_number,business_name,contact_name,email,website,message)
   VALUES($1,$2,$3,$4,$5,$6)
   ON CONFLICT(license_number,email) DO UPDATE SET contact_name=EXCLUDED.contact_name,website=EXCLUDED.website,message=EXCLUDED.message,status='pending'
   RETURNING id,created_at`,[listing.licenseNumber,listing.name,contactName,email,website||null,message||null]);
  res.status(201).json({ok:true,id:result.rows[0].id,status:'pending_review',receivedAt:result.rows[0].created_at});
 }catch(e){next(e)}
});
app.get('/api/news',async(req,res)=>{try{res.setHeader('Cache-Control','no-store');res.json(await cached('news',10*60*1000,getCannabisNews))}catch(e){res.status(502).json({error:'Public cannabis news feeds unavailable'})}});

app.get('/api/ny/licenses',async(req,res,next)=>{try{res.setHeader('Cache-Control','no-store');const data=await cached('nylicenses',10*60*1000,getNyLicenses);res.json(data)}catch(e){res.status(502).json({error:'New York license data unavailable'})}});

app.get('/api/health',async(req,res)=>{if(!pool)return res.json({ok:true,database:false});try{await pool.query('SELECT 1');res.json({ok:true,database:true})}catch{res.status(503).json({ok:false,database:false})}});
app.post('/api/media-network/inquiries',rateLimitAuth,async(req,res,next)=>{
 if(!pool)return res.status(503).json({error:'Business inquiry storage is temporarily unavailable.'});
 try{
  const body=req.body||{};
  if(String(body.companyFax||'').trim())return res.status(202).json({ok:true});
  const businessName=String(body.businessName||'').trim().slice(0,120);
  const contactName=String(body.contactName||'').trim().slice(0,90);
  const email=String(body.email||'').trim().toLowerCase().slice(0,180);
  const website=String(body.website||'').trim().slice(0,240);
  const businessType=String(body.businessType||'').trim().slice(0,100);
  const interest=String(body.interest||'').trim().slice(0,100);
  const market=String(body.market||'').trim().slice(0,140);
  const message=String(body.message||'').trim().slice(0,1200);
  if(!businessName||!contactName||!/^\S+@\S+\.\S+$/.test(email)||!businessType||!interest||body.consent!=='on')return res.status(400).json({error:'Complete the required fields and consent checkbox.'});
  if(website&&!/^https?:\/\//i.test(website))return res.status(400).json({error:'Website must begin with https:// or http://'});
  const result=await pool.query('INSERT INTO media_network_inquiries(business_name,contact_name,email,website,business_type,interest,market,message) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,created_at',[businessName,contactName,email,website||null,businessType,interest,market||null,message||null]);
  res.status(201).json({ok:true,id:result.rows[0].id,receivedAt:result.rows[0].created_at});
 }catch(e){next(e)}
});
app.get('/api/media-network/overview',async(req,res)=>{
 if(!pool)return res.status(503).json({ok:false,database:false});
 try{
  const [strains,backup,posts,reviews,inquiries]=await Promise.all([
   pool.query('SELECT COUNT(*)::int AS count FROM strains'),
   pool.query('SELECT COUNT(*)::int AS count FROM strain_catalog_backup'),
   pool.query('SELECT COUNT(*)::int AS count FROM posts'),
   pool.query('SELECT COUNT(*)::int AS count FROM reviews'),
   pool.query('SELECT COUNT(*)::int AS count FROM media_network_inquiries')
  ]);
  res.setHeader('Cache-Control','no-store');
  res.json({ok:true,database:true,generatedAt:new Date().toISOString(),counts:{strains:strains.rows[0].count,strainBackup:backup.rows[0].count,posts:posts.rows[0].count,reviews:reviews.rows[0].count,inquiries:inquiries.rows[0].count}});
 }catch(e){console.error('Media Network overview failed:',e.message);res.status(503).json({ok:false,database:false})}
});

app.get('/api/site/overview',async(req,res)=>{
 const generatedAt=new Date().toISOString();
 const [licenseResult,newsResult]=await Promise.allSettled([
  cached('nylicenses',10*60*1000,getNyLicenses),
  cached('news',10*60*1000,getCannabisNews)
 ]);
 const licenseData=licenseResult.status==='fulfilled'?licenseResult.value:null;
 const newsData=newsResult.status==='fulfilled'?newsResult.value:null;
 const licenseRows=Array.isArray(licenseData?.licenses)?licenseData.licenses:[];
 const retailRows=licenseRows.filter(row=>{
  const type=String(row.license_type||row.license_category||row.type||'').toLowerCase();
  const purpose=String(row.business_purpose||row.businessPurpose||'')+' '+JSON.stringify(row.activities||row.business_activities||'');
  return /adult.?use.*(retail|dispensary)|retail.*dispensary|au retail/.test(type)||(/adult.?use.*microbusiness/.test(type)&&/retail/i.test(purpose));
 });
 const activeRetail=retailRows.filter(isActiveRetailLicense).length;
 const staticCatalog=readStaticStrainCatalog('',20000);
 const dbCounts={strains:null,strainBackup:null,posts:null,reviews:null,priceObservations:null};
 let snapshots=[];
 if(pool){
  const queries=[
   ['strains','SELECT COUNT(*)::int AS count FROM strains'],
   ['strainBackup','SELECT COUNT(*)::int AS count FROM strain_catalog_backup'],
   ['posts','SELECT COUNT(*)::int AS count FROM posts'],
   ['reviews','SELECT COUNT(*)::int AS count FROM reviews'],
   ['priceObservations','SELECT COUNT(*)::int AS count FROM market_price_observations']
  ];
  const results=await Promise.all(queries.map(async([key,sql])=>{try{const q=await pool.query(sql);dbCounts[key]=q.rows[0].count}catch(e){dbCounts[key]=null}}));
  try{const q=await pool.query('SELECT snapshot_day,total_licenses,active_retail,new_licenses_7d,source_fetched_at FROM market_pulse_snapshots ORDER BY snapshot_day DESC LIMIT 14');snapshots=q.rows.reverse()}catch{}
 }
 const menuConfigured=Boolean(APISH_API_KEY||CANNMENUS_API_TOKEN);
 const counts={
  retailLicenses:licenseData?retailRows.length:null,
  activeRetailLicenses:licenseData?activeRetail:null,
  licensedNotOperational:licenseData?Math.max(0,retailRows.length-activeRetail):null,
  newsStories:newsData?(newsData.articles||[]).length:null,
  strainCatalog:dbCounts.strains>0?dbCounts.strains:staticCatalog.total,
  strainBackup:dbCounts.strainBackup,
  forumPosts:dbCounts.posts,
  communityReviews:dbCounts.reviews,
  observedPriceRecords:dbCounts.priceObservations
 };
 res.setHeader('Cache-Control','no-store');
 res.json({
  generatedAt,
  counts,
  sources:{
   ocm:{status:licenseData?'live':'unavailable',provider:licenseData?.provider||'New York State OCM / Open Data',source:licenseData?.source||null,fetchedAt:licenseData?.fetchedAt||null,records:licenseRows.length},
   news:{status:newsData?(newsData.stale?'stale':'live'):'unavailable',provider:newsData?.provider||'Public publisher RSS feeds',updatedAt:newsData?.updatedAt||null,feedCount:newsData?.feedCount??null,stale:Boolean(newsData?.stale)},
   strains:{status:dbCounts.strains>0?'database':staticCatalog.error?'unavailable':'static-fallback',provider:'Preroll strain catalog',records:counts.strainCatalog,backupRecords:counts.strainBackup},
   community:{status:pool?'database':'database_unavailable',provider:'Preroll PostgreSQL',posts:counts.forumPosts,reviews:counts.communityReviews},
   prices:{status:menuConfigured?'provider_configured':'not_configured',provider:APISH_API_KEY?'Dutchie via API.SH':CANNMENUS_API_TOKEN?'CannMenus':'No live menu provider configured',observations:counts.observedPriceRecords,budget:await apiShBudgetStatus(),refreshPolicy:'Per-retailer persistent cache; minimum 24-hour provider refresh interval; 900-credit monthly safety ceiling.',note:menuConfigured?'Menu availability depends on provider coverage and successful responses.':'The public OCM license feed does not publish retail product prices; no substitute prices are generated.'}
  },
  marketHistory:snapshots,
  methodology:{
   licenseCounts:'Current public OCM license rows, classified from published license type, status and operational status. License records are not confirmed store openings.',
   news:'Publisher RSS items are filtered for valid HTTPS source links and recent publication dates; a stale snapshot is labeled.',
   prices:'Only source-returned menu observations are counted. No estimated or sample prices are inserted.'
  }
 });
});

app.post('/api/signup',rateLimitAuth,async(req,res,next)=>{if(!pool)return res.status(503).json({error:'Database connection is pending.'});
 try{
  const username=String(req.body?.username||'').trim(),email=String(req.body?.email||'').trim().toLowerCase(),password=String(req.body?.password||'');
  if(!/^[A-Za-z0-9_]{3,24}$/.test(username)||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||password.length<12||Buffer.byteLength(password,'utf8')>128)return res.status(400).json({error:'Enter a valid username, email, and password between 12 and 128 bytes.'});
  const exists=await pool.query('SELECT 1 FROM users WHERE email=$1 OR username=$2 LIMIT 1',[email,username]);
  if(exists.rowCount)return res.status(409).json({error:'That username or email is already registered.'});
  const user={id:crypto.randomUUID(),username,email,password_hash:await bcrypt.hash(password,12)};
  await pool.query('INSERT INTO users(id,username,email,password_hash) VALUES($1,$2,$3,$4)',[user.id,user.username,user.email,user.password_hash]);
  await createSession(user.id,res);res.status(201).json({user:publicUser(user)});
 }catch(e){next(e)}
});
app.post('/api/login',rateLimitAuth,async(req,res,next)=>{if(!pool)return res.status(503).json({error:'Database connection is pending.'});
 try{
  const email=String(req.body?.email||'').trim().toLowerCase(),password=String(req.body?.password||'');
  if(!email||email.length>254||!password||Buffer.byteLength(password,'utf8')>128)return res.status(400).json({error:'Invalid login details.'});
  const q=await pool.query('SELECT * FROM users WHERE email=$1',[email]),user=q.rows[0];
  if(!user||!(await bcrypt.compare(password,user.password_hash)))return res.status(401).json({error:'Invalid email or password'});
  await createSession(user.id,res);res.json({user:publicUser(user)});
 }catch(e){next(e)}
});
app.get('/api/me',auth,(req,res)=>res.json({user:publicUser(req.user)}));
app.post('/api/logout',rateLimitAuth,async(req,res,next)=>{if(!pool)return res.json({ok:true});try{const raw=req.cookies?.pr_session;if(raw)await pool.query('DELETE FROM sessions WHERE token_hash=$1',[hashToken(raw)]);res.clearCookie('pr_session',{httpOnly:true,secure:true,sameSite:'none',path:'/'});res.json({ok:true})}catch(e){next(e)}});

app.get('/api/posts',async(req,res,next)=>{if(!pool)return res.json([]);try{const requested=Number.parseInt(req.query.limit,10),limit=Number.isInteger(requested)?Math.min(200,Math.max(1,requested)):100;const q=await pool.query('SELECT id,title,category,body,author,likes,EXTRACT(EPOCH FROM created_at)*1000 AS created FROM posts ORDER BY created_at DESC LIMIT $1',[limit]);res.json(q.rows)}catch(e){next(e)}});
app.post('/api/posts',rateLimitWrites,auth,async(req,res,next)=>{try{const title=String(req.body?.title||'').trim().slice(0,90),category=String(req.body?.category||'General').slice(0,40),body=String(req.body?.body||'').trim().slice(0,1000);if(!title||!body)return res.status(400).json({error:'Title and body required'});const q=await pool.query('INSERT INTO posts(title,category,body,author) VALUES($1,$2,$3,$4) RETURNING id,title,category,body,author,likes,EXTRACT(EPOCH FROM created_at)*1000 AS created',[title,category,body,req.user.username]);res.status(201).json(q.rows[0])}catch(e){next(e)}});
app.post('/api/posts/:id/like',rateLimitWrites,async(req,res,next)=>{if(!pool)return res.status(503).json({error:'Database connection is pending.'});const id=String(req.params.id||'');if(!/^[1-9][0-9]{0,17}$/.test(id))return res.status(400).json({error:'Invalid post ID.'});try{const q=await pool.query('UPDATE posts SET likes=likes+1 WHERE id=$1 RETURNING id,title,category,body,author,likes,EXTRACT(EPOCH FROM created_at)*1000 AS created',[id]);if(!q.rowCount)return res.status(404).json({error:'Not found'});res.json(q.rows[0])}catch(e){next(e)}});

app.get('/api/reviews',async(req,res,next)=>{if(!pool)return res.json([]);try{const requested=Number.parseInt(req.query.limit,10),limit=Number.isInteger(requested)?Math.min(200,Math.max(1,requested)):100;const q=await pool.query('SELECT id,strain,author,text,overall,burn,flavor,value,EXTRACT(EPOCH FROM created_at)*1000 AS created FROM reviews ORDER BY created_at DESC LIMIT $1',[limit]);res.json(q.rows)}catch(e){next(e)}});
app.post('/api/reviews',rateLimitWrites,auth,async(req,res,next)=>{try{const vals=['overall','burn','flavor','value'].map(k=>Number(req.body?.[k]));if(vals.some(v=>!Number.isInteger(v)||v<1||v>5))return res.status(400).json({error:'Scores must be 1 through 5.'});const strain=String(req.body?.strain||'').slice(0,80),text=String(req.body?.text||'').trim().slice(0,600);if(!strain||!text)return res.status(400).json({error:'Strain and review text required'});const q=await pool.query('INSERT INTO reviews(strain,author,text,overall,burn,flavor,value) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,strain,author,text,overall,burn,flavor,value,EXTRACT(EPOCH FROM created_at)*1000 AS created',[strain,req.user.username,text,...vals]);res.status(201).json(q.rows[0])}catch(e){next(e)}});


function rateLimitAnonymousTags(req,res,next){
 rateLimitWindow(req,res,next,{key:'anonymous-canvas',windowMs:60*1000,max:5,message:'Please wait before adding another note.'});
}
app.get('/api/cannabis-anonymous/tags',async(req,res,next)=>{
 if(!pool)return res.status(503).json({error:'The anonymous canvas database is temporarily unavailable.'});
 try{
  const q=await pool.query("SELECT id,message,color,strokes,EXTRACT(EPOCH FROM created_at)*1000 AS created FROM cannabis_anonymous_tags ORDER BY created_at DESC LIMIT 240");
  res.setHeader('Cache-Control','no-store');res.json({tags:q.rows});
 }catch(e){next(e)}
});
app.post('/api/cannabis-anonymous/tags',rateLimitAnonymousTags,async(req,res,next)=>{
 if(!pool)return res.status(503).json({error:'The anonymous canvas database is temporarily unavailable.'});
 try{
  const message=String(req.body?.message||'').trim().replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g,'').slice(0,240);
  const colors=['moss','cream','ember','lavender','sky','rose'];
  const color=colors.includes(req.body?.color)?req.body.color:'moss';
  const strokes=Array.isArray(req.body?.strokes)?req.body.strokes:[];
  if(strokes.length>350)return res.status(400).json({error:'This drawing is too large. Please simplify it.'});
  const cleanStrokes=[];
  for(const stroke of strokes){
   if(!stroke||!Array.isArray(stroke.points)||stroke.points.length<1||stroke.points.length>1200)continue;
   const rawColor=String(stroke.color||'').slice(0,16),width=Math.max(1,Math.min(24,Number(stroke.width)||4));
   const points=stroke.points.slice(0,1200).map(p=>({x:Math.max(0,Math.min(1,Number(p.x)||0)),y:Math.max(0,Math.min(1,Number(p.y)||0))}));
   cleanStrokes.push({color:/^#[0-9a-f]{3,8}$/i.test(rawColor)?rawColor:'#385d32',width,points});
  }
  if(message.length<1&&cleanStrokes.length<1)return res.status(400).json({error:'Draw something before adding it to the wall.'});
  const q=await pool.query('INSERT INTO cannabis_anonymous_tags(message,color,strokes) VALUES($1,$2,$3::jsonb) RETURNING id,message,color,strokes,EXTRACT(EPOCH FROM created_at)*1000 AS created',[message||'Anonymous drawing',color,JSON.stringify(cleanStrokes)]);
  res.status(201).json({tag:q.rows[0]});
 }catch(e){next(e)}
});
app.use((err,req,res,next)=>{
 const status=Number.isInteger(err.status)&&err.status>=400&&err.status<600?err.status:500;
 if(status>=500)console.error('API request failed:',req.method,req.path,err.message);
 else console.warn('Rejected API request:',req.method,req.path,err.message);
 if(res.headersSent)return next(err);
 res.status(status).json({error:status===413?'Request body is too large.':status===400?'Invalid request body.':'Server error'});
});
init().then(async()=>{
 if(pool)await registerMarketFeatures(app,{pool,auth,rateLimitWrites,cached,getNyLicenses,isActiveRetailLicense,publicDispensaryRecord,safeHttpUrl,fetchVerifiedStrainCatalog});
 await registerTerpenstein(app,{pool,rateLimitAsk,rateLimitFeedback,getCannabisNews,getNyLicenses,fetchVerifiedStrainCatalog});
 console.log('Dr. Terpenstein source-grounded intelligence engine registered.');
 const server=app.listen(PORT,()=>console.log('Preroll.org API listening on '+PORT));
  server.requestTimeout=30000;
  server.headersTimeout=15000;
  server.keepAliveTimeout=5000;
 if(pool&&process.env.STRAIN_SYNC_ON_EMPTY==='true'){
  try{
   const q=await pool.query('SELECT COUNT(*)::int AS count FROM strains');
   if(q.rows[0].count===0){
    console.log('Strain catalog is empty; starting initial Leafly/Weedmaps sync');
    const child=spawn(process.execPath,['strain-sync.js'],{cwd:__dirname,stdio:'inherit',detached:false});
    child.on('error',err=>console.error('Initial strain sync failed to start:',err));
   }
  }catch(e){console.error('Could not check strain catalog:',e)}
 }
 return server;
}).catch(err=>{console.error(err);process.exit(1)});
