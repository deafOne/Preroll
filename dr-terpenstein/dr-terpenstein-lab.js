/* Dedicated Dr. Terpenstein lab bridge: the sitewide assistant owns live answers and research context. */
(()=>{'use strict';
const box=document.getElementById('terpensteinMessages');
const form=document.getElementById('terpensteinForm');
const input=document.getElementById('terpensteinInput');
const clear=document.getElementById('clearChat');
function status(message){if(!box)return;box.innerHTML='';const el=document.createElement('div');el.className='terp-message doc';const label=document.createElement('small');label.textContent='DR. TERPENSTEIN';el.append(label,document.createTextNode(message));box.append(el)}
function send(q){const text=String(q||'').trim().slice(0,300);if(!text)return;if(window.PrerollTerpenstein){window.PrerollTerpenstein.ask(text);status('Your question has been sent to the sitewide Dr. Terpenstein assistant. Continue the conversation in the assistant panel at the bottom-right of this screen.')}else{status('The assistant is still loading. Please submit your question again in a moment.')}}
form?.addEventListener('submit',e=>{e.preventDefault();e.stopImmediatePropagation();const q=input?.value||'';if(input)input.value='';send(q);input?.focus()},true);
document.addEventListener('click',e=>{const b=e.target.closest('[data-q]');if(!b)return;e.preventDefault();e.stopImmediatePropagation();send(b.dataset.q)},true);
clear?.addEventListener('click',e=>{e.preventDefault();e.stopImmediatePropagation();window.PrerollTerpenstein?.clear();status('Conversation cleared. Your saved research collection remains available in the sitewide assistant.')},true);
if(box)status('Ask the sitewide Dr. Terpenstein assistant for live strain, terpene, market, directory, news and guide research. Your conversation and saved research collection follow you across Preroll pages on this device.');
})();