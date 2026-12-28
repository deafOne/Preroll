'use strict';
const API_URL=String((window.PREROLL_CONFIG&&window.PREROLL_CONFIG.API_URL)||'').replace(/\/+$/,'');
const $=s=>document.querySelector(s),PAGE_SIZE=24;
let catalog=[],page=1,currentRows=[],activeTrigger=null;
const failedImages=new Set();
function esc(s=''){return String(s).replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]))}
function normalize(s=''){return String(s).normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim()}
function cleanStrainName(value,id=''){let name=String(value||'').replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/&amp;/gi,'&').replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'").replace(/\s+/g,' ').trim();if(!name||/@font-face|font-family\s*:|url\s*\(|\.woff2?\b/i.test(name))name=String(id||'').replace(/\.(?:html?|json)$/i,'').split(/[-_]+/).filter(Boolean).map(x=>x.length<=3?x.toUpperCase():x[0].toUpperCase()+x.slice(1)).join(' ');return name.slice(0,180)}
function junkStarTitle(name=''){return /\b\d+(?:\.\d+)?\s*stars?\b|\b0\s*[-–—]\s*\*\s*stars?\b/i.test(String(name))}
function displayValue(value){
 if(value===null||value===undefined||value==='')return '';
 if(Array.isArray(value))return value.map(displayValue).filter(Boolean).join(', ');
 if(typeof value==='object'){
  if(value.min!=null||value.max!=null){const range=[value.min,value.max].filter(x=>x!=null).join('–');return range+(value.unit?' '+value.unit:'')}
  if(value.value!=null)return String(value.value)+(value.unit?' '+value.unit:'');
  return Object.entries(value).map(([k,v])=>{const d=displayValue(v);return d?k.replace(/_/g,' ')+': '+d:''}).filter(Boolean).join(' · ');
 }
 return String(value);
}
function percentValue(value){const v=displayValue(value);if(!v)return '';return /%|percent|mg\s*\//i.test(v)||!/^\s*\d+(?:\.\d+)?(?:\s*[–-]\s*\d+(?:\.\d+)?)?\s*$/.test(v)?v:v+'%'}
function fact(label,value){const v=displayValue(value);return v?'<div class="strain-fact"><span>'+esc(label)+'</span><strong>'+esc(v)+'</strong></div>':''}
function formatDate(value){if(!value)return 'Not supplied';const d=new Date(value);return Number.isNaN(d.getTime())?'Not supplied':d.toLocaleDateString(undefined,{year:'numeric',month:'short',day:'numeric'})}
function profileReady(s){const p=s.profile||{};return Boolean(s.name&&p.description&&p.description.length>=20&&p.thc!==null&&p.thc!==undefined&&p.cbd!==null&&p.cbd!==undefined&&p.terpenes&&displayValue(p.terpenes)&&p.imageUrl&&p.imagePageUrl&&p.imageLicense&&p.sourceUrl&&p.additionalFields?.evidenceVerified===true)}
function filtered(){const q=$('#strainSearch').value.trim().toLowerCase(),type=$('#typeFilter').value,source=$('#sourceFilter').value;return catalog.filter(s=>{const name=cleanStrainName(s.name,s.id);return !failedImages.has(String(s.id))&&profileReady(s)&&name&&!junkStarTitle(name)&&(!q||name.toLowerCase().includes(q)||String(s.id||'').toLowerCase().includes(q))&&(type==='all'||s.type===type)&&(source==='all'||s.source===source)}).sort((a,b)=>cleanStrainName(a.name,a.id).localeCompare(cleanStrainName(b.name,b.id)))}
function cardMarkup(s,i){const p=s.profile;return '<article class="strain-card strain-card-rich" data-strain-id="'+esc(s.id)+'"><div class="strain-photo-wrap"><img class="strain-photo" src="'+esc(p.imageUrl)+'" alt="'+esc(p.imageAlt||s.name+' strain photograph')+'" loading="lazy" decoding="async"></div><div class="strain-card-body"><div class="strain-meta"><span class="pill">'+esc(s.type||'Type not stated')+'</span><span class="pill">Evidence verified</span></div><h3>'+esc(s.name)+'</h3><p class="strain-description muted">'+esc(p.description)+'</p><div class="strain-facts">'+fact('THC',percentValue(p.thc))+fact('CBD',percentValue(p.cbd))+fact('Terpenes',p.terpenes)+'</div><div class="card-actions"><button class="btn primary small" type="button" data-open-strain="'+i+'">Explore strain</button></div></div></article>'}
function ensureModal(){const modal=$('#strainModal');if(!modal)return null;const close=$('#strainModalClose');if(close&&!close.dataset.bound){close.dataset.bound='1';close.addEventListener('click',closeModal)}if(!modal.dataset.bound){modal.dataset.bound='1';modal.addEventListener('click',e=>{if(e.target===modal)closeModal()});document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!modal.hidden)closeModal()})}return modal}
function modalFacts(p){
 const rows=[
  fact('THC',percentValue(p.thc)),fact('CBD',percentValue(p.cbd)),fact('Terpene profile',p.terpenes),
  fact('Genetics / lineage',p.genetics),fact('Breeder',p.breeder),fact('Reported effects',p.effects),
  fact('Flavor',p.flavor),fact('Aroma',p.aroma),fact('Flowering time',p.flowering),
  fact('Yield',p.yield),fact('Data provider',p.provider),fact('Source updated',formatDate(p.updatedAt)),
  ...Object.entries(p.additionalFields||{}).filter(([k])=>k!=='evidenceVerified').map(([k,v])=>fact(k.replace(/_/g,' '),v))
 ].filter(Boolean);
 return rows.join('');
}
function openModal(s,trigger){
 const modal=ensureModal();if(!modal)return;
 const p=s.profile;activeTrigger=trigger||document.activeElement;
 const body=$('#strainModalBody');
 body.innerHTML='<div class="strain-modal-hero"><img class="strain-modal-photo" src="'+esc(p.imageUrl)+'" alt="'+esc(p.imageAlt||s.name+' strain photograph')+'"><div class="strain-modal-heading"><p class="eyebrow">EVIDENCE-VERIFIED STRAIN PROFILE</p><h2 id="strainModalTitle">'+esc(s.name)+'</h2><p>'+esc(s.type||'Classification not stated')+'</p><p class="strain-modal-description">'+esc(p.description)+'</p></div></div><div class="strain-modal-section"><h3>Cannabinoids & terpene profile</h3><div class="strain-facts strain-modal-facts">'+modalFacts(p)+'</div></div><div class="strain-modal-section"><h3>Photograph & source records</h3><p class="muted">Photo: <a href="'+esc(p.imagePageUrl)+'" target="_blank" rel="noopener noreferrer">'+esc(p.imageArtist||'Image contributor')+'</a> · '+esc(p.imageLicense||'License details')+'</p><p class="muted">Strain profile: <a href="'+esc(p.sourceUrl)+'" target="_blank" rel="noopener noreferrer">Open original source ↗</a></p><p class="muted">Profile checked: '+esc(formatDate(p.fetchedAt||p.updatedAt))+'</p></div><p class="strain-modal-note">Reference cultivar data can vary between growers and batches. For a specific product, use the batch-matched Certificate of Analysis (COA); this profile is not a substitute for it.</p>';
 modal.hidden=false;modal.setAttribute('aria-hidden','false');document.body.classList.add('strain-modal-open');$('#strainModalClose').focus();
 const img=body.querySelector('.strain-modal-photo');img.addEventListener('error',()=>{failedImages.add(String(s.id));closeModal();render();$('#status').textContent='A photo could not be loaded; that strain has been temporarily withheld.'},{once:true});
}
function closeModal(){const modal=$('#strainModal');if(!modal||modal.hidden)return;modal.hidden=true;modal.setAttribute('aria-hidden','true');document.body.classList.remove('strain-modal-open');if(activeTrigger&&typeof activeTrigger.focus==='function')activeTrigger.focus();activeTrigger=null}
function render(){
 const all=filtered(),pages=Math.max(1,Math.ceil(all.length/PAGE_SIZE));page=Math.min(page,pages);
 const start=(page-1)*PAGE_SIZE;currentRows=all.slice(start,start+PAGE_SIZE);
 $('#resultTitle').textContent=all.length+' verified strains';$('#resultCount').textContent=all.length+' approved profiles · page '+page+' of '+pages;
 $('#strainGrid').innerHTML=currentRows.length?currentRows.map(cardMarkup).join(''):'<div class="strain-empty"><h3>No fully verified strains are ready yet.</h3><p>Strains remain hidden until exact-name source data, THC, CBD, terpenes, a description, and a licensed strain-matched photograph are all confirmed.</p></div>';
 $('#strainGrid').querySelectorAll('[data-open-strain]').forEach(button=>button.addEventListener('click',()=>openModal(currentRows[Number(button.dataset.openStrain)],button)));
 $('#strainGrid').querySelectorAll('.strain-photo').forEach(img=>img.addEventListener('error',()=>{const card=img.closest('.strain-card');if(card)failedImages.add(String(card.dataset.strainId||''));render();$('#status').textContent='A photo could not be loaded; the affected strain was withheld.'},{once:true}));
 const pager=[];if(page>1)pager.push('<button class="btn ghost small" data-page="'+(page-1)+'">← Previous</button>');if(page<pages)pager.push('<button class="btn small" data-page="'+(page+1)+'">Next →</button>');$('#pager').innerHTML=pager.join('');
 $('#pager').querySelectorAll('[data-page]').forEach(b=>b.onclick=()=>{page=Number(b.dataset.page);render();window.scrollTo({top:0,behavior:'smooth'})});
}
async function load(){
 try{
  if(!API_URL)throw new Error('Verified strain API is not configured');
  const response=await fetch(API_URL+'/api/strains/published?limit=20000',{cache:'no-store',headers:{Accept:'application/json'}});
  const data=await response.json();
  if(!response.ok)throw new Error(data.error||'Verified strain data unavailable');
  catalog=(Array.isArray(data.strains)?data.strains:[]).map(s=>({...s,name:cleanStrainName(s.name,s.id)})).filter(profileReady);
  const sf=$('#sourceFilter');
  for(const src of [...new Set(catalog.map(x=>x.source).filter(Boolean))].sort()){
   if(![...sf.options].some(o=>o.value===src)){const op=document.createElement('option');op.value=src;op.textContent=src;sf.appendChild(op)}
  }
  const q=data.coverage?.queue||{},waiting=Math.max(0,Number(q.total||0)-Number(q.complete||0));
  $('#status').textContent=catalog.length.toLocaleString()+' evidence-verified profiles published · '+waiting.toLocaleString()+' catalog records still withheld pending complete evidence';
  render();
 }catch(e){
  $('#status').textContent='Verified strain directory temporarily unavailable';
  $('#strainGrid').innerHTML='<div class="strain-empty"><h3>Verified profiles could not be loaded.</h3><p>No unverified strain names or placeholder photos are being displayed. Please retry shortly.</p></div>';
  console.error('Strain directory load failed:',e);
 }
}
$('#strainSearch').addEventListener('input',()=>{page=1;render()});$('#typeFilter').addEventListener('change',()=>{page=1;render()});$('#sourceFilter').addEventListener('change',()=>{page=1;render()});
$('#menuBtn').addEventListener('click',()=>$('#nav').classList.toggle('open'));$('#year').textContent=new Date().getFullYear();ensureModal();load();
