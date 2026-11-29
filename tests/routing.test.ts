import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Graph, type Candidate, type Coord, type Request, type Sample } from '../src/graph.ts';
import { elevationProfile, meetsCaps } from '../src/elevation.ts';
import { generate } from '../src/routing.ts';
import { gpx } from '../src/gpx.ts';

function graph(coords: Coord[], edges: [number, number, number][], heights?: number[]) {
  const buffer = new ArrayBuffer(12 + coords.length * 8 + edges.length * 12);
  const view = new DataView(buffer);
  view.setUint32(0, 0x53545231);
  view.setUint32(4, coords.length, true);
  view.setUint32(8, edges.length, true);
  new Int32Array(buffer, 12, coords.length * 2).set(coords.flatMap((p) => p.map((c) => Math.round(c * 1e6))));
  new Uint32Array(buffer, 12 + coords.length * 8).set(edges.flat());
  return new Graph(buffer, Int16Array.from(heights ?? coords.map(() => 0)).buffer);
}
const sample = (m: number, z: number | null): Sample => ({ m, z, coord: [-122.3, 47.6 + m / 111195] });
const P: Coord = [-122.3, 47.6], Q: Coord = [-122.3, 47.604], R: Coord = [-122.3, 47.608];
const req = (points: Coord[], overrides: Partial<Request> = {}): Request => ({ mode: 'point', points, target: 450, legs: [], flat: false, surface: 'any', ...overrides });

test('virtual edge snaps retain partial length and one-way pedestrian legality', () => {
  const g = graph([P, R], [[0, 1, 64]]);
  const a: Coord = [-122.3, 47.602], b: Coord = [-122.3, 47.606];
  const route = generate(g, req([a, b]))[0];
  assert.ok(route.within);
  assert.ok(Math.abs(route.length - 444.78) < .1);
  assert.deepEqual(route.samples[0].coord, a);
  assert.deepEqual(generate(g, req([b, a])), []);
  assert.deepEqual(generate(g, req([a, b], { mode: 'outback', target: 900 })), []);
});

test('crossing lines with distinct OSM nodes are not a routing junction', () => {
  const coords: Coord[] = [P, R, [-122.305, Q[1]], [-122.295, Q[1]]];
  const g = graph(coords, [[0, 1, 192], [2, 3, 192]]);
  assert.deepEqual(generate(g, req([P, coords[3]], { target: 850 })), []);
});

test('ordered pins select the nearest mutually connected legal snaps', () => {
  const detour: Coord = [-122.30030, 47.6002];
  const g = graph([P, Q, R, detour, [-122.30031, 47.60057]], [[0, 1, 192], [1, 2, 192], [3, 4, 192]]);
  assert.equal(g.snap(detour)?.edge, 2);
  const route = generate(g, req([detour, Q, R], { target: 860, legs: [424, 445] }))[0];
  assert.ok(route);
  assert.ok(route.snaps[0].distance > 10 && route.snaps[0].distance < 30);
  assert.notEqual(route.snaps[0].edge, 2);
  assert.equal(route.legs.length, 2);
});

test('out-and-back searches for a two-way alternative instead of reversing a one-way edge', () => {
  const bend: Coord = [-122.301, 47.602];
  const g = graph([P, Q, bend], [[0, 1, 64], [0, 2, 192], [2, 1, 192]]);
  const route = generate(g, req([P, Q], { mode: 'outback', target: 940 }))[0];
  assert.deepEqual(route.samples[1].coord, bend);
  assert.deepEqual(route.samples.at(-2)?.coord, bend);
  assert.deepEqual(route.samples.at(-1)?.coord, P);
});

test('an automatic out-and-back trims a legal edge at target distance and counts the repeated fraction', () => {
  const g = graph([P, R], [[0, 1, 192]]);
  const route = generate(g, req([P], { mode: 'outback', target: 700 }))[0];
  assert.ok(route.within);
  assert.ok(Math.abs(route.length - 700) < 1);
  assert.ok(Math.abs(route.overlap - .5) < .001);
  assert.deepEqual(route.legs.map(Math.round), [350, 350]);
  assert.deepEqual(route.samples[0].coord, route.samples.at(-1)?.coord);
});

test('a short fixed turnaround is not mislabeled as matching a 20-mile request', () => {
  const g = graph([P, Q], [[0, 1, 192]]);
  const target = 20 * 1609.344;
  const route = generate(g, req([P, Q], { mode: 'outback', target }))[0];
  assert.ok(route);
  assert.equal(route.target, target);
  assert.equal(route.within, false);
  assert.equal(route.delta, route.length - target);
  assert.ok(route.length < 1000 && route.delta < -30_000);
});

