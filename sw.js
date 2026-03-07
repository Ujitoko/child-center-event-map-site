const CACHE_NAME = "kids-play-v8";
// App shell only — large data files use stale-while-revalidate at runtime
const STATIC_ASSETS = [
  "./",
  "./styles.css",
  "./app.js",
  "./manifest.json",
  "./icon-192.svg",
  "./icon-512.svg",
  "./data/metadata.json",
];
const CACHE_MAX_ENTRIES = 200;

// インストール時にアプリシェルのみキャッシュ（events.jsonは除外）
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

// 古いキャッシュを削除
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// キャッシュサイズ制限: 古い順に削除
async function trimCache(cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length > maxEntries) {
    await cache.delete(keys[0]);
    return trimCache(cacheName, maxEntries);
  }
}

// ネットワーク優先、失敗時にキャッシュ → navigation fallback
self.addEventListener("fetch", (event) => {
  const { request } = event;

  // タイルなど外部リソースはキャッシュしない
  if (!request.url.startsWith(self.location.origin)) {
    return;
  }

  // Navigation requests: fallback to cached index.html for deep links
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put("./", clone));
          }
          return res;
        })
        .catch(async () => (await caches.match("./")) || new Response("Offline", { status: 503, headers: { "Content-Type": "text/plain" } }))
    );
    return;
  }

  // events.json: stale-while-revalidate (serve cache immediately, update in background)
  if (request.url.includes("/data/events.json")) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(request);
        const fetchPromise = fetch(request).then((res) => {
          if (res.ok) cache.put(request, res.clone());
          return res;
        }).catch(() => null);
        if (cached) {
          // Serve cached version immediately, update cache in background
          fetchPromise; // fire-and-forget
          return cached;
        }
        // No cache: wait for network, return 503 error if both fail (triggers retry UI)
        const fetched = await fetchPromise;
        return fetched || new Response(null, { status: 503, statusText: "Offline" });
      })
    );
    return;
  }

  // その他: network-first with cache fallback
  event.respondWith(
    fetch(request)
      .then((res) => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(request, clone);
            trimCache(CACHE_NAME, CACHE_MAX_ENTRIES);
          });
        }
        return res;
      })
      .catch(() => caches.match(request))
  );
});
