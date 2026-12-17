// Tropical Distillery Expenses service worker.
//
// Kept deliberately small: the app is always online-first, so nobody ever
// sees an old claim list or an old budget. It only does two things:
//  - pages that can't load because there's no connection show a friendly
//    offline page instead of the browser's error;
//  - the logo, icons and styles are kept so that page looks right.
// API calls, receipts and everything else go straight to the network.

const VERSION = "v2";
const CACHE = `td-expenses-${VERSION}`;
const OFFLINE = "/assets/app/offline.html";
const PRECACHE = [OFFLINE, "/assets/styles.css", "/assets/app/icon-192.png"];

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
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith("td-expenses-") && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(() => caches.match(OFFLINE)));
    return;
  }
  if (PRECACHE.includes(url.pathname)) {
    // Network first, so a new stylesheet shows straight away; the copy is
    // only for when there's no connection.
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(url.pathname, copy));
          }
          return response;
        })
        .catch(() => caches.match(url.pathname))
    );
  }
});
