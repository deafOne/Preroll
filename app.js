window.PREROLL_CONFIG=window.PREROLL_CONFIG||{};
const API_URL=String(window.PREROLL_CONFIG.API_URL||'').replace(/\/+$/,'');
const hasApi=Boolean(API_URL);
const strains=[
{id:'gelato41',name:'Gelato 41',type:'Hybrid',thc:'22–28%',terpenes:['Caryophyllene','Limonene','Linalool'],effects:['Relaxed','Happy','Creative'],flavor:'Creamy citrus, pepper',desc:'Dessert-forward hybrid with a balanced reputation.',rating:4.7,accent:'#a987ff'},
{id:'blue-dream',name:'Blue Dream',type:'Sativa',thc:'18–24%',terpenes:['Myrcene','Pinene','Caryophyllene'],effects:['Happy','Creative','Focused'],flavor:'Berry, pine',desc:'Classic berry-forward cultivar often described as bright and easygoing.',rating:4.5,accent:'#72a6ff'},
{id:'gmo',name:'GMO',type:'Indica',thc:'24–31%',terpenes:['Caryophyllene','Myrcene','Limonene'],effects:['Relaxed','Sleepy'],flavor:'Savory, diesel, spice',desc:'Heavy, pungent profile with unmistakable savory notes.',rating:4.8,accent:'#b2ff70'},
{id:'jack-herer',name:'Jack Herer',type:'Sativa',thc:'18–23%',terpenes:['Terpinolene','Caryophyllene','Pinene'],effects:['Focused','Creative','Happy'],flavor:'Pine, spice, citrus',desc:'A bright aromatic profile associated with clear, energetic character.',rating:4.6,accent:'#ffcf65'},
{id:'wedding-cake',name:'Wedding Cake',type:'Hybrid',thc:'22–27%',terpenes:['Caryophyllene','Limonene','Myrcene'],effects:['Relaxed','Happy'],flavor:'Vanilla, pepper, earth',desc:'Dense dessert-style profile with sweet spice and earth.',rating:4.7,accent:'#ff99cf'},
{id:'northern-lights',name:'Northern Lights',type:'Indica',thc:'16–21%',terpenes:['Myrcene','Caryophyllene','Pinene'],effects:['Relaxed','Sleepy'],flavor:'Earth, pine, sweet',desc:'Old-school indica profile known for earthy pine and a mellow reputation.',rating:4.6,accent:'#68ffad'}
];
const store={get(k,d){try{return JSON.parse(localStorage.getItem(k))??d}catch{return d}},set(k,v){localStorage.setItem(k,JSON.stringify(v))}};
let currentUser=store.get('pr_user',null), posts=hasApi?[]:store.get('pr_posts',[
{id:1,title:'What makes a pre-roll actually premium?',category:'General',body:'Flower quality first, but construction and freshness make a huge difference too. What do you score?',author:'Jay',likes:14,created:Date.now()-8200000},
{id:2,title:'Best burn test: white ash or overhyped?',category:'Pre-Roll Reviews',body:'Curious what everyone actually uses to judge a clean, even burn.',author:'Mia',likes:9,created:Date.now()-4400000},
{id:3,title:'NY community check-in',category:'New York',body:'What are people reviewing lately? Keep it about legal products and actual experiences.',author:'NorthShore',likes:6,created:Date.now()-1900000}
]), reviews=hasApi?[]:store.get('pr_reviews',[]), saved=store.get('pr_saved',[]);
const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const strainPages={gelato41:'gelato-41', 'blue-dream':'blue-dream',gmo:'gmo','jack-herer':'jack-herer','wedding-cake':'wedding-cake','northern-lights':'northern-lights'};
function esc(s=''){return String(s??'').replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]))}
function toast(msg){const t=$('#toast');t.textContent=msg;t.classList.remove('hidden');setTimeout(()=>t.classList.add('hidden'),2200)}
function bindStrainActions(root){
 root.querySelectorAll('[data-open-strain]').forEach(button=>button.addEventListener('click',()=>window.openStrain(button.dataset.openStrain)));
 root.querySelectorAll('[data-toggle-save]').forEach(button=>button.addEventListener('click',()=>window.toggleSave(button.dataset.toggleSave)));
}
function renderStrains(query=''){
 const type=$('#typeFilter').value,effect=$('#effectFilter').value,q=query.toLowerCase();
 const list=strains.filter(s=>(type==='all'||s.type===type)&&(effect==='all'||s.effects.includes(effect))&&(!q||JSON.stringify(s).toLowerCase().includes(q)));
 $('#strainGrid').innerHTML=list.map(s=>{
  const accent=/^#[0-9a-f]{6}$/i.test(String(s.accent||''))?s.accent:'#9fe33b';
  const page=Object.prototype.hasOwnProperty.call(strainPages,s.id)?strainPages[s.id]:'';
  return `<article class="strain-card" style="--accent:${accent}"><div class="strain-meta"><span class="pill">${esc(s.type)}</span><span class="pill">THC ${esc(s.thc)}</span></div><h3>${esc(s.name)}</h3><div class="rating">★★★★★ <span class="muted">${esc(s.rating)}</span></div><p>${esc(s.desc)}</p><div class="strain-meta">${s.effects.map(x=>`<span class="pill">${esc(x)}</span>`).join('')}</div><div class="card-actions"><button type="button" class="btn ghost small" data-open-strain="${esc(s.id)}">Details & reviews</button>${page?`<a class="btn ghost small" href="strains/${esc(page)}.html">Strain page</a>`:""}<button type="button" class="btn small" data-toggle-save="${esc(s.id)}">${saved.includes(s.id)?'★ Saved':'☆ Save'}</button></div></article>`;
 }).join('')||'<p class="muted">No matches. Try another filter.</p>';
 bindStrainActions($('#strainGrid'));
 $('#strainCount').textContent=strains.length;
}
window.toggleSave=id=>{saved=saved.includes(id)?saved.filter(x=>x!==id):[...saved,id];store.set('pr_saved',saved);renderStrains($('#globalSearch').value);renderSaved();toast(saved.includes(id)?'Saved to your stash':'Removed from stash')}
function renderSaved(){
 const el=$('#savedList');
 el.innerHTML=saved.length?saved.map(id=>{const s=strains.find(x=>x.id===id);return s?`<div class="saved-item"><button type="button" class="text-btn" data-open-strain="${esc(s.id)}">${esc(s.name)}</button><button type="button" class="text-btn" data-toggle-save="${esc(s.id)}">×</button></div>`:''}).join(''):'<span class="muted">Nothing saved yet.</span>';
 bindStrainActions(el);
}
window.openStrain=async id=>{
 const s=strains.find(x=>x.id===id);if(!s)return;
 if(API_URL){try{const r=await fetch(API_URL+'/api/reviews?limit=200');if(r.ok)reviews=await r.json()}catch{}}
 const rs=reviews.filter(r=>r.strain===id||r.strain===s.name);
 showModal(`<p class="eyebrow">${esc(s.type)} • THC ${esc(s.thc)}</p><h2 style="font-size:2.7rem">${esc(s.name)}</h2><p>${esc(s.desc)}</p><p><strong>Flavor:</strong> ${esc(s.flavor)}</p><p><strong>Terpenes:</strong> ${esc(s.terpenes.join(', '))}</p><p><strong>Commonly reported:</strong> ${esc(s.effects.join(', '))}</p><h3>Community reviews</h3><div class="review-list">${rs.length?rs.map(r=>`<div class="review"><strong>${esc(r.author)}</strong> • ${esc(r.overall)}/5<p>${esc(r.text)}</p><small class="muted">Burn ${esc(r.burn)}/5 · Flavor ${esc(r.flavor)}/5 · Value ${esc(r.value)}/5</small></div>`).join(''):'<p class="muted">No reviews yet.</p>'}</div><hr style="border-color:#273029"><form id="reviewForm" class="form-stack"><h3>Add a review</h3><div class="score-row"><label>Overall<input name="overall" type="number" min="1" max="5" value="5"></label><label>Burn<input name="burn" type="number" min="1" max="5" value="5"></label><label>Flavor<input name="flavor" type="number" min="1" max="5" value="5"></label><label>Value<input name="value" type="number" min="1" max="5" value="4"></label></div><textarea name="text" maxlength="600" placeholder="What stood out?" required></textarea><button class="btn primary">Publish review</button></form>`);
 $('#reviewForm').onsubmit=async e=>{e.preventDefault();if(!currentUser)return showAuth('Create an account or log in before reviewing.');const f=new FormData(e.target);const payload={strain:id,text:f.get('text'),overall:+f.get('overall'),burn:+f.get('burn'),flavor:+f.get('flavor'),value:+f.get('value')};if(API_URL){try{const r=await fetch(API_URL+'/api/reviews',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'include',body:JSON.stringify(payload)});const data=await r.json();if(!r.ok)throw new Error(data.error||'Could not publish');reviews.unshift(data)}catch(err){return toast(err.message)}}else{reviews.unshift({...payload,author:currentUser.username,created:Date.now()});store.set('pr_reviews',reviews)}updateStats();openStrain(id);toast('Review published')}
}
async function renderPosts(){if(API_URL){try{const r=await fetch(API_URL+'/api/posts',{credentials:'include'});if(r.ok){posts=await r.json()}else{posts=[]}}catch{posts=[]}}posts.sort((a,b)=>b.created-a.created);$('#forumFeed').innerHTML=posts.map(p=>`<article class="post"><div class="forum-meta"><span class="pill">${esc(p.category)}</span><span class="pill">@${esc(p.author)}</span></div><h4>${esc(p.title)}</h4><p>${esc(p.body)}</p><div class="post-actions"><button onclick="likePost(${p.id})">▲ ${p.likes||0}</button><span>${new Date(p.created).toLocaleString()}</span></div></article>`).join('');$('#postCount').textContent=posts.length}
window.likePost=async id=>{if(API_URL){try{await fetch(API_URL+'/api/posts/'+id+'/like',{method:'POST',credentials:'include'});return renderPosts()}catch{return toast('Could not reach server')}}const p=posts.find(x=>x.id===id);if(p){p.likes=(p.likes||0)+1;store.set('pr_posts',posts);renderPosts()}}
async function renderNews(){
 const grid=$('#newsGrid');
 if(!API_URL){grid.innerHTML='<p class="muted">Live news feed is not configured.</p>';return}
 grid.innerHTML='<p class="muted">Loading the latest cannabis news…</p>';
 try{
  const r=await fetch(API_URL+'/api/news?latest=18',{credentials:'include',cache:'no-store'}),data=await r.json();
  if(!r.ok||!data.articles?.length){grid.innerHTML='<p class="muted">No live cannabis news is available right now.</p>';return}
  grid.innerHTML=data.articles.map(n=>{
   const when=n.publishedAt?new Date(n.publishedAt):null;
   const date=when&&!Number.isNaN(when.getTime())?when.toLocaleString():'Recent';
   return `<article class="news-card"><span class="source">${esc(n.source||'CANNABIS NEWS')}</span><h3>${esc(n.title||'Untitled')}</h3><p>${esc(n.description||'Latest cannabis industry, policy, market and culture coverage.')}</p><small class="muted">${esc(date)}</small><p><a class="btn ghost small" href="${esc(n.url||'#')}" target="_blank" rel="noopener noreferrer">Read source ↗</a></p></article>`;
  }).join('');
  const head=$('#news .section-head .muted');
  if(head)head.textContent=`Latest public cannabis news • updated ${new Date(data.updatedAt||Date.now()).toLocaleTimeString()}`;
 }catch{grid.innerHTML='<p class="muted">Live cannabis news is temporarily unavailable. Try again in a few minutes.</p>'}
}
function updateStats(){$('#reviewCount').textContent=reviews.length;$('#postCount').textContent=posts.length;$('#strainCount').textContent=strains.length}
async function loadStrainCatalog(){if(!API_URL)return;try{const r=await fetch(API_URL+'/api/strains?limit=20000',{credentials:'include',cache:'no-store'}),data=await r.json();if(!r.ok||!Array.isArray(data.strains)||!data.strains.length)return;const existing=new Set(strains.map(x=>x.name.toLowerCase()));data.strains.forEach(x=>{const name=String(x.name||'').trim().slice(0,180);if(!name||existing.has(name.toLowerCase()))return;existing.add(name.toLowerCase());const rawId=String(x.id||name.toLowerCase().replace(/[^a-z0-9]+/g,'-'));const safeId=rawId.toLowerCase().replace(/[^a-z0-9_-]/g,'-').slice(0,120)||name.toLowerCase().replace(/[^a-z0-9]+/g,'-');strains.push({id:safeId,name,type:String(x.type||'Unknown').slice(0,30),thc:'—',terpenes:[],effects:[],flavor:'',desc:'Catalog entry from '+String(x.source||'public strain index').slice(0,30)+'; chemistry and effects are not inferred.',rating:0,accent:'#9fe33b',source:String(x.source||'').slice(0,30)})});renderStrains($('#globalSearch').value||'');updateStats()}catch{}}
function showModal(html){$('#modalContent').innerHTML=html;$('#modal').classList.remove('hidden')}
async function apiRequest(path,options={}){const base=API_URL;const res=await fetch(base+path,{...options,credentials:'include',headers:{'Content-Type':'application/json',...(options.headers||{})}});let data={};try{data=await res.json()}catch{}if(!res.ok)throw new Error(data.error||'Request failed');return data}
async function showAuth(message=''){showModal('<p class="eyebrow">MEMBER ACCESS</p><h2 style="font-size:2.6rem">Join Preroll.org</h2>'+(message?'<p class="muted">'+esc(message)+'</p>':'')+'<div class="auth-tabs"><button id="signupTab" class="btn primary small">Sign up</button><button id="loginTab" class="btn ghost small">Log in</button></div><form id="authForm" class="form-stack"><input name="username" minlength="3" maxlength="24" pattern="[A-Za-z0-9_]{3,24}" placeholder="Username" required autocomplete="username"><input name="email" type="email" maxlength="254" placeholder="Email" required autocomplete="email"><input name="password" type="password" minlength="12" maxlength="128" placeholder="Password (12+ characters)" required autocomplete="new-password"><button class="btn primary">Create account</button><small>Your password is securely hashed on the server and never stored in your browser.</small></form>');let mode='signup',form=$('#authForm'),submit=form.querySelector('button'),name=form.querySelector('[name=username]');const render=()=>{submit.textContent=mode==='signup'?'Create account':'Log in';name.style.display=mode==='signup'?'':'none';name.required=mode==='signup';form.querySelector('[name=password]').autocomplete=mode==='signup'?'new-password':'current-password'};$('#signupTab').onclick=()=>{mode='signup';render()};$('#loginTab').onclick=()=>{mode='login';render()};form.onsubmit=async e=>{e.preventDefault();submit.disabled=true;try{const f=new FormData(form),data=await apiRequest('/api/'+mode,{method:'POST',body:JSON.stringify({username:String(f.get('username')||''),email:String(f.get('email')||''),password:String(f.get('password')||'')})});currentUser=data.user;store.set('pr_user',currentUser);syncAuth();$('#modal').classList.add('hidden');toast('Welcome, '+currentUser.username)}catch(err){toast(err.message)}finally{submit.disabled=false}}}
function syncAuth(){if(currentUser){$('#loginBtn').classList.add('hidden');$('#profileBtn').classList.remove('hidden');$('#profileBtn').textContent='@'+currentUser.username}else{$('#loginBtn').classList.remove('hidden');$('#profileBtn').classList.add('hidden')}}
function showProfile(){showModal(`<p class="eyebrow">PROFILE</p><h2 style="font-size:2.7rem">@${esc(currentUser.username)}</h2><div class="profile-grid"><p><strong>Email:</strong> ${esc(currentUser.email)}</p><p><strong>Saved strains:</strong> ${saved.length}</p><p><strong>Reviews:</strong> ${reviews.filter(r=>r.author===currentUser.username).length}</p><p><strong>Discussions:</strong> ${posts.filter(p=>p.author===currentUser.username).length}</p><button id="logout" class="btn ghost">Log out</button></div>`); $('#logout').onclick=async()=>{try{await apiRequest('/api/logout',{method:'POST'})}catch{}currentUser=null;localStorage.removeItem('pr_user');syncAuth();$('#modal').classList.add('hidden');toast('Logged out')}}
function aiAnswer(q){const x=q.toLowerCase();if(x.includes('limonene'))return 'Limonene is a terpene with a citrus-like aroma found in cannabis and many other plants. A terpene label describes chemistry and aroma; it does not guarantee a specific effect.';if(x.includes('quality')||x.includes('well-made')||x.includes('pre-roll'))return 'For a pre-roll review, check freshness, aroma, draw resistance, evenness of the burn, whether it can stay lit without constant correction, flavor through the session, flower quality, and value. Ash color alone is not a reliable quality test.';const matches=strains.filter(s=>s.effects.some(e=>x.includes(e.toLowerCase()))||x.includes(s.type.toLowerCase())||x.includes(s.name.toLowerCase()));if(matches.length)return `From this site's catalog, take a look at ${matches.slice(0,3).map(s=>s.name).join(', ')}. Their catalog tags match parts of your question. Treat those tags as community descriptors, not medical predictions.`;if(x.includes('terpene'))return 'Terpenes are aromatic compounds found across plants. In cannabis, common examples include myrcene, limonene, pinene and caryophyllene. They help describe aroma and chemistry, but individual effects are not guaranteed.';return 'I can search the local catalog by strain name, type, effects such as relaxed/focused/creative, or explain common terpenes. Try asking “Which catalog strains are focused?”'}
function initAgeGate(){const gate=$('#ageGate'),yes=$('#ageYes'),no=$('#ageNo'),message=$('#ageMessage');if(!gate||!yes||!no)return;if(localStorage.getItem('pr_age')==='yes')gate.classList.add('hidden');yes.onclick=()=>{try{localStorage.setItem('pr_age','yes')}catch{}gate.classList.add('hidden')};no.onclick=()=>{if(message)message.textContent='Sorry — this site is for adults 21+.'}}initAgeGate();
$('#menuBtn').onclick=()=>$('#nav').classList.toggle('open');$$('#nav a').forEach(a=>a.onclick=()=>$('#nav').classList.remove('open'));$('#loginBtn').onclick=()=>showAuth();$('#ctaJoin').onclick=()=>showAuth();$('#profileBtn').onclick=showProfile;$('#modalClose').onclick=()=>$('#modal').classList.add('hidden');$('#modal').onclick=e=>{if(e.target.id==='modal')$('#modal').classList.add('hidden')};
$('#heroSearch').onsubmit=e=>{e.preventDefault();renderStrains($('#globalSearch').value);location.hash='discover'};$('#typeFilter').onchange=()=>renderStrains($('#globalSearch').value);$('#effectFilter').onchange=()=>renderStrains($('#globalSearch').value);
async function loadNyMarket(query=''){
 if(!API_URL)return;
 const status=$('#nyMarketStatus'),grid=$('#nyMarketGrid');
 status.textContent='Loading live New York OCM license data…';
 try{
  const r=await fetch(API_URL+'/api/ny/licenses',{credentials:'include',cache:'no-store'}),data=await r.json();
  if(!r.ok)throw new Error();
  const q=query.toLowerCase();
  const rows=(data.licenses||[]).filter(x=>JSON.stringify(x).toLowerCase().includes(q)).slice(0,30);
  const fetched=data.fetchedAt?new Date(data.fetchedAt):new Date();
  const stamp=!Number.isNaN(fetched.getTime())?fetched.toLocaleTimeString():'now';
  status.innerHTML=`<strong>LIVE</strong> • ${data.activeCount??data.count??0} active records • ${data.adultUseRetailCount??0} adult-use retail records • updated ${esc(stamp)}`;
  grid.innerHTML=rows.map(x=>{
   const name=x.entity_name||x.business_name||x.dba||x.licensee_name||'Licensed business';
   const address=x.address||x.location_address||x.street_address||'';
   const city=x.city||x.location_city||'';
   const county=x.county||x.location_county||'';
   const type=x.license_type||x.license_category||x.type||'';
   const state=x.license_status||x.status||x.current_status||'';
   return `<article class="news-card"><span class="source">NY OCM / OPEN DATA</span><h3>${esc(name)}</h3><p>${esc([address,city,county].filter(Boolean).join(', '))}</p><small class="muted">${esc([type,state].filter(Boolean).join(' • '))}</small></article>`;
  }).join('')||'<p class="muted">No matching license records.</p>';
 }catch{status.textContent='New York license data is temporarily unavailable.';grid.innerHTML=''}
}
$('#nySearch').oninput=e=>loadNyMarket(e.target.value);$('#nyRefresh').onclick=()=>loadNyMarket($('#nySearch').value);
$('#postForm').onsubmit=async e=>{e.preventDefault();if(!currentUser)return showAuth('Log in before posting to the forum.');const p={id:Date.now(),title:$('#postTitle').value.trim(),category:$('#postCategory').value,body:$('#postBody').value.trim(),author:currentUser.username,likes:0,created:Date.now()};if(API_URL){try{const r=await fetch(API_URL+'/api/posts',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'include',body:JSON.stringify(p)});const data=await r.json();if(!r.ok)throw new Error(data.error||'Could not post');posts.unshift(data)}catch(err){return toast(err.message)}}else{posts.unshift(p);store.set('pr_posts',posts)}e.target.reset();renderPosts();toast('Discussion posted')};
$('#chatForm').onsubmit=e=>{e.preventDefault();const q=$('#chatInput').value.trim();if(!q)return;$('#chatMessages').insertAdjacentHTML('beforeend',`<div class="bubble user">${esc(q)}</div>`);$('#chatInput').value='';setTimeout(()=>{$('#chatMessages').insertAdjacentHTML('beforeend',`<div class="bubble bot">${esc(aiAnswer(q))}</div>`);$('#chatMessages').scrollTop=$('#chatMessages').scrollHeight},180)};$$('[data-prompt]').forEach(b=>b.onclick=()=>{$('#chatInput').value=b.dataset.prompt;$('#chatForm').requestSubmit()});
$('#costCalc').onsubmit=e=>{e.preventDefault();const price=+$('#packPrice').value,count=+$('#packCount').value,g=+$('#gramsEach').value;$('#costOut').textContent=`$${(price/count).toFixed(2)} each • $${(price/(count*g)).toFixed(2)} per gram`};$('#edibleCalc').onsubmit=e=>{e.preventDefault();const total=+$('#totalMg').value,n=+$('#servings').value;$('#edibleOut').textContent=`${(total/n).toFixed(1)} mg per listed serving`};
async function restoreSession(){if(!API_URL)return;try{const data=await apiRequest('/api/me');currentUser=data.user;store.set('pr_user',currentUser);syncAuth()}catch{currentUser=null;localStorage.removeItem('pr_user');syncAuth()}};
$('#year').textContent=new Date().getFullYear();renderStrains();loadStrainCatalog();renderPosts();renderNews();renderSaved();syncAuth();updateStats();restoreSession();loadNyMarket();setInterval(()=>{renderNews();loadNyMarket($('#nySearch').value)},10*60*1000);
