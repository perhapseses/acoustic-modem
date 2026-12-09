// Change this version whenever the app or its dependencies change.
const scope = self.registration.scope;
const prefix = `acoustic-modem:${scope}:`;
const cacheName = `${prefix}11`;
const entry = scope;
const indexAlias = new URL("index.html", scope).href;
// 결과 통계 모드(온라인 전용)도 같은 판의 파일을 쓰도록 함께 저장한다. 주소에 ?sim 같은 것이 붙어도 같은 문서를 내준다.
const statsPage = new URL("stats.html", scope).href;
const assets = [
  "./", "styles.css", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png",
  "js/app.js", "js/offline.js", "js/packet.js", "js/secure.js", "js/fragment.js", "js/fft.js", "js/fsk.js",
  "js/pcm.js", "js/receiver.js", "js/receive-worker.js", "js/microphone-worklet.js",
  "js/keys.js", "js/keys-view.js", "js/qr.js",
  "stats.html", "js/stats.js", "js/room.js", "js/mqtt.js",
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
    // 새 판은 열린 탭이 다 닫힐 때까지 기다리지 않고 바로 넘겨받는다.
    // 페이지(js/offline.js)가 넘겨받은 것을 알고, 송수신 중이 아니면 새로고침한다.
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith(prefix) && name !== cacheName)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
    updated = names.some((name) => name.startsWith(prefix) && name !== cacheName);
  })().then(() => {
    // 넘겨받기가 끝난 뒤에 한다: 다시 여는 요청은 이 서비스 워커가 내주므로, 끝나기 전에 기다리면 서로 기다리다 멈춘다.
    if (updated) reopenOldStatsPages();
  }));
});

// 결과 통계 화면은 예전 판과 새 판이 섞이면 결과판에 빠지는 값이 생긴다. 새 판을 스스로 받는 화면(js/stats.js)은
// 물음에 답하고 알아서 다시 연다. 답이 없는 예전 화면은 여기서 다시 연다. 처음 설치할 때(updated가 false)는 하지 않는다.
let updated = false;
async function reopenOldStatsPages() {
  const windows = await self.clients.matchAll({ type: "window" });
  for (const client of windows) {
    if (pageOf(client.url) !== statsPage) continue;
    answers(client).then((aware) => {
      if (!aware) client.navigate(client.url).catch(() => {});
    });
  }
}

const pageOf = (address) => {
  const url = new URL(address);
  return url.origin + url.pathname;
};

/** 화면에 "new-version"을 보내고 1초 안에 답이 오는지 본다. */
function answers(client) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), 1000);
    channel.port1.onmessage = () => {
      clearTimeout(timer);
      resolve(true);
    };
    client.postMessage("new-version", [channel.port2]);
  });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  const page = url.origin + url.pathname;
  const documentKey = request.mode !== "navigate" ? null :
    page === entry || page === indexAlias ? entry : page === statsPage ? statsPage : null;
  if (!documentKey && !assetSet.has(url.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    const key = documentKey ?? url.href;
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
