// 홈 화면 앱용 서비스 워커: 늘 새 파일을 먼저 받고, 인터넷이 끊겼을 때만 마지막 저장본을 쓴다.
// 저장본은 주소 뒤의 ?v=·?t= 를 떼고 파일마다 하나만 둔다(용량이 계속 늘지 않게).
const CACHE = 'yak-v1';
const SHELL = ['./', './index.html', './cabinet.js', './cabinet.css', './cabinet-config.js', './manifest.webmanifest', './icons/icon-192.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return; // Supabase·CDN 등 다른 주소는 손대지 않음
  const key = u.origin + u.pathname;
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok && res.type === 'basic') { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); }
    return res;
  }).catch(async () => (await caches.match(key)) || (e.request.mode === 'navigate' ? caches.match(u.origin + u.pathname.replace(/[^/]*$/, '')) : Response.error())));
});
