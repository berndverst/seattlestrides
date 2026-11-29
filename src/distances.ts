import { interpolate, meters, type Candidate, type Coord, type Sample } from './graph.ts';

export const MILE = 1609.344;

export function sampleAtDistance(samples: readonly Sample[], distance: number): Sample | undefined {
  if (!samples.length || !Number.isFinite(distance) || distance < samples[0].m || distance > samples[samples.length - 1].m) return;
  let low = 0, high = samples.length - 1;
  while (high - low > 1) {
    const mid = (low + high) >>> 1;
    if (samples[mid].m <= distance) low = mid; else high = mid;
  }
  const a = samples[low], b = samples[high];
  if (a.m === distance) return a;
  if (b.m === distance) return b;
  const f = (distance - a.m) / (b.m - a.m);
  return { m: distance, coord: interpolate(a.coord, b.coord, f), z: a.z === null || b.z === null ? null : a.z + f * (b.z - a.z) };
}

export function distanceMarks(samples: readonly Sample[], step: number) {
  if (!Number.isFinite(step) || step <= 0) return [];
  const end = samples[samples.length - 1]?.m ?? 0;
  const first = samples[0]?.m ?? 0;
  const count = Math.floor((end - first + 1e-8) / step);
  return Array.from({ length: count }, (_, i) => {
    const at = first + (i + 1) * step;
    return { index: i + 1, sample: sampleAtDistance(samples, Math.min(end, at))! };
  });
}

const xScale = 75000, yScale = 111195, tolerance = 26;
const bin = (p: Coord) => [Math.floor(p[0] * xScale / tolerance), Math.floor(p[1] * yScale / tolerance)] as const;
const slot = (x: number, y: number) => `${x},${y}`;
export type Corridor = { points: Coord[]; cells: Map<string, Coord[]> };

export function corridor(route: Pick<Candidate, 'samples'>): Corridor {
  const points = distanceMarks(route.samples, 22).map(({ sample }) => sample.coord);
  if (route.samples.length) points.push(route.samples[0].coord, route.samples[route.samples.length - 1].coord);
  const cells = new Map<string, Coord[]>();
  for (const p of points) {
    const id = slot(...bin(p));
    const previous = cells.get(id);
    if (previous) previous.push(p); else cells.set(id, [p]);
  }
  return { points, cells };
}

export function sameCorridor(a: Corridor, b: Corridor) {
  if (!a.points.length || !b.points.length) return false;
  function fraction(from: Corridor, to: Corridor) {
    let hits = 0;
    for (const p of from.points) {
      const [x, y] = bin(p);
      let found = false;
      for (let i = x - 1; i <= x + 1 && !found; i++) for (let j = y - 1; j <= y + 1 && !found; j++) {
        found = (to.cells.get(slot(i, j)) ?? []).some((q) => meters(p, q) <= tolerance);
      }
      if (found) hits++;
    }
    return hits / from.points.length;
  }
  return fraction(a, b) >= .83 && fraction(b, a) >= .83;
}
