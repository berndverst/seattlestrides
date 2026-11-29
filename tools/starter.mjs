import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { Graph } from '../src/graph.ts';
import { activeGreenwayLines, Greenways } from '../src/greenways.ts';
import { MILE } from '../src/distances.ts';
import { generate } from '../src/routing.ts';

const root = process.argv[2] ?? 'public/data';
const file = (name) => join(root, name);
const read = (name) => gunzipSync(readFileSync(file(name)));
const buffer = (data) => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
const manifest = JSON.parse(readFileSync(file('manifest.json')));
const graph = new Graph(buffer(read('network.bin.gz')), buffer(read('elevation.bin.gz')));
if (existsSync(file('city.json.gz'))) {
  const city = JSON.parse(read('city.json.gz'));
  const lines = activeGreenwayLines(city.layers.bikeFacilities);
  if (lines.length) graph.setGreenways(new Greenways(lines));
}
const request = { mode: 'loop', points: [[-122.32956, 47.68412]], target: 3.1 * MILE, legs: [], flat: false, surface: 'any' };
const route = generate(graph, request, { limit: 1 })[0];
if (!route?.within || route.samples.length < 60) throw Error('Could not generate the real Green Lake starter route.');
const name = 'starter.json.gz';
const bytes = gzipSync(JSON.stringify({ ...route, id: 'starter', label: 'Green Lake example' }), { level: 8 });
writeFileSync(file(name), bytes);
manifest.assets[name] = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
writeFileSync(file('manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`Green Lake starter: ${Math.round(route.length)}m; ${bytes.length} compressed bytes`);
