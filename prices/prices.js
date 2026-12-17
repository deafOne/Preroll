(()=>{'use strict';
const API=String(window.PREROLL_CONFIG?.API_URL||'').replace(/\/+$/,'');
const $=id=>document.getElementById(id);
let coords=null,products=[],view='listings',snapshot=null,refreshTimer=null,loading=false,historyLoading=false,lastHistoryCheck=0;
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=n=>Number.isFinite(Number(n))?'$'+Number(n).toFixed(2):'—';
const safeUrl=v=>{try{const u=new URL(String(v));return u.protocol==='https:'?u.href:''}catch{return ''}};
const norm=v=>String(v||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
function weightGrams(value){
 const s=String(value||'').toLowerCase().replace(/\s/g,'');
 const fractions={'1/8oz':3.5,'⅛oz':3.5,'1/4oz':7,'¼oz':7,'1/2oz':14,'½oz':14,'1oz':28,'ounce':28,'1/8':3.5,'1/4':7,'1/2':14};
 if(fractions[s])return fractions[s];
 const g=s.match(/([0-9]*\.?[0-9]+)(g|gram|grams)$/);if(g)return Number(g[1]);
 const oz=s.match(/([0-9]*\.?[0-9]+)(oz|ounce|ounces)$/);if(oz)return Number(oz[1])*28.3495;
 return null;
}
function unitPrice(p){const g=weightGrams(p.weight);return g&&g>0&&Number.isFinite(p.price)?p.price/g:null}
function setStatus(message,kind='neutral'){const el=$('pcStatus');el.innerHTML='<span class="pc-pulse '+(kind==='live'?'live':kind==='warn'?'warn':'')+'"><i></i>'+esc(message)+'</span><span id="pcUpdated">'+(snapshot?'Snapshot '+new Date(snapshot.fetchedAt).toLocaleString():'No live price snapshot loaded')+'</span>'}
function setEmpty(message){$('pcResults').innerHTML='<div class="pc-empty">'+esc(message)+'</div>'}
function currentFilters(){
 const q=norm($('pcQuery').value),shop=$('pcShopFilter').value,max=Number($('pcMaxPrice').value),min=Number($('pcMinThc').value),minTerps=Number($('pcMinTerps')?.value),dealFilter=$('pcDealsFilter')?.value||'all';
 return products.filter(p=>(!q||norm([p.productName,p.brand,p.retailerName].join(' ')).includes(q))&&(!shop||p.retailerName===shop)&&(!Number.isFinite(max)||$('pcMaxPrice').value===''||p.price<=max)&&(!Number.isFinite(min)||$('pcMinThc').value===''||(p.thc!==null&&p.thc>=min))&&(!Number.isFinite(minTerps)||$('pcMinTerps').value===''||(p.totalTerpenes!==null&&p.totalTerpenes>=minTerps))&&(dealFilter==='all'||(dealFilter==='specials'?p.onSpecial:!p.onSpecial)));
}
function sorted(list){
 const mode=$('pcSort').value;return list.slice().sort((a,b)=>mode==='distance'?(a.distanceMiles??999)-(b.distanceMiles??999):mode==='thc'?(b.thc??-1)-(a.thc??-1):mode==='terpenes'?(b.totalTerpenes??-1)-(a.totalTerpenes??-1):mode==='unit'?(unitPrice(a)??Infinity)-(unitPrice(b)??Infinity):(a.price??Infinity)-(b.price??Infinity));
}
function median(values){const a=values.filter(Number.isFinite).sort((x,y)=>x-y);if(!a.length)return null;const m=Math.floor(a.length/2);return a.length%2?a[m]:(a[m-1]+a[m])/2}
function storeGroups(list){
 const map=new Map();for(const p of list){const k=p.retailerName||'Licensed retailer';if(!map.has(k))map.set(k,{name:k,items:[],distance:p.distanceMiles,address:p.address,city:p.city});map.get(k).items.push(p)}
 return [...map.values()].map(s=>{const units=s.items.map(unitPrice).filter(Number.isFinite);return {...s,lowest:Math.min(...s.items.map(x=>x.price)),lowestUnit:units.length?Math.min(...units):null,medianUnit:median(units),specials:s.items.filter(x=>x.onSpecial).length,average:s.items.reduce((n,x)=>n+x.price,0)/s.items.length}}).sort((a,b)=>(a.lowestUnit??Infinity)-(b.lowestUnit??Infinity));
}
function renderMetrics(list,groups){
 $('pcMetricProducts').textContent=list.length.toLocaleString();
 $('pcMetricShops').textContent=groups.length.toLocaleString();
 const bestUnit=list.map(p=>({p,value:unitPrice(p)})).filter(x=>x.value!==null).sort((a,b)=>a.value-b.value)[0];
 $('pcMetricBest').textContent=bestUnit?money(bestUnit.value):'—';
 $('pcMetricBestLabel').textContent=bestUnit?bestUnit.p.retailerName+' · '+(bestUnit.p.weight||'package size n/a'):'Unit weight not supplied';
 const medianUnit=median(list.map(unitPrice).filter(Number.isFinite));
 $('pcMetricAverage').textContent=medianUnit!==null?money(medianUnit):'—';
}
function renderStores(groups){
 const select=$('pcShopFilter'),previous=select.value;
 select.innerHTML='<option value="">All nearby shops</option>'+groups.map(s=>'<option value="'+esc(s.name)+'">'+esc(s.name)+'</option>').join('');
 if(groups.some(s=>s.name===previous))select.value=previous;
 const chosen=select.value;
 $('pcStores').innerHTML=groups.length?groups.map(s=>'<button type="button" class="pc-store '+(chosen===s.name?'active':'')+'" data-shop="'+esc(s.name)+'"><span><b>'+esc(s.name)+'</b><small>'+s.items.length+' listings'+(Number.isFinite(s.distance)?' · '+s.distance.toFixed(1)+' mi':'')+'</small></span><em>'+money(s.lowest)+'</em></button>').join(''):'<p class="pc-muted">No matched shops in this snapshot.</p>';
 $('pcStores').querySelectorAll('[data-shop]').forEach(btn=>btn.addEventListener('click',()=>{select.value=btn.dataset.shop;render()}));
}
function renderBars(groups){
 const top=groups.slice(0,8),max=Math.max(1,...top.map(s=>s.lowestUnit||0));
 $('pcPriceBars').innerHTML=top.length?top.map(s=>'<div class="pc-bar-row"><span class="pc-bar-name" title="'+esc(s.name)+'">'+esc(s.name)+'</span><div class="pc-bar-track"><div class="pc-bar-fill" style="width:'+Math.max(2,Math.round((s.lowestUnit||0)/max*100))+'%"></div></div><b class="pc-bar-value">'+(s.lowestUnit!==null?money(s.lowestUnit)+'/g':'—')+'</b></div>').join(''):'<p class="pc-muted">No price data yet.</p>';
}
function card(p,best){
 const url=safeUrl(p.productUrl),unit=unitPrice(p),place=[p.address,p.city].filter(Boolean).join(', ');
 const map=place?'https://www.google.com/maps/search/?api=1&query='+encodeURIComponent(place):'';
 const image=safeUrl(p.imageUrl),lab=safeUrl(p.labResultsUrl);
 const tags=[p.weight,p.strainType,p.thc!==null&&p.thc!==undefined?'THC '+p.thc+'%':'THC n/a',p.cbd!==null&&p.cbd!==undefined?'CBD '+p.cbd+'%':'',p.totalTerpenes!==null&&p.totalTerpenes!==undefined?'Terpenes '+p.totalTerpenes+'%':'',unit!==null?money(unit)+'/g':''].filter(Boolean);
 const terp=(Array.isArray(p.terpenes)?p.terpenes:[]).slice(0,4).map(t=>typeof t==='string'?t:(t.name||t.terpene||t.title||'')).filter(Boolean);
 const effects=Object.entries(p.effects&&typeof p.effects==='object'?p.effects:{}).sort((a,b)=>Number(b[1])-Number(a[1])).slice(0,3).map(([k])=>k);
 const specials=(Array.isArray(p.specials)?p.specials:[]).slice(0,2).map(x=>typeof x==='string'?x:(x.name||x.title||x.description||'')).filter(Boolean);
 const cannabinoids=(Array.isArray(p.cannabinoids)?p.cannabinoids:[]).slice(0,4).map(x=>typeof x==='string'?x:[x.name,x.value!==undefined?x.value+' '+(x.unit||''):null].filter(Boolean).join(' ')).filter(Boolean);
 const hasInventory=p.quantityAvailable!==null&&p.quantityAvailable!==undefined&&p.quantityAvailable!==''&&Number.isFinite(Number(p.quantityAvailable));const inventory=hasInventory?'Listed quantity: '+Number(p.quantityAvailable):'Inventory quantity not supplied';
 return '<article class="pc-card '+(best?'best':'')+'"><div class="pc-card-top"><span class="pc-brand">'+esc(p.brand||'Flower product')+'</span>'+(best?'<span class="pc-best">BEST UNIT VALUE</span>':'')+'</div>'+(image?'<img class="pc-card-image" src="'+esc(image)+'" alt="'+esc(p.productName||'Cannabis flower product')+'" loading="lazy" decoding="async">':'')+'<h3>'+esc(p.productName||'Unnamed flower')+'</h3><div class="pc-price-line"><strong class="pc-price">'+money(p.price)+'</strong>'+(p.onSpecial&&p.originalPrice!==null&&p.originalPrice>p.price?'<del class="pc-original-price">'+money(p.originalPrice)+'</del>':'')+'<span class="pc-unit">'+(unit!==null?money(unit)+' / gram':'unit price unavailable')+'</span></div><div class="pc-card-attributes">'+tags.map(x=>'<span>'+esc(x)+'</span>').join('')+'</div><div class="pc-card-badges">'+(p.onSpecial?'<span class="sale">ON SPECIAL'+(p.specialPrice!==null?' · '+money(p.specialPrice):'')+'</span>':'')+(hasInventory&&Number(p.quantityAvailable)>0?'<span>IN STOCK · '+esc(p.quantityAvailable)+'</span>':(hasInventory&&Number(p.quantityAvailable)===0?'<span>NO LISTED INVENTORY</span>':''))+'</div>'+(terp.length?'<p class="pc-card-chemistry"><strong>Terpenes:</strong> '+esc(terp.join(' · '))+'</p>':'')+(effects.length?'<p class="pc-card-chemistry"><strong>Reported effects:</strong> '+esc(effects.join(' · '))+'</p>':'')+(specials.length?'<p class="pc-card-chemistry"><strong>Offer:</strong> '+esc(specials.join(' · '))+'</p>':'')+(cannabinoids.length?'<p class="pc-card-chemistry"><strong>Cannabinoids:</strong> '+esc(cannabinoids.join(' · '))+'</p>':'')+'<div class="pc-retailer">'+esc(p.retailerName||'Licensed retailer')+'</div><p class="pc-muted">'+esc(place||'Address not supplied')+(Number.isFinite(p.distanceMiles)?' · '+p.distanceMiles.toFixed(1)+' mi away':'')+'</p><p class="pc-muted">Menu checked: '+esc(p.checkedAt?new Date(p.checkedAt).toLocaleString():'timestamp unavailable')+(p.lastMenuUpdatedAt?' · Product updated '+esc(new Date(p.lastMenuUpdatedAt).toLocaleDateString()):'')+' · '+esc(inventory)+'</p><div class="pc-card-actions">'+(url?'<a class="btn primary small" href="'+esc(url)+'" target="_blank" rel="noopener noreferrer">Open live menu ↗</a>':'<span class="pc-muted">Menu link unavailable</span>')+(lab?'<a class="pc-lab-link" href="'+esc(lab)+'" target="_blank" rel="noopener noreferrer">Lab results ↗</a>':'')+(map?'<a class="btn ghost small" href="'+map+'" target="_blank" rel="noopener noreferrer">Directions ↗</a>':'')+(p.productKey?'<a class="btn ghost small" href="../market-pulse/?productKey='+encodeURIComponent(p.productKey)+'&label='+encodeURIComponent(p.productName||'')+'">Price history / alert ↗</a>':'')+'</div></article>';
}

function renderCompare(list){
 const groups=new Map();for(const p of list){const key=[norm(p.brand),norm(p.productName),norm(p.weight)].join('|');if(!groups.has(key))groups.set(key,[]);groups.get(key).push(p)}
 const comparable=[...groups.values()].filter(g=>g.length>1).sort((a,b)=>Math.min(...a.map(x=>x.price))-Math.min(...b.map(x=>x.price)));
 if(!comparable.length){setEmpty('No exact product + package matches appear across multiple shops in the current results. Try a broader search or a larger radius.');return}
 $('pcResults').innerHTML=comparable.map(g=>{g.sort((a,b)=>a.price-b.price);const p=g[0];const diff=g[g.length-1].price-p.price;return '<section class="pc-compare-group"><h3>'+esc(p.brand||'')+' · '+esc(p.productName)+' · '+esc(p.weight||'size not listed')+'</h3>'+g.map((x,i)=>'<div class="pc-compare-row"><span>'+esc(x.retailerName)+'</span><strong>'+money(x.price)+'</strong><small>'+(i===0?'Lowest':('+'+money(x.price-p.price)))+'</small></div>').join('')+'<p class="pc-muted">Potential difference across these listed prices: '+money(diff)+'. Verify identical product, package and final checkout total.</p></section>'}).join('');
}
function renderIntelligence(list,groups){
 const unit=list.map(unitPrice).filter(Number.isFinite),low=unit.length?Math.min(...unit):null,high=unit.length?Math.max(...unit):null;
 const thc=list.map(p=>Number(p.thc)).filter(Number.isFinite),avgThc=thc.length?thc.reduce((a,b)=>a+b,0)/thc.length:null;
 const specials=list.filter(p=>p.onSpecial).length,inventory=list.reduce((n,p)=>n+(p.quantityAvailable!==null&&p.quantityAvailable!==undefined&&p.quantityAvailable!==''&&Number.isFinite(Number(p.quantityAvailable))?Number(p.quantityAvailable):0),0);
 $('pcIntelMetrics').innerHTML=[['Price spread',low!==null?money(low)+'–'+money(high)+'/g':'—'],['Average THC',avgThc!==null?avgThc.toFixed(1)+'%':'—'],['On special',specials.toLocaleString()+' / '+list.length],['Listed units',inventory?inventory.toLocaleString():'Not supplied']].map(x=>'<div><small>'+esc(x[0])+'</small><b>'+esc(x[1])+'</b></div>').join('');
 const buckets=[['Under $5/g',unit.filter(x=>x<5).length],['$5–10/g',unit.filter(x=>x>=5&&x<10).length],['$10–15/g',unit.filter(x=>x>=10&&x<15).length],['$15+/g',unit.filter(x=>x>=15).length]],max=Math.max(1,...buckets.map(x=>x[1]));
 $('pcPriceDistribution').innerHTML=unit.length?buckets.map(x=>'<div class="pc-dist-row"><span>'+x[0]+'</span><div class="pc-dist-track"><i style="width:'+Math.round(x[1]/max*100)+'%"></i></div><b>'+x[1]+'</b></div>').join(''):'<p class="pc-muted">Package weights are needed to calculate comparable $/g values.</p>';
 const terps=new Map();for(const p of list)for(const t of (Array.isArray(p.terpenes)?p.terpenes:[])){const name=typeof t==='string'?t:(t.name||t.terpene||t.title);if(name)terps.set(name,(terps.get(name)||0)+1)}
 const topTerps=[...terps].sort((a,b)=>b[1]-a[1]).slice(0,5);
 const effects=new Map();for(const p of list)for(const [name] of Object.entries(p.effects||{}))effects.set(name,(effects.get(name)||0)+1);
 const topEffects=[...effects].sort((a,b)=>b[1]-a[1]).slice(0,3);
 $('pcTerpeneSignals').innerHTML=topTerps.length||topEffects.length?[...topTerps.map(x=>['Terpene · '+x[0],x[1]+' listings']),...topEffects.map(x=>['Effect · '+x[0],x[1]+' listings'])].map(x=>'<div class="pc-signal-row"><span>'+esc(x[0])+'</span><b>'+esc(x[1])+'</b></div>').join(''):'<p class="pc-muted">This menu response did not supply terpene or effect attributes. Preroll does not infer chemistry.</p>';
 const top=groups.slice(0,7),maxShop=Math.max(1,...top.map(x=>x.lowestUnit||0));
 $('pcRetailerSpread').innerHTML=top.length?top.map(x=>'<div class="pc-spread-row"><span>'+esc(x.name)+'</span><b>'+(x.lowestUnit!==null?money(x.lowestUnit)+'/g':'n/a')+'</b><div class="pc-spread-track"><i style="width:'+Math.max(2,Math.round((x.lowestUnit||0)/maxShop*100))+'%"></i></div></div>').join(''):'<p class="pc-muted">No matched retailer data yet.</p>';
}

function render(){
 const list=sorted(currentFilters()),groups=storeGroups(list);
 renderMetrics(list,groups);renderStores(groups);renderBars(groups);renderIntelligence(list,groups);
 $('pcResultCount').textContent=list.length.toLocaleString()+' listings from '+groups.length.toLocaleString()+' matched retailers';
 $('pcExport').disabled=!list.length;
 if(view==='compare'){renderCompare(list);$('pcResultsTitle').textContent='Compare the same product';}
 else{$('pcResultsTitle').textContent='Live flower listings';const best=list.map(p=>({p,value:unitPrice(p)})).filter(x=>x.value!==null).sort((a,b)=>a.value-b.value)[0]?.p;$('pcResults').innerHTML=list.length?list.map(p=>card(p,best&&p===best)).join(''):'<div class="pc-empty">No listings match these filters. Try clearing filters or widening your search radius.</div>'}
}
async function loadHistoricalInsights(){
 if(!coords||!API||historyLoading||Date.now()-lastHistoryCheck<5*60*1000)return;
 historyLoading=true;lastHistoryCheck=Date.now();
 try{
  const params=new URLSearchParams({lat:String(coords.latitude),lng:String(coords.longitude),radius:$('pcRadius').value});
  const response=await fetch(API+'/api/market/insights?'+params.toString(),{cache:'no-store',signal:AbortSignal.timeout(20000)});
  if(!response.ok)throw new Error('Historical analytics HTTP '+response.status);
  const data=await response.json(),s=data.summary||{};
  const fmt=n=>Number.isFinite(Number(n))?Number(n).toLocaleString():'—';
  $('pcHistoryMetrics').innerHTML=[['Historical products',fmt(s.unique_products)],['Median price / gram',s.median_price_per_gram!==null&&s.median_price_per_gram!==undefined?money(s.median_price_per_gram):'—'],['Matched retailers',fmt(s.retailers)],['Observed menu rows',fmt(s.observations)]].map(x=>'<div><small>'+esc(x[0])+'</small><b>'+esc(x[1])+'</b></div>').join('');
  const trend=Array.isArray(data.trend)?data.trend.slice(-14):[],values=trend.map(x=>Number(x.median_price_per_gram)).filter(Number.isFinite),max=Math.max(1,...values);
  $('pcHistoryTrend').innerHTML=trend.length?trend.map(x=>{const value=Number(x.median_price_per_gram);const day=new Date(x.day).toLocaleDateString(undefined,{month:'numeric',day:'numeric'});return '<div class="pc-history-day" title="'+esc(day+' · median '+(Number.isFinite(value)?money(value)+'/g':'not available')+' · '+fmt(x.observations)+' observations')+'"><b>'+(Number.isFinite(value)?money(value):'—')+'</b><i style="height:'+Math.max(3,Math.round((Number.isFinite(value)?value:0)/max*72))+'px"></i><span>'+esc(day)+'</span></div>'}).join(''):'<p class="pc-muted">No historical trend yet. This chart fills as the same local market is checked on future days.</p>';
  $('pcHistoryUpdated').textContent='Latest stored observation: '+(s.latest_observation?new Date(s.latest_observation).toLocaleString():'none')+' · '+(data.windowDays||30)+'-day window';
  const historicTerps=Array.isArray(data.topTerpenes)?data.topTerpenes:[];
  if(historicTerps.length){
   const existing=$('pcTerpeneSignals').innerHTML;
   $('pcTerpeneSignals').innerHTML=historicTerps.map(t=>'<div class="pc-signal-row"><span>30-day terpene · '+esc(t.name||'Unspecified')+'</span><b>'+fmt(t.listings)+' listings</b></div>').join('')+existing;
  }
 }catch(error){
  $('pcHistoryUpdated').textContent='Historical analytics unavailable: '+(error.message||'request failed');
 }finally{historyLoading=false}
}

async function loadMenus(){
 if(loading)return;if(!coords){setStatus('Use location to find nearby licensed shops and current menu listings.');return}
 if(!API){setStatus('Preroll API URL is not configured.','warn');return}
 loading=true;$('pcLocate').disabled=true;$('pcRefresh').disabled=true;setStatus('Checking nearby retailer licenses and live Dutchie menus…');
 setEmpty('Fetching current menus. This can take a few seconds.');
 const params=new URLSearchParams({lat:String(coords.latitude),lng:String(coords.longitude),radius:$('pcRadius').value,query:$('pcQuery').value.trim()});
 try{
  const response=await fetch(API+'/api/market/flower?'+params.toString(),{cache:'no-store',signal:AbortSignal.timeout(90000)});
  const data=await response.json();
  if(!response.ok){
   if(data.code==='MENU_PROVIDER_AUTH_FAILED'){
    $('pcSetup').classList.remove('pc-hidden');
    setStatus('Menu provider rejected the saved API key. Live prices are paused until the key is refreshed.','warn');
    setEmpty('The live menu provider returned an authentication error. Replace the APISH_API_KEY value in the primary Render API service with a valid active free-tier key. No sample prices are shown.');
    return;
   }
   if(data.code==='MENU_PROVIDER_NOT_CONFIGURED'){
    products=[];snapshot=null;render();$('pcSetup').classList.remove('pc-hidden');
    setStatus('Live product pricing is not connected yet. OCM license data is separate from product menu prices.','warn');
    setEmpty('The comparison dashboard is ready, but no product prices are available until the free API.SH key is connected to the Render API service.');
    return;
   }
   throw new Error(data.error||'Menu provider request failed (HTTP '+response.status+').');
  }
  products=Array.isArray(data.products)?data.products:[];snapshot=data;
  $('pcSetup').classList.add('pc-hidden');
  if(data.stale){setStatus('Showing verified menu data with '+(data.staleMenuCount||0)+' stale retailer menus. Source as-of '+new Date(data.fetchedAt||Date.now()).toLocaleString()+'.','warn')}
  else setStatus((data.cacheState==='fresh-cache'?'Cached menu snapshot · ':'Fresh menu snapshot · ')+(data.provider||'verified menu source')+' · '+(data.coverage||'Dutchie retailers only')+(data.providerBudget?' · '+data.providerBudget.creditsUsed+'/'+data.providerBudget.monthlySafetyCap+' monthly safety credits':''),'live');
  $('pcUpdated').textContent='Fetched '+new Date(data.fetchedAt||Date.now()).toLocaleString();
  $('pcRefresh').disabled=false;render();
  if(!products.length)setEmpty('No matching live flower products were returned by the supported nearby retailer menus. Try another radius or search term.');
 }catch(error){
  setStatus(error.message||'Live menu data is temporarily unavailable.','warn');
  setEmpty('The menu feed could not be reached. No sample or estimated prices are shown. Retry when the provider is available.');
 }finally{loading=false;$('pcLocate').disabled=false;$('pcRefresh').disabled=false;loadHistoricalInsights()}
}

async function loadMarketOverview(){
 const state=$('pcOverviewState'),metrics=$('pcOverviewMetrics'),breakdown=$('pcLicenseBreakdown'),sources=$('pcSourceGrid'),updated=$('pcOverviewUpdated');
 if(!state||!API)return;
 state.textContent='Refreshing official license and live source status…';state.className='pc-overview-state';
 try{
  const r=await fetch(API+'/api/site/overview',{cache:'no-store',signal:AbortSignal.timeout(30000)});
  if(!r.ok)throw new Error('Market overview returned HTTP '+r.status);
  const data=await r.json(),c=data.counts||{},s=data.sources||{};
  const fmt=n=>Number.isFinite(Number(n))?Number(n).toLocaleString():'—';
  const values=[['Active OCM retailers',c.activeRetailLicenses,'Currently classified active'],['Total retail license records',c.retailLicenses,'Official OCM feed'],['Strain catalog',c.strainCatalog,'Catalog entries'],['Observed menu prices',c.observedPriceRecords,'Real saved menu observations']];
  metrics.innerHTML=values.map(x=>'<div class="pc-overview-card"><span>'+esc(x[0])+'</span><strong>'+fmt(x[1])+'</strong><small>'+esc(x[2])+'</small></div>').join('');
  const licenseTotal=Number(c.retailLicenses)||0,active=Number(c.activeRetailLicenses)||0,notOperational=Number(c.licensedNotOperational)||0,other=Math.max(0,licenseTotal-active-notOperational);
  const rows=[['Active / operational',active],['Other / non-active',notOperational],['Other / unconfirmed',other]];
  breakdown.innerHTML=rows.map(x=>'<div class="pc-license-row"><span>'+esc(x[0])+'</span><div class="pc-license-track"><i style="width:'+Math.max(0,Math.min(100,licenseTotal?x[1]/licenseTotal*100:0))+'%"></i></div><b>'+fmt(x[1])+'</b></div>').join('');
  const budget=s.prices?.budget;
  const sourceRows=[['OCM licenses',s.ocm],['Flower menus',s.prices],['Strain catalog',s.strains],['News feed',s.news],['API.SH monthly budget',budget?{status:fmt(budget.creditsUsed)+' / '+fmt(budget.monthlySafetyCap)+' reserved'}:{status:'unavailable'}]];
  sources.innerHTML=sourceRows.map(([label,item])=>{const status=String(item?.status||'unavailable').replaceAll('_',' '),good=['live','database','database fallback','static fallback'].includes(status),warn=status==='stale'||status==='provider configured'||status.includes('reserved');return '<div class="pc-source"><span>'+esc(label)+'</span><b class="'+(good?'ok':warn?'':'off')+'">'+esc(status)+'</b></div>'}).join('');
  const menuStatus=s.prices?.status||'unavailable',hasMenu=menuStatus==='live';
  state.textContent=hasMenu?'Market overview updated. Menu source reports live availability; use location below to query nearby listings.':'Official market data loaded. Live product pricing is '+(menuStatus==='provider_configured'?'configured but not yet confirmed with a live menu response':'currently unavailable')+'.';
  state.className='pc-overview-state '+(hasMenu?'ok':'warn');
  updated.textContent=new Date(data.fetchedAt||Date.now()).toLocaleString();
 }catch(error){state.textContent='Market overview unavailable: '+(error.message||'source request failed')+'. The local menu search can still be retried.';state.className='pc-overview-state warn'}
}
$('pcOverviewRefresh')?.addEventListener('click',loadMarketOverview);
loadMarketOverview();

function locate(){
 if(!navigator.geolocation){setStatus('This browser does not support location access.','warn');return}
 $('pcLocate').disabled=true;setStatus('Waiting for location permission…');
 navigator.geolocation.getCurrentPosition(position=>{
  coords={latitude:position.coords.latitude,longitude:position.coords.longitude};
  setStatus('Location received. Searching within '+$('pcRadius').value+' miles…','live');
  loadMenus();
  if(refreshTimer)clearInterval(refreshTimer);
  refreshTimer=setInterval(()=>{if(coords&&!document.hidden)loadMenus()},30*60*1000);
 },error=>{
  const messages={1:'Location permission was denied. Allow location in browser settings and retry.',2:'Your location could not be determined. Check device location services.',3:'Location lookup timed out. Retry when you have a clearer signal.'};
  setStatus(messages[error.code]||'Location could not be determined.','warn');$('pcLocate').disabled=false;
 },{enableHighAccuracy:false,timeout:15000,maximumAge:180000});
}
function exportCsv(){
 const list=sorted(currentFilters());if(!list.length)return;
 const cols=['productName','brand','retailerName','licenseNumber','address','city','weight','price','pricePerGram','thc','cbd','totalTerpenes','strainType','onSpecial','originalPrice','specialPrice','quantityAvailable','terpenes','cannabinoids','effects','specials','imageUrl','labResultsUrl','distanceMiles','checkedAt','productUrl'];
 const quote=v=>'"'+String(v??'').replace(/"/g,'""')+'"';
 const rows=[cols.join(','),...list.map(p=>cols.map(k=>quote(k==='pricePerGram'?unitPrice(p):(['terpenes','cannabinoids','effects','specials'].includes(k)?JSON.stringify(p[k]||{}):p[k]))).join(','))];
 const blob=new Blob([rows.join('\r\n')],{type:'text/csv;charset=utf-8'}),url=URL.createObjectURL(blob),a=document.createElement('a');
 a.href=url;a.download='preroll-local-flower-prices-'+new Date().toISOString().slice(0,10)+'.csv';document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(url);
}
function clearFilters(){$('pcQuery').value='';$('pcShopFilter').value='';$('pcMaxPrice').value='';$('pcMinThc').value='';$('pcMinTerps').value='';$('pcDealsFilter').value='all';$('pcSort').value='unit';render()}
$('pcLocate').addEventListener('click',locate);$('pcRefresh').addEventListener('click',loadMenus);$('pcExport').addEventListener('click',exportCsv);$('pcClear').addEventListener('click',clearFilters);
['pcQuery','pcSort','pcShopFilter','pcMaxPrice','pcMinThc','pcMinTerps','pcDealsFilter'].filter(id=>$(id)).forEach(id=>$(id).addEventListener(id==='pcQuery'?'input':'change',render));
$('pcRadius').addEventListener('change',()=>{if(coords)loadMenus()});
$('pcViewListings').addEventListener('click',()=>{view='listings';$('pcViewListings').classList.add('active');$('pcViewCompare').classList.remove('active');render()});
$('pcViewCompare').addEventListener('click',()=>{view='compare';$('pcViewCompare').classList.add('active');$('pcViewListings').classList.remove('active');render()});
$('menuBtn')?.addEventListener('click',()=>$('nav')?.classList.toggle('open'));
document.querySelector('.nav-dropdown-toggle')?.addEventListener('click',e=>{e.currentTarget.parentElement.classList.toggle('open');e.currentTarget.setAttribute('aria-expanded',e.currentTarget.parentElement.classList.contains('open'))});
$('year').textContent=new Date().getFullYear();
if(location.protocol!=='https:'&&location.hostname!=='localhost')setStatus('Location search requires a secure HTTPS connection.','warn');
})();