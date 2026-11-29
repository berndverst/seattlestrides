import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import geojsonvt from 'geojson-vt';
import vtpbf from 'vt-pbf';

const root = process.argv[2] ?? 'public/data';
const file = (name) => join(root, name);
const manifest = JSON.parse(readFileSync(file('manifest.json'), 'utf8'));
const context = JSON.parse(gunzipSync(readFileSync(file('context.json.gz'))));
const minzoom = 10, maxzoom = 15, extent = 4096;
const index = geojsonvt(context.map, { minZoom: minzoom, maxZoom: maxzoom, indexMaxZoom: 8,
  tolerance: 2, extent, buffer: 64 });
const [w, s, e, n] = manifest.bounds;
const xAt = (longitude, z) => Math.floor((longitude + 180) / 360 * (2 ** z));
const yAt = (latitude, z) => Math.floor((1 - Math.asinh(Math.tan(latitude * Math.PI / 180)) / Math.PI) / 2 * (2 ** z));
const digest = (data) => ({ bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
const records = {};
let bytes = 0, count = 0;
const empty = vtpbf.fromGeojsonVt({ osm: { features: [] } }, { extent, version: 2 });
for (let z = minzoom; z <= maxzoom; z++) {
  for (let x = xAt(w, z); x <= xAt(e, z); x++) {
    mkdirSync(file(`tiles/${z}/${x}`), { recursive: true });
    for (let y = yAt(n, z); y <= yAt(s, z); y++) {
      const tile = index.getTile(z, x, y);
      if (tile) for (const f of tile.features) if (f.tags) f.tags = { kind: f.tags.kind };
      const data = tile?.features.length ? vtpbf.fromGeojsonVt({ osm: tile }, { extent, version: 2 }) : empty;
      const name = `tiles/${z}/${x}/${y}.pbf`;
      writeFileSync(file(name), data);
      records[name] = digest(data);
      bytes += data.length;
      count++;
    }
  }
}
const lookup = gzipSync(JSON.stringify({ places: context.places, amenities: context.amenities }), { level: 8 });
const tileIndex = Buffer.from(JSON.stringify(records));
for (const [name, data] of Object.entries({ 'lookup.json.gz': lookup, 'tiles-index.json': tileIndex })) {
  writeFileSync(file(name), data);
  manifest.assets[name] = digest(data);
}
manifest.tiles = { minzoom, maxzoom, count, bytes };
writeFileSync(file('manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify({ minzoom, maxzoom, count, bytes, lookupBytes: lookup.length }, null, 2));