test('point-to-point without a distance target favors usable paths, not mileage detours', () => {
  const trail: Coord = [-122.3016, 47.602];
  const far: Coord = [-122.31, 47.602];
  const g = graph([P, Q, trail, far], [[0, 1, 196], [0, 2, 192], [2, 1, 192], [0, 3, 192], [3, 1, 192]]);
  const routes = generate(g, req([P, Q], { target: null }));
  assert.ok(routes.length > 1);
  assert.ok(routes[0].trail > .9);
  assert.ok(routes.some((r) => r.arterial > .9), 'a shorter direct option is retained');
  for (const route of routes) {
    assert.equal(route.target, null);
    assert.equal(route.delta, null);
    assert.equal(route.within, null);
    assert.ok(route.length < 700);
    assert.deepEqual(route.samples[0].coord, P);
    assert.deepEqual(route.samples.at(-1)?.coord, Q);
  }
});

test('without a total target, leg targets and elevation limits still apply across waypoints', () => {
  const g = graph([P, Q, R], [[0, 1, 192], [1, 2, 192]], [0, 230, 460]);
  const preferences = req([P, Q, R], { target: null, legs: [445, null] });
  const route = generate(g, preferences)[0];
  assert.deepEqual(route.legs.map(Math.round), [445, 445]);
  assert.deepEqual(route.legTargets, [445, null]);
  assert.equal(route.within, true);
  assert.equal(route.delta, null);
  assert.deepEqual(route.samples.map((p) => p.coord), [P, Q, R]);
  const miss = generate(g, { ...preferences, legs: [110, null] })[0];
  assert.equal(miss.within, false);
  assert.equal(Math.round(miss.legs[0]), 445);
  assert.deepEqual(generate(g, { ...preferences, climb: 30 }), []);
});

test('unknown deck elevation is visible and cannot qualify for grade or climb caps', () => {
  const g = graph([P, Q, R], [[0, 1, 192], [1, 2, 224]], [0, 50, 100]);
  const route = generate(g, req([P, R], { target: 900 }))[0];
  assert.equal(route.complete, false);
  assert.equal(route.samples.at(-1)?.z, null);
  assert.deepEqual(generate(g, req([P, R], { target: 900, grade: 9 })), []);
  assert.deepEqual(generate(g, req([P, R], { target: 900, climb: 30 })), []);
});

test('rolling uphill grade is directional and an unknown section never qualifies', () => {
  const points = [sample(0, 0), sample(60, 6), sample(120, 12), sample(180, 18)];
  const up = elevationProfile(points);
  const down = elevationProfile(points.map((p, i) => ({ ...p, z: points[points.length - 1 - i].z })));
  assert.equal(up.maxGrade, 10);
  assert.equal(down.maxGrade, 0);
  assert.equal(meetsCaps(up, 9.99), false);
  assert.equal(meetsCaps(up, 10), true);
  assert.equal(meetsCaps(down, 0), true);
  assert.equal(meetsCaps(elevationProfile([sample(0, 0), sample(60, null), sample(120, 0)]), undefined, 0), false);
});

test('one sustained climb spans small dips but resets after a notable descent', () => {
  const profile = (...entries: number[]) => elevationProfile(entries.map((z, i) => sample(i * 70, z)));
  assert.ok(profile(0, 18, 15, 30, 30).maxClimb > 28);
  const hills = profile(0, 18, 4, 25, 25);
  assert.ok(hills.maxClimb < 22 && hills.maxClimb > 18);
  assert.ok(hills.gain > 34);
});

test('cap reevaluates a sustained ascent across a required waypoint', () => {
  const g = graph([P, Q, R], [[0, 1, 192], [1, 2, 192]], [0, 230, 460]);
  const request = req([P, Q, R], { target: 890, legs: [444, 444], climb: 30 });
  assert.ok(generate(g, req([P, Q], { climb: 30 })).length);
  assert.ok(generate(g, req([Q, R], { climb: 30 })).length);
  assert.deepEqual(generate(g, request), []);
  const route = generate(g, { ...request, climb: 50 })[0];
  assert.equal(route.within, true);
  assert.equal(route.legs.length, 2);
  assert.equal(route.samples.at(-1)?.m, route.length);
});

test('GPX is an escaped track and does not invent elevation or include transit points', () => {
  const route = { samples: [sample(0, 12), sample(60, null)],
    transit: { steps: [{ text: 'Board', from: [-1, -2] }], walkPaths: [], coverage: '' } } as Candidate;
  const xml = gpx(route, 'Seattle & "trail"');
  assert.match(xml, /<name>Seattle &amp; &quot;trail&quot;<\/name>/);
  assert.equal(xml.match(/<trkpt /g)?.length, 2);
  assert.equal(xml.match(/<ele>/g)?.length, 1);
  assert.match(xml, /<copyright author="OpenStreetMap contributors">/);
  assert.doesNotMatch(xml, /Board|lon="-1\./);
});
