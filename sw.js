/* TrueMark service worker — offline shell (icons always network-first) */
const CACHE = "truemark-shell-v3";
const PRECACHE = [
  "./",
  "./index.html",
  "./style.css",
  "./script.js",
  "./manifest.json"
  /* icons intentionally NOT precached — they change often and were stuck on old logo */
];

function isIconRequest(url) {
  const p = url.pathname.toLowerCase();
  return p.endsWith("icon-192.png") || p.endsWith("icon-512.png") || /icon-\d+\.png$/i.test(p);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // Never intercept API / Worker
  if (url.hostname.includes("workers.dev")) return;

  // Icons: always network, never serve stale logo from Cache API
  if (url.origin === self.location.origin && isIconRequest(url)) {
    event.respondWith(
      fetch(req, { cache: "no-store" })
        .then((res) => res)
        .catch(() => caches.match(req))
    );
    return;
  }

  // Shell: network first, fall back to cache (updates HTML/CSS/JS faster)
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && url.origin === self.location.origin) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
