/* TrueMark service worker — offline shell + push / local notifications */
const CACHE = "truemark-shell-v4";
const PRECACHE = [
  "./",
  "./index.html",
  "./style.css",
  "./script.js",
  "./manifest.json"
];

function isIconRequest(url) {
  const p = url.pathname.toLowerCase();
  return p.endsWith("icon-192.png") || p.endsWith("icon-512.png") || /icon-\d+\.png$/i.test(p);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.hostname.includes("workers.dev")) return;

  if (url.origin === self.location.origin && isIconRequest(url)) {
    event.respondWith(
      fetch(req, { cache: "no-store" }).catch(() => caches.match(req))
    );
    return;
  }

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

/* Push from server (when configured) */
self.addEventListener("push", (event) => {
  let data = { title: "TrueMark", body: "Open TrueMark to check a product.", url: "./" };
  try {
    if (event.data) {
      const parsed = event.data.json();
      data = Object.assign(data, parsed || {});
    }
  } catch (e) {
    try {
      const t = event.data && event.data.text();
      if (t) data.body = t;
    } catch (e2) {}
  }
  const title = data.title || "TrueMark";
  const options = {
    body: data.body || "Scan before you buy.",
    icon: "./icon-192.png",
    badge: "./icon-192.png",
    data: { url: data.url || "./" },
    tag: data.tag || "truemark-generic",
    renotify: !!data.renotify,
    requireInteraction: !!data.requireInteraction
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || "./";
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (client.url.includes("Truemark") && "focus" in client) {
          client.focus();
          if (target && client.navigate) {
            try { return client.navigate(target); } catch (e) {}
          }
          return;
        }
      }
      if (clients.openWindow) return clients.openWindow(target);
    })
  );
});

/* Allow page to request a local notification via SW */
self.addEventListener("message", (event) => {
  const msg = event.data || {};
  if (msg.type === "SHOW_NOTIFICATION" && msg.title) {
    event.waitUntil(
      self.registration.showNotification(msg.title, {
        body: msg.body || "",
        icon: "./icon-192.png",
        badge: "./icon-192.png",
        tag: msg.tag || "truemark-local",
        data: { url: msg.url || "./" }
      })
    );
  }
});
