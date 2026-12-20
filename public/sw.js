// Basit çevrimdışı önbellek: uygulama kabuğu + ziyaret edilen harita karoları
const SHELL = 'hydron-shell-v2';
const TILES = 'hydron-tiles-v2';
const MAX_TILES = 3000;
const BASE = new URL(self.registration.scope).pathname; // ör. /hydron-navigation/

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll([BASE, BASE + 'manifest.webmanifest', BASE + 'icon.svg'])));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => ![SHELL, TILES].includes(k)).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// Yalnızca gerçek karolar ve yazı tipleri önbellekten verilir. Stil ve TileJSON her zaman
// ağdan alınır: OpenFreeMap karo sürümünü düzenli değiştirir, eski stil boş harita gösterir.
const isTile = (url) =>
  /tiles\.openseamap\.org|tiles\.openfreemap\.org/.test(url.hostname) && /\.(pbf|png|jpg|webp|mvt)$/.test(url.pathname);
let puts = 0;

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;

  if (isTile(url)) {
    // Önce önbellek, yoksa ağ (deniz ortamında bağlantı zayıf olabilir)
    e.respondWith(
      caches.open(TILES).then(async (cache) => {
        const hit = await cache.match(e.request);
        if (hit) return hit;
        try {
          const res = await fetch(e.request);
          if (res.ok) {
            cache.put(e.request, res.clone());
            // Önbellek sınırını seyrek kontrol et (her karoda keys() Safari'de çok yavaş)
            if (++puts % 200 === 0) cache.keys().then((k) => { for (const r of k.slice(0, Math.max(0, k.length - MAX_TILES))) cache.delete(r); });
          }
          return res;
        } catch (err) {
          return hit || Response.error();
        }
      })
    );
    return;
  }

  if (url.origin === self.location.origin) {
    // Uygulama dosyaları: önce ağ, çevrimdışıysa önbellek
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(SHELL).then((c) => c.put(e.request, copy));
          return res;
        })
        .catch(() => caches.match(e.request).then((r) => r || caches.match(BASE)))
    );
  }
});
