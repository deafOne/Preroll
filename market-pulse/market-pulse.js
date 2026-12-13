(()=> {
'use strict';
const API=String(window.PREROLL_CONFIG?.API_URL||'https://preroll-v2wf.onrender.com').replace(/\/+$/,'');
const $=id=>document.getElementById(id);
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function api(path,opts={}){
 const r=await fetch(API+path,{...opts,credentials:'include',headers:{Accept:'application/json','Content-Type':'application/json',...(opts.headers||{})},cache:'no-store'});
 const d=await r.json();if(!r.ok)throw Error(d.error||'Request failed');return d;
}
function status(el,message){el.textContent=message;el.className='mp-status';}
function renderLicense(rows){
 $('licenseResults').innerHTML=rows.map(x=>{
  const state=x.classification==='active'?'Active and operational':x.classification==='licensed_not_operational'?'Licensed — not yet operational':x.classification==='inactive'?'Inactive / adverse status':x.classification==='pending'?'Pending / provisional':'Status unconfirmed';
  const color=x.classification==='active'?'mp-good':x.classification==='inactive'?'mp-danger':'mp-warn';
  return '<article class="mp-card"><span class="mp-chip">'+esc(state)+'</span><h3>'+esc(x.name||'Name not published')+'</h3><p>'+esc([x.address,x.city,x.county,'NY',x.zip].filter(Boolean).join(', '))+'</p><p>License: '+esc(x.licenseNumber)+'<br>Type: '+esc(x.licenseType)+'<br>License status: '+esc(x.sourceStatus)+'<br>Operational status: '+esc(x.operationalStatus||'Not published')+'</p><strong class="'+color+'">'+esc(state)+'</strong></article>';
 }).join('');
}
$('licenseForm').addEventListener('submit',async e=>{
 e.preventDefault();status($('licenseStatus'),'Checking current OCM records…');$('licenseResults').innerHTML='';
 try{const d=await api('/api/ny/license-check?q='+encodeURIComponent($('licenseQuery').value));status($('licenseStatus'),d.matchCount+' matching record(s) · source checked '+new Date(d.checkedAt).toLocaleString()+'. '+d.message);renderLicense(d.dispensaries||[])}
 catch(err){status($('licenseStatus'),err.message)}
});
async function loadPulse(){
 try{
  const d=await api('/api/market-pulse');
  $('pulseTotal').textContent=Number(d.totalRetailLicenses).toLocaleString();
  $('pulseActive').textContent=Number(d.activeRetail).toLocaleString();
  $('pulseOther').textContent=Number(d.otherStatus).toLocaleString();$('pulseNotOperational').textContent=Number(d.licensedNotOperational||0).toLocaleString();
  status($('pulseStatus'),'OCM feed checked '+new Date(d.sourceFetchedAt).toLocaleString()+' · '+d.newLicenses7d+' published issue/creation dates within 7 days.');
  const h=d.history||[];
  $('pulseChart').innerHTML=h.length?h.map(x=>{
   const n=Number(x.active_retail)||0,base=Math.max(1,...h.map(y=>Number(y.active_retail)||0));
   return '<div class="mp-bar" style="height:'+Math.max(8,n/base*100)+'%"><small>'+esc(String(x.snapshot_day).slice(5))+'</small></div>';
  }).join(''):'<p class="mp-status">Daily history is being collected. Check back after the next daily snapshot.</p>';
  const w=await api('/api/market-pulse/weekly'),t=w.priceTrend||{};
  $('pulsePriceTrend').textContent=t.changePercent===null||t.changePercent===undefined?'—':(t.changePercent>0?'+':'')+t.changePercent+'%';
  $('pulseOpenings').textContent=w.newOpenings7d===null||w.newOpenings7d===undefined?'—':Number(w.newOpenings7d).toLocaleString();
  $('pulseMethod').textContent=w.note+' Opening dates: '+(w.openingDataSource||'not available')+'.';
 }catch(err){status($('pulseStatus'),err.message)}
}
$('matchForm').addEventListener('submit',async e=>{
 e.preventDefault();
 const terp=[...$('terpeneChoice').selectedOptions].map(o=>o.value).join(','),effect=$('effectChoice').value.trim();
 status($('matchStatus'),'Searching connected strain source…');$('matchResults').innerHTML='';
 try{
  const d=await api('/api/strain-match?terpenes='+encodeURIComponent(terp)+(effect?'&effect='+encodeURIComponent(effect):''));
  const rows=d.matches||[];status($('matchStatus'),rows.length+' source-profile match(es). '+d.note);
  $('matchResults').innerHTML=rows.map(x=>{
   const source=x.source_url?'<a class="text-link" href="'+esc(x.source_url)+'" target="_blank" rel="noopener noreferrer">Open source profile ↗</a>':'<span class="mp-chip">No source URL</span>';
   const labs=x.labLinks&&x.labLinks.length?'<p>Source lab links: '+x.labLinks.map(l=>'<a class="text-link" href="'+esc(l.url)+'" target="_blank" rel="noopener noreferrer">'+esc(l.label)+' ↗</a>').join(' · ')+'</p>':'<p class="mp-warn">No source-supplied COA / lot lab link found.</p>';
   const coa=x.coaSearchUrl?'<p><a class="text-link" href="'+esc(x.coaSearchUrl)+'" target="_blank" rel="noopener noreferrer">Search NY batch COAs for this strain ↗</a></p>':'';
   return '<article class="mp-card"><span class="mp-chip">'+esc(x.source||'Source profile')+'</span><h3>'+esc(x.strain_name)+'</h3><p>Terpenes: '+esc(JSON.stringify(x.terpenes||[]))+'<br>Reported effects: '+esc(JSON.stringify(x.effects??'Not reported'))+'<br>THC: '+esc(JSON.stringify(x.thc??'Not reported'))+'<br>CBD: '+esc(JSON.stringify(x.cbd??'Not reported'))+'</p>'+source+labs+coa+'</article>';
  }).join('')||'<p class="mp-status">No stored profiles matched. Missing data is not treated as a negative result.</p>';
 }catch(err){status($('matchStatus'),err.message)}
});
$('historyLoad').addEventListener('click',async()=>{
 const key=$('historyKey').value.trim();
 if(!/^[a-f0-9]{64}$/.test(key)){status($('historyStatus'),'Enter a valid product key from a live menu listing.');return}
 status($('historyStatus'),'Loading observed price history…');
 try{
  const d=await api('/api/market/prices/history?key='+encodeURIComponent(key)),rows=d.history||[];
  status($('historyStatus'),rows.length+' observed price record(s).');
  const svg=$('historyChart');svg.innerHTML='';
  const chartRows=rows.filter(x=>x.price_per_gram!==null&&x.price_per_gram!==undefined&&Number.isFinite(Number(x.price_per_gram)));
  if(chartRows.length>=2){const values=chartRows.map(x=>Number(x.price_per_gram)),min=Math.min(...values),max=Math.max(...values),range=Math.max(0.0001,max-min);const points=values.map((v,i)=>(30+i*540/(values.length-1))+','+(130-(v-min)/range*100)).join(' ');const line=document.createElementNS('http://www.w3.org/2000/svg','polyline');line.setAttribute('points',points);svg.appendChild(line);values.forEach((v,i)=>{const c=document.createElementNS('http://www.w3.org/2000/svg','circle');c.setAttribute('cx',30+i*540/(values.length-1));c.setAttribute('cy',130-(v-min)/range*100);c.setAttribute('r',3.5);svg.appendChild(c)})}else{const label=document.createElementNS('http://www.w3.org/2000/svg','text');label.setAttribute('x','300');label.setAttribute('y','85');label.setAttribute('fill','#aeb9b0');label.setAttribute('text-anchor','middle');label.textContent='Not enough weight-normalized observations to chart';svg.appendChild(label)}
  $('historyResults').innerHTML=rows.length?'<table class="mp-table"><thead><tr><th>Observed</th><th>Retailer</th><th>Price</th><th>$/g</th></tr></thead><tbody>'+rows.map(x=>'<tr><td>'+esc(new Date(x.observed_at).toLocaleDateString())+'</td><td>'+esc(x.retailer_name)+'</td><td>$'+Number(x.price).toFixed(2)+'</td><td>'+(x.price_per_gram?'$'+Number(x.price_per_gram).toFixed(2):'—')+'</td></tr>').join('')+'</tbody></table>':'<p class="mp-status">No observations yet. History begins when real live menu listings are fetched.</p>';
 }catch(err){status($('historyStatus'),err.message)}
});
$('alertSave').addEventListener('click',async()=>{
 const key=$('alertKey').value.trim(),label=$('alertLabel').value.trim(),target=Number($('alertTarget').value);
 status($('alertStatus'),'Saving to your Preroll account…');
 try{const d=await api('/api/market/price-alerts',{method:'POST',body:JSON.stringify({productKey:key,productLabel:label,targetPrice:target})});status($('alertStatus'),'Saved alert for '+d.alert.product_label+' below $'+Number(d.alert.target_price).toFixed(2)+'. Delivery: in-app watchlist only.')}
 catch(err){status($('alertStatus'),err.message+' Sign in at the forum and retry.')}
});
function decodeVapidKey(value){
 const padding='='.repeat((4-value.length%4)%4);
 const base64=(value+padding).replace(/-/g,'+').replace(/_/g,'/');
 const raw=atob(base64),out=new Uint8Array(raw.length);
 for(let i=0;i<raw.length;i++)out[i]=raw.charCodeAt(i);
 return out;
}
if(!('serviceWorker'in navigator)||!('PushManager'in window)||!('Notification'in window)){
 $('enablePush').disabled=true;$('enablePush').textContent='Browser push unavailable';
}
$('enablePush').addEventListener('click',async()=>{
 status($('alertStatus'),'Requesting browser notification permission…');
 try{
  if(!('serviceWorker'in navigator)||!('PushManager'in window)||!('Notification'in window))throw Error('This browser does not support Web Push.');
  const keyData=await api('/api/market/push/public-key');
  const permission=await Notification.requestPermission();
  if(permission!=='granted')throw Error('Browser notifications were not permitted.');
  const registration=await navigator.serviceWorker.register('/service-worker.js',{scope:'/'});
  let subscription=await registration.pushManager.getSubscription();
  if(!subscription)subscription=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:decodeVapidKey(keyData.publicKey)});
  await api('/api/market/push/subscribe',{method:'POST',body:JSON.stringify({subscription})});
  status($('alertStatus'),'Browser deal alerts enabled on this device. Keep your Preroll account signed in when saving price targets.');
 }catch(err){status($('alertStatus'),err.message+' Sign in at the forum and retry.')}
});
$('loadAlerts').addEventListener('click',async()=>{
 status($('alertStatus'),'Loading your saved alerts…');
 try{
  const d=await api('/api/market/price-alerts'),alerts=d.alerts||[],events=d.events||[];
  const alertCards=alerts.map(a=>'<article class="mp-card"><h3>'+esc(a.product_label)+'</h3><p>Target: below $'+Number(a.target_price).toFixed(2)+' · '+(a.active?'Active':'Paused')+'</p></article>').join('');
  const eventCards=events.map(x=>'<article class="mp-card"><span class="mp-chip mp-good">Deal threshold reached</span><h3>'+esc(x.product_label)+'</h3><p>Observed $'+Number(x.price).toFixed(2)+' at '+esc(x.retailer_name||'retailer')+' · '+esc(new Date(x.observed_at).toLocaleString())+'</p></article>').join('');
  $('alertList').innerHTML=alertCards+eventCards||'<p class="mp-status">No alerts or deal events yet.</p>';
  status($('alertStatus'),d.delivery);
 }catch(err){status($('alertStatus'),err.message+' Sign in at the forum and retry.')}
});
$('reviewLookupForm').addEventListener('submit',async e=>{
 e.preventDefault();status($('reviewStatus'),'Loading retailer and product reviews…');
 try{
  const q=new URLSearchParams();if($('lookupLicense').value.trim())q.set('license',$('lookupLicense').value.trim());if($('lookupProduct').value.trim())q.set('product',$('lookupProduct').value.trim());
  const d=await api('/api/community/product-reviews?'+q.toString()),rows=d.reviews||[];
  $('reviewResults').innerHTML=rows.map(r=>'<article class="mp-card"><span class="mp-chip">'+(r.purchase_verified?'Verified purchase':'Community review · purchase unverified')+'</span><h3>'+esc(r.product_name||r.strain||'Product review')+'</h3><p>'+esc(r.text)+'</p><p>By '+esc(r.author)+' · '+Number(r.overall)+'/5 · '+esc(new Date(r.created_at).toLocaleDateString())+'</p></article>').join('')||'<p class="mp-status">No reviews found for this retailer/product.</p>';
  status($('reviewStatus'),d.verification);
 }catch(err){status($('reviewStatus'),err.message)}
});
$('reviewForm').addEventListener('submit',async e=>{
 e.preventDefault();status($('reviewStatus'),'Submitting community review…');
 const score=Number($('reviewOverall').value),burn=Number($('reviewBurn').value),flavor=Number($('reviewFlavor').value),value=Number($('reviewValue').value);
 try{
  const d=await api('/api/community/product-reviews',{method:'POST',body:JSON.stringify({licenseNumber:$('reviewLicense').value,productName:$('reviewProduct').value,strain:$('reviewStrain').value,text:$('reviewText').value,overall:score,burn:burn,flavor:flavor,value:value})});
  status($('reviewStatus'),d.notice);e.target.reset();
 }catch(err){status($('reviewStatus'),err.message+' Sign in at the forum and retry.')}
});
document.querySelectorAll('[data-copy]').forEach(b=>b.addEventListener('click',async()=>{
 try{await navigator.clipboard.writeText(b.dataset.copy.replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&quot;','"').replaceAll('&amp;','&'));b.textContent='Copied'}
 catch{b.textContent='Copy unavailable'}
}));
$('menuBtn')?.addEventListener('click',()=>$('nav')?.classList.toggle('open'));
document.querySelector('.nav-dropdown-toggle')?.addEventListener('click',e=>{e.currentTarget.parentElement.classList.toggle('open');e.currentTarget.setAttribute('aria-expanded',e.currentTarget.parentElement.classList.contains('open'))});
const params=new URLSearchParams(location.search),productKey=params.get('productKey')||'',productLabel=params.get('label')||'',licenseQuery=params.get('license')||'';
if(productKey){$('historyKey').value=productKey;$('alertKey').value=productKey;$('alertLabel').value=productLabel;setTimeout(()=>$('historyLoad').click(),0)}
if(licenseQuery){$('licenseQuery').value=licenseQuery;setTimeout(()=>$('licenseForm').requestSubmit(),0)}
$('year').textContent=new Date().getFullYear();
loadPulse();
})();