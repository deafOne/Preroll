(function(){
'use strict';
window.prTycoonFallback=function(error){
 const host=document.getElementById('game');if(!host)return;host.innerHTML='';
 const canvas=document.createElement('canvas');canvas.style.cssText='width:100%;height:100%;display:block;touch-action:none';host.appendChild(canvas);
 const ctx=canvas.getContext('2d');if(!ctx){host.textContent='Game graphics are unavailable in this browser.';return}
 const $=id=>document.getElementById(id);
 const buildings=[
  {x:-34,z:-27,w:19,d:17,name:'GREENHOUSE',color:'#397b4d'},
  {x:31,z:-29,w:17,d:15,name:'DISPENSARY',color:'#477d58'},
  {x:-35,z:32,w:17,d:16,name:'WAREHOUSE',color:'#69777a'},
  {x:34,z:32,w:20,d:17,name:'HEADQUARTERS',color:'#526e89'},
  {x:-82,z:-24,w:16,d:15,name:'CORNER STORE',color:'#b47742'},
  {x:82,z:-24,w:19,d:17,name:'AUTO SHOP',color:'#69757b'},
  {x:-82,z:34,w:17,d:16,name:'CITY BANK',color:'#657b9b'},
  {x:82,z:34,w:18,d:17,name:'APARTMENTS',color:'#887d68'},
  {x:-82,z:82,w:20,d:17,name:'MUSIC VENUE',color:'#7d4d64'},
  {x:82,z:82,w:20,d:17,name:'COMMUNITY HUB',color:'#547b6c'}
 ];
 const state={cash:2500,rep:0,harvest:0,seeds:5,inventory:0,level:1,upgrade:0,vehicleUpgrade:0,playerX:0,playerZ:0,beds:Array(12).fill(0)};
 try{const old=JSON.parse(localStorage.getItem('ict-save')||'null');if(old)Object.assign(state,old,{beds:Array.isArray(old.beds)?old.beds:Array(12).fill(0)})}catch{}
 let keys={},stick={x:0,y:0},drive=false,last=performance.now(),toastTimer=0,stickActive=false;
 function resize(){const d=Math.min(devicePixelRatio||1,1.5);canvas.width=Math.round(innerWidth*d);canvas.height=Math.round(innerHeight*d);ctx.setTransform(d,0,0,d,0,0)}
 resize();addEventListener('resize',resize);
 function toast(msg){const el=$('toast');el.textContent=msg;el.classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.remove('show'),2200)}
 function save(silent){try{localStorage.setItem('ict-save',JSON.stringify(state));if(!silent)toast('Progress saved on this device.')}catch{if(!silent)toast('Save unavailable in this browser.')}}
 function nearest(){let best=null,dist=Infinity;for(const p of buildings){const d=Math.hypot(state.playerX-p.x,state.playerZ-p.z);if(d<dist){best=p;dist=d}}return dist<15?best:null}
 function hud(){const p=nearest();$('cash').textContent='$'+Math.floor(state.cash).toLocaleString();$('rep').textContent=state.rep;$('harvest').textContent=state.harvest;$('level').textContent=state.level;$('objective').textContent=state.harvest?'Sell your harvest at the dispensary or plant another crop.':'Visit the greenhouse and start your first crop.';$('location').textContent='Location: '+(p?p.name.toLowerCase().replace(/\b\w/g,x=>x.toUpperCase()):'Main Street')}
 function action(title,desc,items){$('actionTitle').textContent=title;$('actionDesc').textContent=desc;const wrap=$('actionButtons');wrap.innerHTML='';items.forEach(item=>{const b=document.createElement('button');b.textContent=item.label;b.className=item.primary?'primary':'';b.disabled=!!item.disabled;b.onclick=()=>{item.run();$('actionModal').classList.add('hidden');hud()};wrap.appendChild(b)});$('actionModal').classList.remove('hidden')}
 function interact(){const p=nearest();if(!p){toast('Move closer to a building.');return}
  if(p.name==='GREENHOUSE'){const ready=state.beds.filter(t=>t&&Date.now()-t>15000).length,empty=state.beds.filter(t=>!t).length;action('Greenhouse','Seeds: '+state.seeds+' • Empty beds: '+empty+' • Ready crops: '+ready+'. Crops mature in about 15 seconds.',[
   {label:'Buy 5 seeds — $250',disabled:state.cash<250,run:()=>{state.cash-=250;state.seeds+=5;toast('5 seeds added.')}},
   {label:'Plant a seed',primary:true,disabled:!state.seeds||!empty,run:()=>{const i=state.beds.findIndex(t=>!t);if(i<0)return toast('All beds are occupied.');state.seeds--;state.beds[i]=Date.now();toast('Seed planted. Return in 15 seconds.')}},
   {label:'Harvest ready crops',run:()=>{let n=0;state.beds=state.beds.map(t=>{if(t&&Date.now()-t>15000){n++;return 0}return t});if(!n)return toast('Crops are still growing.');state.harvest+=n;state.inventory+=n*10;state.rep+=n*2;toast('Harvested '+n+' crop(s): '+n*10+' units.')}}
  ])}
  else if(p.name==='DISPENSARY')action('Preroll Dispensary','Available inventory: '+state.inventory+' units. Fictional game price: $18 per unit.',[{label:'Sell all inventory',primary:true,disabled:state.inventory<1,run:()=>{const n=state.inventory;state.cash+=n*18;state.inventory=0;state.rep+=Math.ceil(n/5);state.level=1+Math.floor(state.rep/25);toast('Sold '+n+' units for $'+n*18+'.')}}]);
  else if(p.name==='WAREHOUSE')action('Supply Warehouse','Buy seeds for your greenhouse.',[{label:'Buy 10 seeds — $450',primary:true,disabled:state.cash<450,run:()=>{state.cash-=450;state.seeds+=10;toast('10 seeds purchased.')}},{label:'Buy 5 seeds — $250',disabled:state.cash<250,run:()=>{state.cash-=250;state.seeds+=5;toast('5 seeds purchased.')}}]);
  else if(p.name==='HEADQUARTERS')action('Tycoon Headquarters','Level '+state.level+' • Reputation '+state.rep+'. Upgrade your operation.',[{label:'Upgrade operation — $1,000',primary:true,disabled:state.cash<1000,run:()=>{state.cash-=1000;state.upgrade++;state.level++;state.rep+=5;toast('Operation upgraded.')}}]);
  else action(p.name,'Explore this part of the neighborhood.',[{label:'Network with the neighborhood',primary:true,disabled:state.cash<100,run:()=>{state.cash-=100;state.rep+=3;toast('+3 reputation.')}}]);
 }
 function draw(){const w=innerWidth,h=innerHeight,scale=Math.min(w/135,h/105,4.2),cx=w/2,cy=h/2,sx=x=>cx+(x-state.playerX)*scale,sy=z=>cy+(z-state.playerZ)*scale;ctx.fillStyle='#65706b';ctx.fillRect(0,0,w,h);ctx.fillStyle='#30383c';ctx.fillRect(sx(-115),sy(-7),230*scale,14*scale);ctx.fillRect(sx(-7),sy(-115),14*scale,230*scale);ctx.fillStyle='#d9d2a8';for(let x=-108;x<110;x+=12)ctx.fillRect(sx(x),sy(-.12),5*scale,.24*scale);
  for(const p of buildings){const x=sx(p.x),y=sy(p.z),bw=p.w*scale,bh=p.d*scale;if(x+bw<0||x-bw>w||y+bh<0||y-bh>h)continue;ctx.fillStyle='#0007';ctx.fillRect(x-bw/2+4,y-bh/2+5,bw,bh);ctx.fillStyle=p.color;ctx.fillRect(x-bw/2,y-bh/2,bw,bh);ctx.strokeStyle='#d5f4dc';ctx.lineWidth=1.5;ctx.strokeRect(x-bw/2,y-bh/2,bw,bh);ctx.fillStyle='#f4fff5';ctx.font='bold '+Math.max(8,Math.min(12,scale*3))+'px system-ui';ctx.textAlign='center';ctx.fillText(p.name,x,y+4)}
  for(let i=0;i<state.beds.length;i++)if(state.beds[i]){const x=sx(-39+(i%4)*3.6),y=sy(-31+Math.floor(i/4)*3.6);ctx.fillStyle=Date.now()-state.beds[i]>15000?'#9df0a8':'#4b9c5e';ctx.beginPath();ctx.arc(x,y,Math.max(2,scale*.8),0,Math.PI*2);ctx.fill()}
  ctx.fillStyle='#8cf0a6';ctx.beginPath();ctx.arc(cx,cy,Math.max(7,scale*1.6),0,Math.PI*2);ctx.fill();ctx.strokeStyle='#07110c';ctx.lineWidth=2;ctx.stroke();ctx.fillStyle='#eff9f0';ctx.font='bold 11px system-ui';ctx.textAlign='center';ctx.fillText(drive?'TRUCK':'YOU',cx,cy-14);const p=nearest();$('prompt').classList.toggle('show',!!p);if(p){$('promptTitle').textContent=p.name;$('promptText').textContent='Press E / INTERACT'}}
 function tick(now){const dt=Math.min(.05,(now-last)/1000);last=now;let x=(keys.KeyD?1:0)-(keys.KeyA?1:0)+stick.x,z=(keys.KeyS?1:0)-(keys.KeyW?1:0)+stick.y,m=Math.hypot(x,z)||1;if(m>1){x/=m;z/=m}const speed=drive?22+state.vehicleUpgrade*3:(keys.ShiftLeft||keys.ShiftRight?14:9);state.playerX=Math.max(-105,Math.min(105,state.playerX+x*speed*dt));state.playerZ=Math.max(-105,Math.min(105,state.playerZ+z*speed*dt));hud();draw();requestAnimationFrame(tick)}
 addEventListener('keydown',e=>{keys[e.code]=true;if(e.code==='KeyE')interact();if(e.code==='KeyF'){drive=!drive;toast(drive?'Vehicle mode on.':'Vehicle mode off.')}if(e.code==='Space')e.preventDefault()});addEventListener('keyup',e=>keys[e.code]=false);
 $('mobileInteract').onclick=interact;$('mobileJump').onclick=()=>toast('Jump is unavailable in compatibility mode.');$('mobileDrive').onclick=()=>{drive=!drive;toast(drive?'Vehicle mode on.':'Vehicle mode off.')};
 const zone=$('stickZone'),knob=$('stick');function moveStick(e){const r=zone.getBoundingClientRect(),dx=e.clientX-r.left-r.width/2,dy=e.clientY-r.top-r.height/2,len=Math.hypot(dx,dy),k=Math.min(1,43/(len||1));stick={x:dx*k/43,y:dy*k/43};knob.style.transform='translate('+dx*k+'px,'+dy*k+'px)'}zone.addEventListener('pointerdown',e=>{stickActive=true;zone.setPointerCapture(e.pointerId);moveStick(e)});zone.addEventListener('pointermove',e=>{if(stickActive)moveStick(e)});function release(){stickActive=false;stick={x:0,y:0};knob.style.transform='translate(0,0)'}zone.addEventListener('pointerup',release);zone.addEventListener('pointercancel',release);
 $('helpBtn').onclick=()=>$('helpModal').classList.remove('hidden');$('closeHelp').onclick=()=>$('helpModal').classList.add('hidden');$('closeAction').onclick=()=>$('actionModal').classList.add('hidden');$('saveBtn').onclick=save;$('exitBtn').onclick=()=>location.href='/';
 hud();toast('Compatibility mode active. Core game actions are playable.');setInterval(()=>save(true),20000);addEventListener('beforeunload',()=>save(true));requestAnimationFrame(tick);
};
})();