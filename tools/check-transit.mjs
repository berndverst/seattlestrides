import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Graph } from '../src/graph.ts';
import { parseFeeds, planTransit } from '../src/transit.ts';
import { gpx } from '../src/gpx.ts';

function bytes(data) { return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength); }
const [dir, ...paths] = process.argv.slice(2);
const t0 = performance.now();
const transit = parseFeeds(paths.map((file) => ({ name: basename(file), data: bytes(readFileSync(file)) })));
const indexingMs = Math.round(performance.now() - t0);
const graph = new Graph(...['network', 'elevation'].map((name) => bytes(gunzipSync(readFileSync(join(dir, `${name}.bin.gz`))))));
const points = [[-122.32956, 47.68412], [-122.33439, 47.64766]];
const request = { mode: 'transit', points, target: 4200, legs: [], flat: false, surface: 'any', departure: '2026-11-28T13:00' };
const t1 = performance.now();
const routes = planTransit(graph, transit, request);
const routingMs = Math.round(performance.now() - t1);
if (!routes.length || !routes[0].transit?.steps.some(({ text }) => text.includes('Take '))) throw Error('Expected real transit and running directions.');
const exported = gpx(routes[0]);
if ((exported.match(/<trkpt /g) ?? []).length !== routes[0].samples.length) throw Error('Transit export is not run-only.');
try {
  planTransit(graph, transit, { ...request, departure: '2029-01-01T12:00' });
  throw Error('Expired feed accepted');
} catch (e) {
  if (!String(e).includes('No valid timetable')) throw e;
}
console.log(JSON.stringify({ timetable: transit.coverage, stops: transit.stops.length, trips: transit.trips.length,
  feedVersions: transit.versions, indexingMs, routingMs,
  routes: routes.map((r) => ({ routeM: Math.round(r.length), steps: r.transit.steps.length,
    rideGeometry: r.transit.ridePaths?.map((ride) => ride.length), matches: r.within })) }, null, 2));
