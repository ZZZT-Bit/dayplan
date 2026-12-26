/* 同一域名下可能还有其他 GitHub Pages 应用，只管理本路径的缓存。 */
const SCOPE = self.registration.scope;
const PREFIX = 'dayplan-' + SCOPE + ':';
const CACHE = PREFIX + 'v6';
const SHELL = new URL('index.html', SCOPE).href;
const ASSETS = ['index.html', 'manifest.json', 'icons/maskable-192.png', 'icons/maskable-512.png']
  .map(path => new URL(path, SCOPE).href);

self.addEventListener('install', event => {
  // 缓存不完整时让安装失败，保留仍可用的旧版本。
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(ASSETS.map(url => new Request(url, {cache: 'reload'})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(key => (key.startsWith(PREFIX) && key !== CACHE) || key === 'dayplan-v1')
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  url.search = '';
  // 首页的两种入口共享一份缓存。其他资源失败时不能拿 HTML 冒充。
  const key = url.href === SCOPE ? SHELL : url.href;
  if (!ASSETS.includes(key)) return;

  const network = fetch(req);
  event.waitUntil(network.then(async res => {
    if (res.status !== 200 || res.type !== 'basic' || res.redirected) return;
    const copy = res.clone();
    const cache = await caches.open(CACHE);
    await cache.put(key, copy);
  }).catch(() => {}));
  event.respondWith((async () => {
    const res = await network.catch(() => null);
    if (res && res.status < 500) return res;
    const cache = await caches.open(CACHE);
    return (await cache.match(key)) || res || Response.error();
  })());
});
