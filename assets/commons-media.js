'use strict';
(function(){
  const API='https://commons.wikimedia.org/w/api.php';
  const memory=new Map();
  const usedGuideFiles=new Set();
  const esc=s=>String(s||'').replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
  const plain=s=>String(s||'').replace(/<[^>]*>/g,' ').replace(/&nbsp;/gi,' ').replace(/&amp;/gi,'&').replace(/&quot;/gi,'"').replace(/&#39;/gi,"'").replace(/\s+/g,' ').trim();
  const norm=s=>plain(s).normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
  function searchUrl(query){return 'https://commons.wikimedia.org/w/index.php?search='+encodeURIComponent(query)+'&title=Special:MediaSearch&type=image';}
  async function search(query){
    const key=norm(query);
    if(memory.has(key))return memory.get(key);
    try{
      const saved=sessionStorage.getItem('pr_commons_v2_'+key);
      if(saved){
        const parsed=JSON.parse(saved);
        if(parsed&&Date.now()-parsed.savedAt<7*24*60*60*1000&&Array.isArray(parsed.pages)){
          memory.set(key,parsed.pages);
          return parsed.pages;
        }
      }
    }catch(error){}
    try{
      const params=new URLSearchParams({action:'query',generator:'search',gsrsearch:'filetype:bitmap '+query,gsrnamespace:'6',gsrlimit:'20',prop:'imageinfo',iiprop:'url|extmetadata',iiurlwidth:'1200',format:'json',origin:'*',maxlag:'5'});
      const response=await fetch(API+'?'+params.toString(),{headers:{Accept:'application/json'},signal:AbortSignal.timeout(12000)});
      if(!response.ok)throw new Error('Commons HTTP '+response.status);
      const data=await response.json();
      const pages=Object.values(data.query?.pages||{}).map(page=>{
        const info=page.imageinfo?.[0]||{},meta=info.extmetadata||{};
        const artist=plain(meta.Artist?.value||meta.Credit?.value||'');
        const license=plain(meta.LicenseShortName?.value||meta.UsageTerms?.value||'License details on source page');
        return {title:page.title||'',url:info.thumburl||info.url||'',pageUrl:info.descriptionurl||'',artist,license,description:plain(meta.ImageDescription?.value||'')};
      }).filter(x=>x.url&&x.pageUrl);
      memory.set(key,pages);
      try{sessionStorage.setItem('pr_commons_v2_'+key,JSON.stringify({savedAt:Date.now(),pages}));}catch(error){}
      return pages;
    }catch(error){return [];}
  }
  function attribution(item){
    const by=item.artist?' · '+esc(item.artist):'';
    const license=item.license?' · '+esc(item.license):'';
    return '<p class="commons-attribution">Image: <a href="'+esc(item.pageUrl)+'" target="_blank" rel="noopener noreferrer">Wikimedia Commons</a>'+by+license+'</p>';
  }
  function hash(value){
    let h=2166136261;
    for(const ch of String(value||'')){h^=ch.charCodeAt(0);h=Math.imul(h,16777619);}
    return h>>>0;
  }
  function topicIllustration(title,category,uniqueKey){
    const seed=hash(uniqueKey||title+'|'+category),hue=105+(seed%95),hue2=(hue+48+(seed%35))%360;
    const angle=seed%360,scale=.72+((seed>>>8)%45)/100;
    const safeTitle=esc(title).slice(0,72),safeCategory=esc(category||'Cannabis education').slice(0,34);
    const words=(plain(title).toLowerCase()+' '+plain(category).toLowerCase());
    let motif='plant';
    if(/terpene|science|lab|cannabinoid|thc|cbd|testing|research|data|tac/.test(words))motif='science';
    else if(/edible|cook|food|tincture|topical|dose/.test(words))motif='education';
    else if(/law|legal|license|dispensary|market|retail|new york|regulat/.test(words))motif='market';
    else if(/joint|smok|vape|consume|bong|pipe|pre roll|preroll|product|extract|concentrate/.test(words))motif='product';
    else if(/grow|cultivat|seed|soil|harvest|plant|garden|clone|flowering/.test(words))motif='plant';
    else if(/health|safety|wellness|driving|impairment|responsible/.test(words))motif='safety';
    const leaf='<path d="M0 50 C-7 27 -2 5 28 -20 C39 12 28 39 0 50Z" fill="hsl('+hue+',48%,42%)"/><path d="M0 49 Q10 17 27 -18" fill="none" stroke="hsl('+hue+',35%,75%)" stroke-width="2"/>';
    let art='';
    if(motif==='science')art='<path d="M-18 -42h36M-10 -42v28L-34 35q-5 10 8 10h52q13 0 8-12L10 -14v-28" fill="none" stroke="#d7e6db" stroke-width="5" stroke-linejoin="round"/><path d="M-25 20q25-10 50 0l10 19h-70z" fill="hsl('+hue2+',55%,48%)"/><circle cx="0" cy="25" r="5" fill="#e7f3e9"/>';
    else if(motif==='education')art='<rect x="-48" y="-38" width="96" height="76" rx="12" fill="#e7e0c8"/><path d="M0 -30v68M-39 -25q22-10 39 4v57q-17-14-39-4zM39 -25Q17 -35 0 -21v57q17-14 39-4z" fill="hsl('+hue2+',38%,48%)" stroke="#fff" stroke-width="2"/>';
    else if(motif==='market')art='<rect x="-43" y="-20" width="86" height="62" rx="8" fill="#e8e2cf"/><path d="M-50 -20L0 -48 50 -20z" fill="hsl('+hue2+',45%,45%)"/><rect x="-9" y="7" width="18" height="35" fill="#6b876e"/><path d="M-30 -8h12v12h-12zM18 -8h12v12H18z" fill="#9fb9a3"/>';
    else if(motif==='product')art='<rect x="-31" y="-22" width="62" height="66" rx="12" fill="#d8e1d1" stroke="#f4f4e9" stroke-width="3"/><rect x="-22" y="-37" width="44" height="17" rx="4" fill="hsl('+hue2+',35%,42%)"/><rect x="-22" y="0" width="44" height="22" rx="4" fill="hsl('+hue+',30%,38%)"/>';
    else if(motif==='safety')art='<path d="M0 -48L42 -32v32q-4 33-42 53Q-38 33-42 0v-32z" fill="hsl('+hue2+',38%,43%)" stroke="#e9f1e7" stroke-width="3"/><path d="M-19 0l13 14 26-29" fill="none" stroke="#f5f4e8" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>';
    else art='<g transform="scale('+scale+')">'+leaf+'<g transform="rotate(60)">'+leaf+'</g><g transform="rotate(120)">'+leaf+'</g><g transform="rotate(180)">'+leaf+'</g><g transform="rotate(240)">'+leaf+'</g><g transform="rotate(300)">'+leaf+'</g><circle r="9" fill="#e6d8a8"/></g>';
    const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><defs><linearGradient id="bg" x2="1" y2="1"><stop stop-color="hsl('+hue+',24%,15%)"/><stop offset="1" stop-color="hsl('+hue2+',30%,25%)"/></linearGradient><pattern id="dots" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="#fff" opacity=".12"/></pattern></defs><rect width="640" height="360" fill="url(#bg)"/><rect width="640" height="360" fill="url(#dots)"/><circle cx="500" cy="150" r="118" fill="hsl('+hue2+',35%,55%)" opacity=".16"/><circle cx="500" cy="150" r="88" fill="none" stroke="#dce8d9" opacity=".35" stroke-width="2"/><g transform="translate(500 150) rotate('+angle+')" >'+art+'</g><path d="M36 275h568" stroke="#dce8d9" opacity=".25"/><text x="38" y="66" fill="#c4d9c5" font-family="Arial,sans-serif" font-size="16" letter-spacing="4">'+safeCategory.toUpperCase()+'</text><text x="38" y="220" fill="#fff" font-family="Arial,sans-serif" font-size="29" font-weight="700">'+safeTitle+'</text><text x="38" y="312" fill="#dce8d9" font-family="Arial,sans-serif" font-size="13" letter-spacing="3">PREROLL.ORG  •  LEARNING LIBRARY</text></svg>';
    return 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
  }
  async function loadStrainImage(name,wrap){
    if(!wrap)return;
    const clean=plain(name),link=searchUrl('"'+clean+'" cannabis strain');
    wrap.innerHTML='<div class="strain-photo-fallback">Searching for an exact-name strain photo…</div>';
    const candidates=await search('"'+clean+'"');
    const needle=norm(clean);
    const match=candidates.find(item=>norm(item.title).includes(needle));
    if(!match){wrap.innerHTML='<div class="strain-photo-fallback">No exact-name photo verified yet.<br><a href="'+esc(link)+'" target="_blank" rel="noopener noreferrer">Search photos for '+esc(clean)+' ↗</a></div>';return;}
    wrap.innerHTML='<img class="strain-photo" src="'+esc(match.url)+'" alt="'+esc(clean)+' — image record matched by strain name" loading="lazy" decoding="async">'+attribution(match);
    const img=wrap.querySelector('img');
    img.addEventListener('error',()=>{wrap.innerHTML='<div class="strain-photo-fallback">Image unavailable.<br><a href="'+esc(link)+'" target="_blank" rel="noopener noreferrer">Open strain image search ↗</a></div>'},{once:true});
  }
  function guideMarkup(guide){
    const title=plain(guide.title).replace(/^Image Not Found\s*/i,'')||'Cannabis education guide';
    const category=plain(guide.category||'Cannabis education');
    const query=(title+' cannabis '+category).trim();
    const fallback=topicIllustration(title,category,guide.guideId||title+'|'+category);
    return '<div class="guide-image-slot" data-commons-guide data-title="'+esc(title)+'" data-category="'+esc(category)+'"><img class="guide-stock-image guide-fallback-image" src="'+fallback+'" alt="'+esc(title)+' — original topic illustration" loading="lazy" decoding="async"><p class="commons-attribution">Original Preroll topic illustration</p></div>';
  }
  function imageLoads(url){
    return new Promise(resolve=>{
      const probe=new Image();
      const timer=setTimeout(()=>resolve(false),10000);
      probe.onload=()=>{clearTimeout(timer);resolve(true);};
      probe.onerror=()=>{clearTimeout(timer);resolve(false);};
      probe.src=url;
    });
  }
  async function loadGuideSlot(slot){
    if(slot.dataset.loaded==='1')return;
    slot.dataset.loaded='1';
    const title=slot.dataset.title||'',category=slot.dataset.category||'';
    const queries=[(title+' cannabis '+category).trim(),(category+' cannabis education photography').trim()];
    for(const query of queries){
      const candidates=await search(query);
      const match=candidates.find(item=>!usedGuideFiles.has(item.pageUrl)&&!/(logo|icon|flag|map|screenshot|diagram of website)/i.test(item.title));
      if(!match)continue;
      if(!await imageLoads(match.url))continue;
      usedGuideFiles.add(match.pageUrl);
      slot.innerHTML='<img class="guide-stock-image" src="'+esc(match.url)+'" alt="'+esc(title)+' — '+esc(match.description||category)+'" loading="lazy" decoding="async">'+attribution(match);
      return;
    }
  }
  function observeGuideImages(root){
    const slots=[...(root||document).querySelectorAll('[data-commons-guide]')];
    if(!('IntersectionObserver' in window)){slots.forEach(loadGuideSlot);return;}
    const observer=new IntersectionObserver(entries=>{
      entries.forEach(entry=>{
        if(entry.isIntersecting){observer.unobserve(entry.target);loadGuideSlot(entry.target);}
      });
    },{rootMargin:'300px'});
    slots.forEach(slot=>observer.observe(slot));
  }
  window.PrerollCommons={searchUrl,loadStrainImage,guideMarkup,observeGuideImages};
})();
