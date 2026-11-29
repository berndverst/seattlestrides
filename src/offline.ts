import { assetUrl, type Manifest } from './data.ts';

const name = 'seattle-stride-offline-v1';
let registration: ServiceWorkerRegistration | undefined;
const prefix = () => `${name}:${new URL('.', location.href).pathname}`;
const metaName = () => `${prefix()}:meta`;
const marker = () => new URL('./offline-ready', location.href).href;
async function selection() {
  if (!('caches' in globalThis) || !await caches.has(metaName())) return;
  const index = await caches.open(metaName());
  const result = await index.match(marker());
  if (!result) return;
  const value = await result.json() as { cache: string; base: string };
  if (typeof value.cache !== 'string' || !value.cache.startsWith(`${prefix()}:snapshot:`)) return;
  return value;
}

async function worker() {
  if (!('serviceWorker' in navigator) || !('caches' in globalThis))
    throw new Error('This browser does not support offline storage.');
  if (!registration) registration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
  if (registration.active) return registration;
  const pending = registration.installing || registration.waiting;
  if (!pending) throw new Error('Offline worker did not start.');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Offline worker activation took too long.')), 12_000);
    pending.addEventListener('statechange', () => {
      if (pending.state === 'activated') { clearTimeout(timer); resolve(); }
      if (pending.state === 'redundant') { clearTimeout(timer); reject(new Error('Offline worker could not activate.')); }
    });
  });
  return registration;
}

export async function downloadOffline(info: Manifest, base: string, engine: string, progress: (done: number, total: number) => void) {
  const active = await worker();
  const current = new URL(location.href);
  current.hash = '';
  const app = new URL('./', active.scope);
  const shell = new Set([current.href, app.href, new URL('index.html', app).href]);
  const known = ['stride.svg', 'sources.html', 'source-manifest.json', 'data-format.txt', 'third-party-notices.txt', 'LICENSE'];
  for (const file of known) shell.add(new URL(file, app).href);
  for (const element of document.querySelectorAll<HTMLScriptElement | HTMLLinkElement>('script[type="module"], link[rel="stylesheet"], link[rel="modulepreload"]')) {
    const url = 'src' in element ? element.src : element.href;
    if (url && url.startsWith(app.href)) shell.add(url);
  }
  const workerAsset = new URL(engine, current.href);
  if (!workerAsset.href.startsWith(app.href) || !/\/assets\/worker-[^/]+\.js$/.test(workerAsset.pathname))
    throw new Error('Offline downloads need a production build with a loaded route engine.');
  shell.add(workerAsset.href);
  const data = [`${base}manifest.json`, ...['network.bin.gz', 'elevation.bin.gz', 'city.json.gz', 'lookup.json.gz', 'starter.json.gz']
    .filter((file) => file in info.assets).map((file) => assetUrl(base, info, file))];
  if (info.tiles) {
    const response = await fetch(assetUrl(base, info, 'tiles-index.json'));
    if (!response.ok) throw new Error(`Could not read the offline tile index (HTTP ${response.status}).`);
    const index = await response.json() as Record<string, unknown>;
    const tilePaths = Object.keys(index).filter((file) => /^tiles\/\d+\/\d+\/\d+\.pbf$/.test(file));
    if (tilePaths.length !== info.tiles.count) throw new Error('Offline tile index is incomplete.');
    const digest = info.assets['tiles-index.json'].sha256.slice(0, 20);
    for (const file of tilePaths) data.push(`${base}${file}?v=${digest}`);
  } else data.push(assetUrl(base, info, 'context.json.gz'));
  const requests = [...shell, ...data];
  let done = 0, index = 0, failure: unknown;
  const previous = await selection();
  const old = previous && await caches.has(previous.cache) ? await caches.open(previous.cache) : undefined;
  const staging = `${prefix()}:snapshot:${crypto.randomUUID()}`;
  const cache = await caches.open(staging);
  progress(0, requests.length);
  await Promise.all(Array.from({ length: 10 }, async () => {
    while (index < requests.length && !failure) {
      const url = requests[index++];
      try {
        const existing = /(?:\?|&)v=/.test(url) ? await old?.match(url) : undefined;
        const response = existing ?? await fetch(url);
        if (!response.ok) throw new Error(`Offline file ${new URL(url).pathname.split('/').pop()} returned HTTP ${response.status}.`);
        await cache.put(url, response);
        progress(++done, requests.length);
      } catch (error) { failure = error; }
    }
  }));
  if (failure) { await caches.delete(staging); throw failure; }
  try { await (await caches.open(metaName())).put(marker(), new Response(JSON.stringify({ cache: staging, base }))); }
  catch (error) { await caches.delete(staging); throw error; }
  if (previous) await caches.delete(previous.cache);
}

export async function offlineReady(base: string) {
  const current = await selection();
  return current?.base === base && await caches.has(current.cache);
}

export async function clearOffline() {
  if ('caches' in globalThis) {
    const sameApp = `${prefix()}:`;
    await Promise.all((await caches.keys()).filter((key) => key.startsWith(sameApp)).map((key) => caches.delete(key)));
  }
}
