// The page comes from the network first so refreshes pick up new builds,
// with a bounded timeout fallback to cache so slow Tailscale/cellular wakes paint fast.
// Hashed files: cached for instant launch, never refetched in the background.
// API, terminal sockets and report files always go to the network.
const VERSION = "__VERSION__";
const SHELL = __SHELL__;
const CACHE = `shell-${VERSION}`;
const NAV_TIMEOUT_MS = 1800;

self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

async function navigateNetworkFirst(req) {
  const net = fetch(req).then((r) => {
    if (r.ok) {
      const copy = r.clone();
      caches.open(CACHE).then((c) => c.put("/", copy)).catch(() => {});
    }
    return r;
  });
  // Keep updating cache even if the timeout wins first.
  net.catch(() => {});
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(async () => {
      const hit = await caches.open(CACHE).then((c) => c.match("/")).catch(() => undefined);
      resolve(hit ?? null);
    }, NAV_TIMEOUT_MS);
  });
  try {
    const raced = await Promise.race([net, timeout]);
    clearTimeout(timer);
    if (raced) return raced;
    return await net;
  } catch {
    clearTimeout(timer);
    const hit = await caches.open(CACHE).then((c) => c.match("/")).catch(() => undefined);
    return hit ?? Response.error();
  }
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws/") || url.pathname.startsWith("/f/")) return;
  if (e.request.mode === "navigate") {
    e.respondWith(navigateNetworkFirst(e.request));
    return;
  }
  if (/\/chunk-|\.[0-9a-z]{8}\.(js|css)$/.test(url.pathname)) {
    e.respondWith(caches.open(CACHE).then(async (c) => (await c.match(e.request)) ?? fetch(e.request).then((r) => { if (r.ok) c.put(e.request, r.clone()); return r; })));
    return;
  }
  e.respondWith(caches.open(CACHE).then(async (c) => {
    const hit = await c.match(e.request);
    const net = fetch(e.request).then((r) => { if (r.ok) c.put(e.request, r.clone()); return r; });
    if (hit) { net.catch(() => {}); return hit; }
    return net;
  }));
});
