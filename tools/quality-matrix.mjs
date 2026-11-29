import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { corridor, sameCorridor } from '../src/distances.ts';
import { meetsCaps } from '../src/elevation.ts';
import { Graph, meters } from '../src/graph.ts';
import { activeGreenwayLines, Greenways } from '../src/greenways.ts';
import { generate, MAX_OPTIONS, MAX_ROUNDS } from '../src/routing.ts';

const [root, output, level = 'quick', scenarioFilter] = process.argv.slice(2);
if (!root || !output || !['quick', 'full', 'diagnose'].includes(level))
  throw Error('Usage: quality-matrix.mjs SNAPSHOT OUTPUT [quick|full|diagnose] [scenario regex]');
const filter = scenarioFilter && new RegExp(scenarioFilter, 'i');
const load = (file) => gunzipSync(readFileSync(join(root, file)));
const buffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const graph = new Graph(buffer(load('network.bin.gz')), buffer(load('elevation.bin.gz')));
const manifestBytes = readFileSync(join(root, 'manifest.json'));
const manifest = JSON.parse(manifestBytes);
if (manifest.assets['city.json.gz']) {
  const city = JSON.parse(load('city.json.gz'));
  const greenways = activeGreenwayLines(city.layers.bikeFacilities);
  if (greenways.length) graph.setGreenways(new Greenways(greenways));
}
const { places } = JSON.parse(load('lookup.json.gz'));
const neighborhoods = [
  ['Green Lake East Beach', [-122.32956, 47.68412]], ['Gas Works Park', [-122.33439, 47.64766]],
  ['Alki Beach', [-122.40957, 47.58013]], ['Kerry Park', [-122.35994, 47.62941]],
  ['Elliott Bay Trail', [-122.36955, 47.62611]], ['UW Burke-Gilman', [-122.30336, 47.65354]],
  ['Discovery Park', null], ['Lincoln Park', null], ['Seward Park', null], ['Magnuson Park', null],
  ['Carkeek Park', null], ['Volunteer Park', null], ['Judkins Park', null], ['Genesee Park', null],
  ['Lincoln Park North', [-122.3964, 47.5354]], ['Columbia City', null], ['South Park', null],
  ['Northacres Park', null], ['Jefferson Park', null], ['Golden Gardens Park', null],
  ['I-90 bridge landing', [-122.252747, 47.589913]], ['Lake Forest Park Burke-Gilman', [-122.283178, 47.747862]]
];
const anchor = (label, preset) => {
  const query = label.toLowerCase();
  const location = preset ?? places.filter(([name]) => name.toLowerCase() === query)
    .map(([, lon, lat]) => [lon, lat]).find((p) => graph.snap(p));
  const s = location && graph.snap(location);
  return s ? { label, point: s.point } : null;
};
const available = neighborhoods.map(([name, p]) => anchor(name, p)).filter(Boolean);
const chosen = level === 'quick' ? available.slice(0, 7) : available;
const configs = [
  { title: 'trail-first', flat: false, surface: 'any' },
  { title: 'flat-paved', flat: true, surface: 'paved' },
  { title: 'moderate-caps', flat: true, surface: 'any', grade: 17, climb: 65 },
  { title: 'prefer-unpaved', flat: false, surface: 'unpaved' },
  { title: 'strict-caps', flat: true, surface: 'paved', grade: 7, climb: 35 }
].slice(0, level === 'quick' ? 2 : level === 'diagnose' ? 3 : 5);
const lengths = level === 'quick' ? [3200, 6500] : level === 'diagnose' ? [4500, 8050, 15000] : [1900, 3200, 5000, 8050, 12000, 17500];
const modes = level === 'quick' ? ['loop', 'point'] : ['loop', 'point', 'outback'];
const counters = {};
const receive = (key, principal, all, ms) => {
  const row = counters[key] ??= { scenarios: 0, routes: 0, initialFits: 0, laterFits: 0, noRoute: 0, added: 0, elapsed: [] };
  row.scenarios++;
  row.routes += all.length;
  row.initialFits += principal.some((r) => r.within) ? 1 : 0;
  row.laterFits += !principal.some((r) => r.within) && all.some((r) => r.within) ? 1 : 0;
  row.noRoute += all.length ? 0 : 1;
  row.added += all.length - principal.length;
  row.elapsed.push(ms);
};
const benchmarks = [];
for (const src of chosen) for (const target of lengths) for (const mode of modes) for (const { title, ...policy } of configs) {
  const candidates = available.filter((other) => other !== src).map((other) => ({
    ...other, score: Math.abs(meters(src.point, other.point) - target * .61)
  })).sort((a, b) => a.score - b.score);
  const end = candidates[0];
  if (mode === 'point' && meters(src.point, end.point) > target * 1.6) continue;
  let way = null;
  if (mode === 'point' && target >= 4800) {
    way = candidates.filter((where) => where.label !== end.label)
      .sort((a, b) => legRank(a.point) - legRank(b.point))[0];
  }
  function legRank(p) { return Math.abs(meters(src.point, p) - .42 * target) + Math.abs(meters(p, end.point) - .42 * target); }
  const points = mode === 'point' ? [src.point, ...(way ? [way.point] : []), end.point] : [src.point];
  const legs = way ? [target * .46, target * .54] : [];
  const req = { mode, points, legs, target, ...policy };
  if (filter && !filter.test(`${src.label} | ${mode} | ${title} | ${target}`)) continue;
  benchmarks.push({ req, title, source: src.label, finish: mode === 'point' ? end.label : null, via: way?.label });
}
const header = {
  event: 'start', source: basename(root), digest: createHash('sha256').update(manifestBytes).digest('hex'),
  mode: level, scenarios: benchmarks.length, anchors: available.map((p) => p.label), started: new Date().toISOString()
};
writeFileSync(output, JSON.stringify(header) + '\n');
console.log(JSON.stringify(header));
const start = performance.now();
if (!benchmarks.length) throw Error('No scenarios matched the filter.');
for (const [i, { req, ...info }] of benchmarks.entries()) {
  const t = performance.now();
  const principal = generate(graph, req);
  const firstMs = Math.round(performance.now() - t);
  const routes = [...principal];
  const tries = level === 'quick' ? 2 : level === 'diagnose' ? 4 : MAX_ROUNDS;
  for (let round = 1; round < tries && routes.length < MAX_OPTIONS; round++) {
    routes.push(...generate(graph, req, { round, previous: routes, limit: Math.min(3, MAX_OPTIONS - routes.length) }));
  }
  const shapes = [];
  for (const route of routes) {
    const length = route.samples.slice(1).reduce((a, b, j) => a + meters(b.coord, route.samples[j].coord), 0);
    if (Math.abs(length - route.length) > 2 || route.samples.at(-1).m !== route.length) throw Error(`Route distance and geometry disagree: ${i}`);
    if (!meetsCaps(route, req.grade, req.climb)) throw Error(`Hard cap relaxed: ${i}`);
    if (route.target !== req.target || Math.abs(route.delta - route.length + route.target) > .001) throw Error(`Target changed: ${i}`);
    if (req.mode === 'loop' || req.mode === 'outback') {
      if (meters(route.samples[0].coord, route.samples.at(-1).coord) > .5) throw Error(`Return route did not close: ${i}`);
    }
    if (route.legTargets.some((v, j) => v !== (req.legs[j] ?? null))) throw Error(`Leg target changed: ${i}`);
    const newShape = corridor(route);
    if (shapes.some((s) => sameCorridor(s, newShape))) throw Error(`Geographically duplicate options: ${i}`);
    shapes.push(newShape);
    const match = Math.abs(route.delta) <= req.target * .05 && route.legs.every((d, j) =>
      req.legs[j] == null || Math.abs(d - req.legs[j]) <= .05 * req.legs[j]);
    if (route.within !== match) throw Error(`Precision label disagrees: ${i}`);
  }
  const totalMs = Math.round(performance.now() - t);
  receive(`mode:${req.mode}`, principal, routes, totalMs);
  receive(`profile:${info.title}`, principal, routes, totalMs);
  const fits = routes.filter((r) => r.within).length;
  const row = {
    event: 'case', i: i + 1, ...info, mode: req.mode, targetM: req.target, firstMs, totalMs,
    initial: principal.length, added: routes.length - principal.length, fits,
    nearestDeltaM: routes.length ? Math.round(Math.min(...routes.map((r) => Math.abs(r.delta)))) : null,
    bestTrailPercent: routes.length ? Math.round(Math.max(...routes.map((r) => r.trail)) * 100) : null,
    routeCompleteElevation: routes.filter((r) => r.complete).length
  };
  appendFileSync(output, JSON.stringify(row) + '\n');
  if ((i + 1) % 25 === 0) console.log(`${i + 1}/${benchmarks.length} scenarios, ${Math.round((performance.now() - start) / 1000)} s, latest ${row.source} ${row.mode}`);
}
for (const stats of Object.values(counters)) {
  const times = stats.elapsed.sort((a, b) => a - b);
  stats.p50Ms = times[Math.floor(times.length * .5)];
  stats.p95Ms = times[Math.floor(times.length * .95)];
  delete stats.elapsed;
}
const result = { event: 'summary', seconds: Math.round((performance.now() - start) / 1000), counters };
appendFileSync(output, JSON.stringify(result) + '\n');
console.log(JSON.stringify(result, null, 2));
