// Change this version whenever the app or its dependencies change.
const scope = self.registration.scope;
const prefix = `acoustic-modem:${scope}:`;
const cacheName = `${prefix}3`;
const entry = scope;
const indexAlias = new URL("index.html", scope).href;
const assets = [
  "./", "styles.css", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png",
  "js/app.js", "js/offline.js", "js/packet.js", "js/secure.js", "js/fft.js", "js/fsk.js",
  "js/pcm.js", "js/receiver.js", "js/receive-worker.js", "js/microphone-worklet.js",
  "vendor/noble-ciphers/chacha.js", "vendor/noble-ciphers/_arx.js",
  "vendor/noble-ciphers/_poly1305.js", "vendor/noble-ciphers/utils.js",
].map((path) => new URL(path, scope).href);
const assetSet = new Set(assets);

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    try {
      await cache.addAll(assets.map((url) => new Request(url, { cache: "reload", redirect: "error" })));
    } catch (error) {
      console.error("Offline assets could not be saved.", error);
      throw error;
    }
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith(prefix) && name !== cacheName)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  const documentRequest = request.mode === "navigate" &&
    (url.origin + url.pathname === entry || url.origin + url.pathname === indexAlias);
  if (!documentRequest && !assetSet.has(url.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    const key = documentRequest ? entry : url.href;
    return await cache.match(key) ?? fetch(request);
  })());
});

self.addEventListener("message", (event) => {
  const port = event.ports[0];
  if (event.data !== "verify-offline" || !port) return;
  event.waitUntil((async () => {
    let ready = false;
    try {
      const cache = await caches.open(cacheName);
      ready = (await Promise.all(assets.map((url) => cache.match(url)))).every(Boolean);
    } finally {
      port.postMessage(ready);
    }
  })());
});
