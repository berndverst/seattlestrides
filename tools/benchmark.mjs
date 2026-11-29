import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import { Graph, meters } from '../src/graph.ts';
import { generate } from '../src/routing.ts';
import { gpx } from '../src/gpx.ts';
import { activeGreenwayLines, Greenways } from '../src/greenways.ts';

const root = resolve(process.argv[2] ?? 'public/data');
const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
for (const [file, { sha256, bytes }] of Object.entries(manifest.assets)) {
  const content = readFileSync(resolve(root, file));
  if (content.length !== bytes || createHash('sha256').update(content).digest('hex') !== sha256) throw Error(`Invalid ${file}`);
}
if (manifest.tiles) {
  const index = JSON.parse(readFileSync(resolve(root, 'tiles-index.json'), 'utf8'));
  let bytes = 0;
  for (const [name, entry] of Object.entries(index)) {
    const data = readFileSync(resolve(root, name));
    if (data.length !== entry.bytes || createHash('sha256').update(data).digest('hex') !== entry.sha256)
      throw Error(`Invalid vector tile ${name}`);
    bytes += data.length;
  }
  if (bytes !== manifest.tiles.bytes || Object.keys(index).length !== manifest.tiles.count) throw Error('Invalid vector tile count.');
}
const binary = (name) => {
  const b = gunzipSync(readFileSync(resolve(root, name)));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};
const started = performance.now();
const graph = new Graph(binary('network.bin.gz'), binary('elevation.bin.gz'));
const city = manifest.assets['city.json.gz'] ? JSON.parse(gunzipSync(readFileSync(resolve(root, 'city.json.gz')))) : undefined;
const greenways = activeGreenwayLines(city?.layers.bikeFacilities);
if (greenways.length) graph.setGreenways(new Greenways(greenways));
const buildMs = performance.now() - started;
const green = [-122.32956, 47.68412], gas = [-122.33439, 47.64766], uw = [-122.30336, 47.65354];
const suite = [
  ['Green Lake loop', 'loop', [green], 5000, []],
  ['Burke-Gilman Gas Works to UW', 'point', [gas, uw], 3200, []],
  ['Green Lake out-and-back', 'outback', [green], 5000, []],
  ['From Gas Works via Burke-Gilman to UW', 'point', [gas, [-122.31663, 47.65823], uw], 3600, [2100, 1500]],
  ['University Bridge crossing', 'point', [[-122.32248, 47.64822], [-122.32084, 47.65716]], 1600, []],
];
if (manifest.scope !== 'representative slice') {
  suite.push(
    ['Waterfront trail', 'point', [[-122.34298, 47.608611], [-122.3753, 47.63158]], 4300, []],
    ['Queen Anne grade and climb caps', 'point', [[-122.35994, 47.62941], [-122.353803, 47.6361325]], 2700, [], { grade: 28, climb: 115 }],
    ['West Seattle loop', 'loop', [[-122.40957, 47.58013]], 7000, []],
    ['Eastside I-90 trail crossing', 'point', [[-122.28665, 47.59035], [-122.252747, 47.589913]], 3000, []],
    ['Burke-Gilman beyond city limits', 'point', [[-122.283178, 47.747862], [-122.26375, 47.75784]], 2100, []],
    ['20-mile Green Lake loop', 'loop', [green], 20 * 1609.344, [], undefined, true],
    ['20-mile Green Lake out-and-back', 'outback', [green], 20 * 1609.344, [], undefined, true],
    ['20-mile Green Lake to Gas Works', 'point', [green, gas], 20 * 1609.344, [], undefined, true],
  );
}
const results = suite.map(([label, mode, points, target, legs, overrides, requireMatch]) => {
  const before = performance.now();
  let routes;
  try { routes = generate(graph, { mode, points, target, legs, flat: !!overrides, surface: 'any', ...overrides }); }
  catch (error) { return { label, routes: 0, error: String(error), points: points.map((p) => graph.snap(p, 550)?.distance ?? null) }; }
  const elapsed = Math.round(performance.now() - before);
  const nearest = routes[0];
  if (nearest) {
    const physical = nearest.samples.slice(1).reduce((a, p, i) => a + meters(nearest.samples[i].coord, p.coord), 0);
    if (Math.abs(physical - nearest.length) > 1 || nearest.samples.at(-1).m !== nearest.length) throw Error(`Distance mismatch: ${label}`);
    const exported = gpx(nearest);
    if ((exported.match(/<trkpt /g) ?? []).length !== nearest.samples.length) throw Error(`GPX track mismatch: ${label}`);
    if (process.env.STRIDE_GPX && label === 'Green Lake loop') writeFileSync(process.env.STRIDE_GPX, exported);
  }
  return { label, elapsed, routes: routes.length, bestM: nearest && Math.round(nearest.length),
    legsM: nearest?.legs.map(Math.round), matches: nearest?.within,
    requireMatch,
    trail: nearest && Math.round(nearest.trail * 100), arterial: nearest && Math.round(nearest.arterial * 100),
    greenway: nearest && Math.round((nearest.greenway ?? 0) * 100),
    overlap: nearest && Math.round(nearest.overlap * 100), grade: nearest && nearest.maxGrade.toFixed(2),
    climbM: nearest && nearest.maxClimb.toFixed(1), completeElevation: nearest?.complete };
});
console.log(JSON.stringify({ scope: manifest.scope, nodes: graph.count, edges: graph.edgeCount,
  assetBytes: Object.values(manifest.assets).reduce((a, { bytes }) => a + bytes, 0),
  tileBytes: manifest.tiles?.bytes, tileCount: manifest.tiles?.count, greenwayLines: greenways.length,
  initMs: Math.round(buildMs), results }, null, 2));
if (results.some(({ routes, matches, requireMatch }) => routes === 0 || (requireMatch && !matches))) process.exitCode = 1;
