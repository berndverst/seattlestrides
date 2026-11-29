import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Graph, meters } from '../src/graph.ts';
import { meetsCaps } from '../src/elevation.ts';
import { activeGreenwayLines, Greenways } from '../src/greenways.ts';
import { parseFeeds, planTransit } from '../src/transit.ts';

const [root, output, ...paths] = process.argv.slice(2);
if (!root || !output || !paths.length) throw Error('Usage: transit-matrix.mjs SNAPSHOT OUTPUT METRO_ZIP [SOUND_ZIP]');
const load = (name) => gunzipSync(readFileSync(join(root, name)));
const buffer = (data) => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
const t0 = performance.now();
const transit = parseFeeds(paths.map((path) => ({ name: basename(path), data: buffer(readFileSync(path)) })));
const graph = new Graph(buffer(load('network.bin.gz')), buffer(load('elevation.bin.gz')));
const assetManifest = readFileSync(join(root, 'manifest.json'));
if (JSON.parse(assetManifest).assets['city.json.gz']) {
  const city = JSON.parse(load('city.json.gz'));
  const lines = activeGreenwayLines(city.layers.bikeFacilities);
  if (lines.length) graph.setGreenways(new Greenways(lines));
}
const cases = [
  ['Green Lake to Gas Works', [-122.32956, 47.68412], [-122.33439, 47.64766], 4200],
  ['Waterfront to Volunteer Park', [-122.34298, 47.608611], [-122.3157, 47.6313], 5000],
  ['Alki to Lincoln Park', [-122.40957, 47.58013], [-122.3964, 47.5354], 5100],
  ['Burke-Gilman to Green Lake', [-122.30336, 47.65354], [-122.32956, 47.68412], 5200],
  ['Kerry Park to Judkins', [-122.35994, 47.62941], [-122.30172, 47.58998], 5900],
];
const times = ['2026-11-28T07:00', '2026-11-28T13:00', '2026-11-28T22:45', '2026-11-29T13:00',
  '2026-12-01T10:30', '2026-12-25T13:00'];
const write = (value) => appendFileSync(output, JSON.stringify(value) + '\n');
const header = { event: 'start', coverage: transit.coverage, versions: transit.versions, trips: transit.trips.length,
  digest: createHash('sha256').update(assetManifest).digest('hex'), indexingMs: Math.round(performance.now() - t0) };
writeFileSync(output, '');
write(header);
console.log(JSON.stringify(header));
const stats = { scenarios: 0, withRoutes: 0, hits: 0, candidates: 0, withTransfers: 0, agencyShapes: 0, capped: 0, alternateStarts: 0 };
for (const [label, origin, finish, target] of cases) for (const [i, departure] of times.entries()) {
  const t = performance.now();
  const req = { mode: 'transit', points: [origin, finish], target, legs: [], flat: i % 2 === 0,
    surface: 'any', departure, ...(i % 3 === 2 ? { grade: 17, climb: 70 } : {}) };
  const result = planTransit(graph, transit, req);
  stats.scenarios++;
  if (result.length) stats.withRoutes++;
  if (result.some((r) => r.within)) stats.hits++;
  if (req.grade && result.length) stats.capped++;
  let transfers = 0, shapes = 0;
  for (const route of result) {
    if (!route.transit || !meetsCaps(route, req.grade, req.climb)) throw Error('Missing transit or violated a hard climb constraint.');
    if (meters(origin, route.samples[0].coord) < 350 || route.snaps[0].distance > 45
      || route.samples.at(-1).m !== route.length) throw Error('Transit and run start were not kept distinct.');
    const rides = route.transit.steps.filter(({ text }) => text.includes('Take ')).length;
    if (rides < 1 || rides > 3) throw Error('Unexpected agency boarding count.');
    if (rides > 1) transfers++;
    shapes += route.transit.ridePaths?.length ?? 0;
    stats.candidates++;
  }
  stats.withTransfers += transfers;
  stats.agencyShapes += shapes;
  if (result.length > 1) stats.alternateStarts += result.length - 1;
  write({ event: 'case', label, departure, capped: !!req.grade, routes: result.length, transfers, shapes,
    hits: result.filter((r) => r.within).length, elapsed: Math.round(performance.now() - t) });
  if (stats.scenarios % 5 === 0) console.log(`${stats.scenarios}/${cases.length * times.length} scheduled cases`);
}
const seed = { mode: 'transit', points: cases[0].slice(1, 3), target: 4200, legs: [], flat: false, surface: 'any' };
for (const departure of ['2029-01-01T13:00', '2026-03-08T02:30', '2026-11-01T01:30']) {
  try { planTransit(graph, transit, { ...seed, departure }); }
  catch (error) {
    if (!String(error).includes('No valid timetable') && !String(error).includes('invalid or ambiguous')) throw error;
    continue;
  }
  throw Error(`Invalid local time or outside feed coverage was accepted: ${departure}`);
}
if (!stats.candidates || !stats.agencyShapes) throw Error('No real timetable offer with mapped agency geometry.');
write({ event: 'summary', ...stats });
console.log(JSON.stringify(stats, null, 2));
