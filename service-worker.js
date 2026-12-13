self.addEventListener('push',event=>{
 let data={};
 try{data=event.data?event.data.json():{}}catch(_){data={body:event.data?event.data.text():'A tracked price changed.'}}
 const target=data.url&&data.url.startsWith('https://preroll.org/')?data.url:'https://preroll.org/market-pulse/';
 event.waitUntil(self.registration.showNotification(data.title||'Preroll price alert',{
  body:data.body||'A product you follow has reached your target price.',
  icon:'/assets/logo.svg',badge:'/assets/logo.svg',tag:'preroll-market-price-alert',
  data:{url:target},renotify:true
 }));
});
self.addEventListener('notificationclick',event=>{
 event.notification.close();
 const target=event.notification.data&&event.notification.data.url||'https://preroll.org/market-pulse/';
 event.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(windows=>{
  for(const client of windows){if('focus'in client){client.navigate(target);return client.focus()}}
  return clients.openWindow(target);
 }));
});
