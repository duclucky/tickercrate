self.addEventListener('push',event=>{
  const data=event.data?.json();
  if (!data||!/^0x[0-9a-f]{40}$/i.test(data.round)) return;
  const expiry=data.kind==='expiry';
  if (expiry&&Date.now()>=data.until*1000) return;
  event.waitUntil(self.registration.showNotification(expiry?'Your pack buyback is ending':'Your stock pack opened',{
    body:expiry?'Open TickerCrate to review your cash exit.':'Open TickerCrate to see your allocation.',
    tag:data.tag,renotify:false,data:{round:data.round},
  }));
});
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  const round=event.notification.data?.round;
  if (/^0x[0-9a-f]{40}$/i.test(round??''))
    event.waitUntil(self.clients.openWindow('/?round='+encodeURIComponent(round)));
});
