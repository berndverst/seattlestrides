import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { corridor, distanceMarks, MILE, sameCorridor, sampleAtDistance } from '../src/distances.ts';
import type { Coord, Sample } from '../src/graph.ts';
import { gradeSegments } from '../src/grade-map.ts';
import { Greenways } from '../src/greenways.ts';
import { placeDistanceLabel } from '../src/marker-layout.ts';

const p = (m: number, x: number, y = 47.6, z: number | null = 0): Sample => ({ m, coord: [x, y], z });

test('full mile and kilometer marks use traveled distance on a closed loop', () => {
  const loop = [p(0, -122.3), p(1000, -122.29), p(1900, -122.29, 47.61), p(3000, -122.3)];
  const km = distanceMarks(loop, 1000), mi = distanceMarks(loop, MILE);
  assert.deepEqual(km.map((mark) => mark.sample.m), [1000, 2000, 3000]);
  assert.deepEqual(km[2].sample.coord, loop[0].coord);
  assert.equal(mi.length, 1);
  assert.equal(mi[0].sample.m, MILE);
  assert.ok(mi[0].sample.coord[1] > 47.606 && mi[0].sample.coord[1] < 47.608);
});

test('out-and-back distance grows past the turn even when markers share a location', () => {
  const run = [p(0, -122.3), p(2000, -122.28, 47.6, null), p(4000, -122.3)];
  const marks = distanceMarks(run, 1000);
  assert.deepEqual(marks.map((m) => m.index), [1, 2, 3, 4]);
  assert.deepEqual(marks[0].sample.coord, marks[2].sample.coord);
  assert.equal(marks[0].sample.z, null);
  assert.equal(sampleAtDistance(run, 4000), run[2]);
  assert.equal(sampleAtDistance(run, 4001), undefined);
  assert.deepEqual(distanceMarks(run, 0), []);
});

test('alternates on a parallel sidewalk are duplicates; a neighborhood away is distinct', () => {
  const path = (pts: Coord[]) => corridor({ samples: pts.map((coord, i) => ({ coord, m: i * 1000, z: null })) });
  const original = path([[-122.3, 47.6], [-122.32, 47.609], [-122.33, 47.608]]);
  const parallel = path([[-122.30008, 47.60006], [-122.32008, 47.60906], [-122.33008, 47.60806]]);
  const different = path([[-122.3, 47.6], [-122.32, 47.605], [-122.33, 47.608]]);
  assert.equal(sameCorridor(original, parallel), true);
  assert.equal(sameCorridor(original, different), false);
});

test('route grade colors preserve gaps and reflect running direction', () => {
  const samples = [p(0, -122.3, 47.6, 0), p(60, -122.299, 47.6, 9), p(120, -122.298, 47.6, null),
    p(180, -122.297, 47.6, 11), p(240, -122.296, 47.6, 7)];
  assert.deepEqual(gradeSegments(samples).map((s) => s.band), ['steep', 'unknown', 'downhill']);
  const reverse = samples.slice().reverse().map((s) => ({ ...s, m: 240 - s.m }));
  assert.deepEqual(gradeSegments(reverse).map((s) => s.band), ['moderate', 'unknown', 'downhill']);
});

test('Seattle greenway affinity requires aligned nearby segments', () => {
  const lines: Coord[][] = [[[-122.3, 47.6], [-122.295, 47.6]]];
  const match = new Greenways(lines);
  assert.equal(match.near([-122.299, 47.60007], [-122.298, 47.60007]), true);
  assert.equal(match.near([-122.299, 47.5999], [-122.299, 47.6001]), false);
  assert.equal(match.near([-122.299, 47.601], [-122.298, 47.601]), false);
});

test('mile and kilometer labels avoid each other and the location pins', () => {
  const occupied = [{ left: 87, right: 113, top: 87, bottom: 113 }];
  const start = { x: 100, y: 100 }, view = { x: 390, y: 340 };
  const first = placeDistanceLabel(start, '1 mi', view, occupied);
  const next = placeDistanceLabel({ x: 106, y: 100 }, '2 mi', view, occupied);
  assert.notDeepEqual(first, [0, -6]);
  assert.notDeepEqual(first, next);
  assert.equal(occupied.length, 3);
});
