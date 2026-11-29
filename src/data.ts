import type { FeatureCollection } from 'geojson';

export type Context = { map?: FeatureCollection; amenities: FeatureCollection; places: [string, number, number][] };
export type City = { layers: Record<string, FeatureCollection>; sources: Record<string, unknown>; unavailable: Record<string, string> };
export type Manifest = {
  scope: string; bounds: [number, number, number, number]; nodes: number; edges: number;
  assets: Record<string, { bytes: number; sha256: string }>;
  tiles?: { minzoom: number; maxzoom: number; count: number; bytes: number };
};

async function response(url: string, init?: RequestInit) {
  const name = new URL(url).pathname.split('/').pop();
  const res = await fetch(url, init).catch((error: unknown) => {
    throw new Error(`Could not load ${name}: ${String(error)}`);
  });
  if (!res.ok) throw new Error(`Could not load ${name} (HTTP ${res.status}).`);
  return res;
}

export async function compressed(url: string) {
  const res = await response(url);
  const bytes = await res.arrayBuffer();
  if (!bytes.byteLength) throw new Error('Empty network asset.');
  const magic = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength));
  // Some static hosts identify .gz files with Content-Encoding and decode them before Fetch.
  return magic[0] === 0x1f && magic[1] === 0x8b
    ? new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')))
    : new Response(bytes);
}

export async function manifest(base: string): Promise<Manifest> {
  const value = await (await response(`${base}manifest.json`, { cache: 'no-cache' })).json() as Manifest;
  if (!Array.isArray(value.bounds) || !value.assets) throw new Error('Invalid Seattle data manifest.');
  return value;
}

export function assetUrl(base: string, info: Manifest, name: string) {
  const digest = info.assets[name]?.sha256;
  if (!digest || !/^[0-9a-f]{64}$/.test(digest)) throw new Error(`Missing integrity record for ${name}.`);
  return `${base}${name}?v=${digest.slice(0, 20)}`;
}
