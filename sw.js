/* 아로카(Aroka) 서비스 워커 — 앱 껍데기와 라이브러리를 캐시해 오프라인에서도 실행
 *  · 평소에는 네트워크를 먼저 보고(새로 배포한 버전이 바로 반영되게),
 *    네트워크가 없을 때만 캐시로 응답한다.
 */
const CACHE = 'aroka-v23';
const SHELL = [
  './',
  'index.html',
  'css/app.css',
  'js/app.js',
  'js/detect.js',
  'js/enhance.js',
  'js/hash.js',
  'js/organize.js',
  'js/shadow.js',
  'privacy.html',
  'js/sample-photo.js',
  'manifest.webmanifest',
  'vendor/jszip.min.js',
  'icons/icon-3d.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      // 브라우저 HTTP 캐시(10분)를 건너뛰고 서버의 최신 파일을 받는다
      const res = await fetch(req, { cache: 'no-store' });
      if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
      return res;
    } catch (err) {
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached) return cached;
      if (req.mode === 'navigate') {
        const fallback = await cache.match('index.html');
        if (fallback) return fallback;
      }
      throw err;
    }
  })());
});
