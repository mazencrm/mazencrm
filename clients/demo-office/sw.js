/* CRM Mazen service worker */
const CACHE = 'crm-demo-office-v17';
const SCOPE = self.registration.scope;
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './icon-512-maskable.png',
  './apple-touch-icon-180.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (c) {
      return Promise.all(ASSETS.map(function (u) {
        return c.add(new Request(u, {cache: 'reload'})).catch(function () {});
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then(function (res) {
        const copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put(SCOPE + 'index.html', copy); });
        return res;
      }).catch(function () {
        return caches.match(SCOPE + 'index.html').then(function (r) {
          return r || caches.match('./index.html');
        });
      })
    );
    return;
  }

  event.respondWith(
    caches.match(req, {ignoreSearch: true}).then(function (hit) {
      return hit || fetch(req).then(function (res) {
        const copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put(req, copy); });
        return res;
      });
    })
  );
});

/* ============ إشعارات المتابعة ============ */
const PUSH_WORKER = 'https://mazencrm-push.mazentrader144.workers.dev';

function kvOpen(){
  return new Promise(function(resolve){
    var r = indexedDB.open('crm-push', 1);
    r.onupgradeneeded = function(){ r.result.createObjectStore('kv'); };
    r.onsuccess = function(){ resolve(r.result); };
    r.onerror = function(){ resolve(null); };
  });
}
function kvGet(key){
  return kvOpen().then(function(db){
    if(!db) return null;
    return new Promise(function(resolve){
      try{
        var g = db.transaction('kv', 'readonly').objectStore('kv').get(key);
        g.onsuccess = function(){ resolve(g.result || null); };
        g.onerror = function(){ resolve(null); };
      }catch(e){ resolve(null); }
    });
  });
}
function kvSet(key, val){
  return kvOpen().then(function(db){
    if(!db) return;
    try{ db.transaction('kv', 'readwrite').objectStore('kv').put(val, key); }catch(e){}
  });
}

self.addEventListener('message', function(event){
  var d = event.data || {};
  if(d.type === 'device' && d.device){ event.waitUntil(kvSet('device', String(d.device))); }
});

self.addEventListener('push', function(event){
  event.waitUntil((async function(){
    var device = await kvGet('device');
    var items = [];
    if(device){
      try{
        var res = await fetch(PUSH_WORKER + '/pending?k=' + encodeURIComponent(device), {cache: 'no-store'});
        if(res.ok){
          var data = await res.json();
          items = (data && data.items) || [];
        }
      }catch(e){}
    }
    var title, body;
    if(items.length === 1){
      title = 'متابعة: ' + (items[0].name || 'عميل');
      body = 'الميعاد ' + new Date(items[0].dueAt).toLocaleTimeString('ar-EG', {hour: '2-digit', minute: '2-digit'});
    } else if(items.length > 1){
      title = items.length + ' متابعات مستحقة';
      body = items.map(function(i){ return i.name; }).join('، ');
    } else {
      title = 'عندك متابعة';
      body = 'افتح التطبيق تشوف المتابعات';
    }
    await self.registration.showNotification(title, {
      body: body,
      icon: './icon-192.png',
      badge: './icon-192.png',
      tag: 'crm-followup',
      dir: 'rtl',
      lang: 'ar',
      data: {items: items}
    });
  })());
});

self.addEventListener('notificationclick', function(event){
  event.notification.close();
  event.waitUntil((async function(){
    var list = await clients.matchAll({type: 'window', includeUncontrolled: true});
    for(var i = 0; i < list.length; i++){
      var c = list[i];
      if(c.url.indexOf(self.registration.scope) === 0){
        try{ await c.focus(); }catch(e){}
        return;
      }
    }
    await clients.openWindow('./#follows');
  })());
});
