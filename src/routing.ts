import { Graph, interpolate, meters, type Candidate, type Coord, type Path, type Request, type Sample, type Snap } from './graph.ts';
import { elevationProfile, meetsCaps } from './elevation.ts';
import { corridor, sameCorridor, type Corridor } from './distances.ts';

const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
const offset = (p: Coord, east: number, north: number): Coord => [
  p[0] + east / (111195 * Math.cos(p[1] * Math.PI / 180)), p[1] + north / 111195
];
const radius = 130;
type Query = ReturnType<Graph['attach']>;
type Option = { paths: Path[]; query: Query; len: number; score: number };
export type Explore = { round?: number; previous?: Candidate[]; limit?: number };
export const MAX_ROUNDS = 6;
export const MAX_OPTIONS = 15;
const capped = (req: Request) => req.grade !== undefined || req.climb !== undefined;
const searchBudget = (distance: number, round: number) => Math.min(290_000,
  110_000 + Math.round(Math.max(0, distance - 5000) * 7) + round * 9500);
export const LONG_DISTANCE = 18_000;

function bearings(p: Coord, r: number, count: number, turn = 0): Coord[] {
  return Array.from({ length: count }, (_, i) => {
    const theta = (i + turn) * 2 * Math.PI / count;
    return offset(p, r * Math.cos(theta), r * Math.sin(theta));
  });
}

function longAnchors(graph: Graph, p: Coord, distance: number, group: number, terrain: boolean,
                     round: number, fractions: number[], reversible = false) {
  const found: Snap[] = [];
  for (const [j, fraction] of fractions.entries()) {
    for (const probe of bearings(p, distance * fraction, 10, round * .29 + j * .37)) {
      const snap = graph.snap(probe, 300, group, terrain, reversible)
        ?? graph.snap(probe, Math.min(1400, distance * .05), group, terrain, reversible);
      if (snap && !found.some((s) => meters(s.point, snap.point) < 1200)) found.push(snap);
    }
  }
  return found;
}

function merge(paths: Path[]): Path {
  return {
    nodes: paths.flatMap((p, i) => i ? p.nodes.slice(1) : p.nodes),
    edges: paths.flatMap((p) => p.edges),
    length: sum(paths.map((p) => p.length))
  };
}

function trimOutbound(graph: Graph, path: Path, query: Query, desired: number) {
  if (path.length <= desired) return { path, query };
  let length = 0;
  for (const [i, arc] of path.edges.entries()) {
    const distance = graph.lengths[arc.edge] * arc.fraction;
    if (length + distance < desired) { length += distance; continue; }
    const remaining = desired - length;
    if (remaining < .001) return { path: { nodes: path.nodes.slice(0, i + 1), edges: path.edges.slice(0, i), length }, query };
    if (distance - remaining < .001) return {
      path: { nodes: path.nodes.slice(0, i + 2), edges: path.edges.slice(0, i + 1), length: length + distance }, query
    };
    const from = path.nodes[i];
    const progress = remaining / distance;
    const end = graph.count + query.extra.points.length;
    const a = graph.height(from, query.extra), b = graph.height(arc.to, query.extra);
    const height = a === null || b === null || graph.flags(arc.edge) & 32 ? NaN : a + (b - a) * progress;
    const coord = interpolate(graph.coord(from, query.extra), graph.coord(arc.to, query.extra), progress);
    return {
      path: { nodes: [...path.nodes.slice(0, i + 1), end], edges: [...path.edges.slice(0, i), { ...arc, to: end, fraction: arc.fraction * progress }], length: desired },
      query: { ...query, extra: { ...query.extra, points: [...query.extra.points, coord], heights: [...query.extra.heights, height] } }
    };
  }
  return { path, query };
}

function turnaroundTarget(req: Request & { target: number }) {
  const targets = [req.target / 2, ...req.legs.filter((aim): aim is number => aim !== null)];
  const low = Math.max(...targets.map((m) => .95 * m));
  const high = Math.min(...targets.map((m) => 1.05 * m));
  return low <= high ? Math.min(high, Math.max(low, targets[0])) : targets[0];
}

function waypointOptions(graph: Graph, snaps: Snap[], from: number, to: number, aim: number | null, req: Request, round: number): Option[] {
  const choices: Option[] = [], keys = new Set<string>();
  const original = graph.attach(snaps);
  const p = snaps[from].point, q = snaps[to].point;
  const chord = meters(p, q);
  const terrain = capped(req), group = graph.component(snaps[from].edge, terrain);
  const limit = aim === null ? Math.max(4000, chord * 6) : Math.max(3500, aim * 3, chord * 3);
  const add = (paths: (Path | undefined)[], query: Query) => {
    if (paths.some((path) => !path)) return;
    const joined = merge(paths as Path[]);
    if (aim !== null && joined.length < 20) return;
    const id = `${joined.edges.map(({ edge }) => edge).join(',')}:${Math.round(joined.length * 10)}`;
    if (keys.has(id)) return;
    keys.add(id);
    const arterial = sum(joined.edges.map(({ edge, fraction }) => (graph.flags(edge) & 7) === 4 ? graph.lengths[edge] * fraction : 0));
    const repeats = new Map<number, number>();
    let duplicate = 0;
    for (const { edge, fraction } of joined.edges) {
      const previous = repeats.get(edge) ?? 0;
      duplicate += graph.lengths[edge] * Math.min(fraction, Math.max(0, previous + fraction - 1));
      repeats.set(edge, previous + fraction);
    }
    choices.push({ paths: [joined], query, len: joined.length,
      score: (aim === null ? joined.length : Math.abs(joined.length - aim) * .8) + arterial * .44 + duplicate * .52 });
  };
  const path = (ids: number[], query: Query, variant: number, detour: boolean) => {
    const paths: Path[] = [];
    for (let i = 1; i < ids.length; ++i) {
      const avoid = i > 1 && detour ? new Set(paths.flatMap((p) => p.edges.map((a) => a.edge))) : undefined;
      const step = meters(graph.coord(query.nodes[ids[i - 1]], query.extra), graph.coord(query.nodes[ids[i]], query.extra));
      const found = graph.search(query.nodes[ids[i - 1]], query.nodes[ids[i]], query.extra,
        { request: req, variant, avoid, seed: round ? round * 7 + variant + i : undefined, budget: searchBudget(step, round),
          heuristicWeight: aim !== null && aim >= LONG_DISTANCE ? 1.45 : undefined }, limit);
      if (!found) return;
      paths.push(found);
    }
    add(paths, query);
  };
  const same = chord < 10;
  if (!same || aim === null) {
    for (let v = 0; v < 4; v++) path([from, to], original, v, false);
    const first = choices[0]?.paths[0];
    if (first) {
      const alternate = graph.search(original.nodes[from], original.nodes[to], original.extra,
        { request: req, variant: round % 4, avoid: new Set(first.edges.map((a) => a.edge)), seed: round,
          budget: searchBudget(chord, round) }, limit);
      add([alternate], original);
    }
    if (aim === null) {
      const shortest = Math.min(...choices.map((c) => c.len));
      return choices.filter((c) => c.len <= shortest * 1.5 + 150).sort((a, b) => a.score - b.score);
    }
  }
  const mid = interpolate(p, q, .5);
  if (aim >= LONG_DISTANCE && aim > chord * 1.3) {
    // At city scale the ideal ring can be water or beyond the graph. Use multiple inland radii
    // and chain shorter legal paths so the search does not depend on one distant turnaround.
    const anchors = longAnchors(graph, mid, aim, group, terrain, round, [.16, .22, .29, .36]);
    const direct = anchors.map((a) => ({ a, estimate: meters(p, a.point) + meters(a.point, q) }))
      .sort((a, b) => Math.abs(a.estimate - aim * .76) - Math.abs(b.estimate - aim * .76));
    for (const [i, { a }] of direct.slice(0, 10).entries()) {
      const query = graph.attach([...snaps, a]);
      path([from, snaps.length, to], query, (i + round) % 4, true);
    }
    const combinations = anchors.flatMap((a, i) => anchors.flatMap((b, j) => {
      if (i === j || (same && (round % 2 === 0 ? i > j : i < j))) return [];
      const first = meters(p, a.point), middle = meters(a.point, b.point), last = meters(b.point, q);
      if (Math.min(first, middle, last) < aim * .105) return [];
      const length = first + middle + last;
      if (length > aim * 1.045) return [];
      const balance = (Math.max(first, middle, last) - Math.min(first, middle, last)) * .17;
      return [{ a, b, score: Math.abs(length - aim * (.81 + (round % 3 - 1) * .05)) + balance }];
    })).sort((a, b) => a.score - b.score);
    const used = new Map<number, number>();
    let tested = 0;
    for (const { a, b } of combinations) {
      if ((used.get(a.edge) ?? 0) >= 3 || (used.get(b.edge) ?? 0) >= 3) continue;
      used.set(a.edge, (used.get(a.edge) ?? 0) + 1);
      used.set(b.edge, (used.get(b.edge) ?? 0) + 1);
      const query = graph.attach([...snaps, a, b]);
      path([from, snaps.length, snaps.length + 1, to], query, tested % 4, true);
      if (++tested >= 16) break;
    }
    if (choices.some((c) => Math.abs(c.len - aim) <= aim * .05))
      return choices.sort((a, b) => a.score - b.score).slice(0, terrain ? 18 : 13);
  }
  const expansion = [1, .91, 1.18, .8, 1.29, .96][round % 6];
  const detour = (same ? aim * .34 : Math.sqrt(Math.max(0, aim ** 2 - chord ** 2)) * .39) * expansion;
  if (same || (aim > chord * 1.10 && detour >= 85)) {
    const radiusFactors = same ? [.86, 1.13] : [.83, 1.17];
    for (const [j, factor] of radiusFactors.entries()) {
      const probes = bearings(mid, detour * factor, same ? 10 : 8, j / 2 + round * .291);
      for (const [i, probe] of probes.entries()) {
        const anchor = graph.snap(probe, radius, group, terrain);
        if (!anchor || meters(anchor.point, p) < 60 || (!same && meters(anchor.point, q) < 60)) continue;
        const query = graph.attach([...snaps, anchor]);
        path([from, snaps.length, to], query, (i + j) % 4, true);
        if (same && (i + round) % 2 === 0) {
          const second = graph.snap(probes[(i + (round % 2 ? 3 : 2)) % probes.length], radius, group, terrain);
          if (second && meters(second.point, anchor.point) > 80) {
            const triangle = graph.attach([...snaps, anchor, second]);
            path([from, snaps.length, snaps.length + 1, to], triangle, i % 4, true);
          }
        }
      }
    }
  }
  return choices.sort((a, b) => a.score - b.score).slice(0, req.grade !== undefined || req.climb !== undefined ? 18 : 13);
}

function outBackOptions(graph: Graph, snaps: Snap[], req: Request & { target: number }, round: number): Option[][] {
  const out: Option[][] = [];
  const suppliedTurn = snaps.length > 1;
  const terrain = capped(req), group = graph.component(snaps[0].edge, terrain);
  const desired = turnaroundTarget(req);
  const turns = suppliedTurn ? [snaps] : req.target >= LONG_DISTANCE
    ? longAnchors(graph, snaps[0].point, req.target, group, terrain, round, [.25, .35, .43, .52], true)
      .sort((a, b) => Math.abs(meters(snaps[0].point, a.point) - desired * .77) - Math.abs(meters(snaps[0].point, b.point) - desired * .77))
      .slice(0, 16).map((s) => [snaps[0], s])
    : [.36, .44, .53].flatMap((f, g) =>
    bearings(snaps[0].point, req.target * f * (1 + [0, -.10, .09, -.19, .16, -.04][round % 6]), 8, g * .33 + round * .287).flatMap((p) => {
      const s = graph.snap(p, radius, group, terrain, true);
      return s && s.distance <= radius ? [[snaps[0], s]] : [];
    })
  );
  for (const list of turns) {
    const query = graph.attach(list);
    for (let variant = 0; variant < (suppliedTurn ? 4 : 2); variant++) {
      const outward: Path[] = [];
      for (let i = 1; i < list.length; i++) {
        const step = meters(list[i - 1].point, list[i].point);
        const path = graph.search(query.nodes[i - 1], query.nodes[i], query.extra,
          { request: req, variant, seed: round ? round * 4 + variant : undefined, budget: searchBudget(step, round), reversible: true,
            heuristicWeight: req.target >= LONG_DISTANCE ? 1.45 : undefined },
          Math.max(5000, req.target * 3));
        if (!path) break;
        outward.push(path);
      }
      if (outward.length !== list.length - 1 || outward.some((p) => p.edges.some((arc) => (graph.flags(arc.edge) >> 6) !== 3))) continue;
      const combined = merge(outward);
      const plan = suppliedTurn ? { query, path: combined } : trimOutbound(graph, combined, query, desired);
      const all = plan.path, back: Path = {
        nodes: [...all.nodes].reverse(), length: all.length,
        edges: [...all.edges].reverse().map((a, i) => ({ ...a, to: all.nodes[all.nodes.length - 2 - i] }))
      };
      const legs = suppliedTurn ? [...outward, back] : [all, back];
      if (all.length >= 20) out.push(legs.map((p) => ({ paths: [p], len: p.length, query: plan.query, score: 0 })));
    }
  }
  return out;
}

type Scored = { candidate: Candidate; score: number; error: number; edges: Map<number, number>; corridor?: Corridor };

function addCoverage(ranges: Map<number, [number, number][]>, edge: number, lo: number, hi: number) {
  const present = ranges.get(edge) ?? [];
  let overlap = 0, left = lo, right = hi;
  const next: [number, number][] = [];
  for (const [a, b] of present) {
    overlap += Math.max(0, Math.min(hi, b) - Math.max(lo, a));
    if (b < left || a > right) next.push([a, b]);
    else { left = Math.min(left, a); right = Math.max(right, b); }
  }
  next.push([left, right]);
  ranges.set(edge, next);
  return overlap;
}

function positionAlong(a: Coord, b: Coord, p: Coord) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  return Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy)));
}

function consistentSnaps(graph: Graph, req: Request) {
  const terrain = capped(req);
  const nearby = req.points.map((p, i) => {
    const options = graph.snapOptions(p, 160, terrain, undefined, req.mode === 'outback');
    if (!options.size && !graph.snap(p))
      throw new Error(`Point ${i + 1} is more than 160 m from a mapped legal running edge.`);
    return options;
  });
  let best: Snap[] | undefined, cost = Infinity;
  for (const component of nearby[0].keys()) {
    const choices = nearby.map((part) => part.get(component));
    if (choices.some((snap) => !snap)) continue;
    const snaps = choices as Snap[];
    const extent = graph.extent(component, terrain);
    const score = sum(snaps.map((s) => s.distance)) + (req.target !== null && extent < Math.min(1200, req.target / 3) ? 250 : 0);
    if (score < cost) { cost = score; best = snaps; }
  }
  return best;
}

export function generate(graph: Graph, req: Request, { round = 0, previous = [], limit = 3 }: Explore = {}): Candidate[] {
  const target = req.target;
  if (target === null ? req.mode !== 'point' : !Number.isFinite(target) || target < 300 || target > 70_000)
    throw new Error('Choose a target between 300 m and 70 km.');
  if (!req.points.length || req.points.length > 8 || (req.mode === 'point' && req.points.length < 2))
    throw new Error('Add the required start, finish, and up to six waypoints.');
  if ([req.grade, req.climb, ...req.legs].some((v) => v !== null && v !== undefined && (!Number.isFinite(v) || v < 0))
      || req.legs.some((v) => v !== null && v !== undefined && v < 20))
    throw new Error('Enter non-negative hill caps and leg targets of at least 20 m.');
  const snaps = consistentSnaps(graph, req);
  if (!snaps) return [];
  if (req.mode === 'loop') snaps.push(snaps[0]);
  const chordLengths = snaps.slice(1).map((s, i) => meters(s.point, snaps[i].point));
  const known = sum(req.legs.slice(0, snaps.length - 1).map((m) => m ?? 0));
  const unknown = chordLengths.map((d, i) => req.legs[i] == null ? Math.max(75, d) : 0);
  const chordTotal = sum(chordLengths), unknownTotal = Math.max(1, sum(unknown));
  const aims = chordLengths.map((d, i) => req.legs[i] ??
    (target === null ? null : Math.max(d, Math.max(target - known, 0) * (unknown[i] / unknownTotal))));
  let groups: Option[][];
  if (req.mode === 'outback') {
    groups = outBackOptions(graph, snaps, req, round);
  } else {
    groups = [[]];
    for (const [i, aim] of aims.entries()) {
      const choices = waypointOptions(graph, snaps, i, i + 1, aim, req, round);
      if (!choices.length) return [];
      groups = groups.flatMap((g) => choices.map((c) => [...g, c])).sort((a, b) => {
        const score = (opts: Option[]) => sum(opts.map((p) => p.score)) * .45
          + (target === null ? 0 : Math.abs(sum(opts.map((p) => p.len)) - sum(aims.slice(0, i + 1).map((m) => m ?? 0))));
        return score(a) - score(b);
      }).slice(0, 38);
    }
  }
  const scored: Scored[] = [], unique = new Set<string>();
  for (const group of groups) {
    if (!group.length) continue;
    const raw: Sample[] = [], used = new Map<number, number>(), ranges = new Map<number, [number, number][]>();
    const surfaces: Candidate['surfaces'] = [0, 0, 0];
    let m = 0, overlapM = 0, trailM = 0, arterialM = 0, greenwayM = 0;
    const signature: string[] = [];
    for (const g of group) for (const p of g.paths) {
      const extra = g.query.extra;
      if (!raw.length) raw.push({ m, coord: graph.coord(p.nodes[0], extra), z: graph.height(p.nodes[0], extra) });
      for (const [i, a] of p.edges.entries()) {
        const flags = graph.flags(a.edge), kind = flags & 7, surface = (flags >> 3) & 3;
        const d = graph.lengths[a.edge] * a.fraction;
        let lo = 0, hi = 1;
        const to = graph.coord(a.to, extra);
        if (a.fraction < 1 - 1e-8) {
          const ea = graph.coord(graph.a(a.edge)), eb = graph.coord(graph.b(a.edge));
          const from = graph.coord(p.nodes[i], extra);
          const f = positionAlong(ea, eb, from), t = positionAlong(ea, eb, to);
          lo = Math.min(f, t); hi = Math.max(f, t);
        }
        const previous = used.get(a.edge) ?? 0;
        const repeat = a.fraction >= 1 - 1e-8 ? previous
          : previous >= 1 - 1e-8 ? hi - lo : addCoverage(ranges, a.edge, lo, hi);
        overlapM += graph.lengths[a.edge] * repeat;
        used.set(a.edge, previous + hi - lo - repeat);
        if (kind < 2) trailM += d;
        if (kind === 4) arterialM += d;
        if (graph.isGreenway(a.edge)) greenwayM += d;
        surfaces[surface] += d;
        signature.push(a.fraction >= 1 - 1e-8 ? String(a.edge) : `${a.edge}:${lo.toFixed(5)}:${hi.toFixed(5)}`);
        if (flags & 32) raw[raw.length - 1].z = null;
        m += d;
        raw.push({ m, coord: to, z: flags & 32 ? null : graph.height(a.to, extra) });
      }
    }
    const id = signature.join(',');
    if (unique.has(id) || m < (target === null ? .5 : 20)) continue;
    unique.add(id);
    const profile = elevationProfile(raw);
    if (!meetsCaps(profile, req.grade, req.climb)) continue;
    const legs = group.map((g) => g.len);
    const legTargets = legs.map((_, i) => req.legs[i] ?? null);
    const overlap = overlapM / m, arterial = arterialM / m, trail = trailM / m;
    const legError = sum(legs.map((d, i) => legTargets[i] === null ? 0 : Math.abs(d - legTargets[i])));
    const legsFit = legs.every((l, i) => legTargets[i] === null || Math.abs(l - legTargets[i]) <= .05 * legTargets[i]);
    const fit = target === null
      ? { target, delta: null, within: legTargets.some((t) => t !== null) ? legsFit : null }
      : { target, delta: m - target, within: Math.abs(m - target) <= .05 * target && legsFit };
    const error = (Math.abs(fit.delta ?? 0) + legError * 1.7) / (target ?? Math.max(300, chordTotal));
    const greenway = greenwayM / m;
    const style = (req.mode !== 'outback' ? overlap * .34 : 0) + arterial * .48 - trail * .1 - greenway * .09
      + (req.flat ? profile.gain / m * 7 : 0);
    const score = error + style + (target === null
      ? m / Math.max(300, chordTotal) * .45 - trail * .14 + arterial * .23
        + (req.surface === 'paved' ? surfaces[2] / m * .25 : req.surface === 'unpaved' ? surfaces[1] / m * .2 : 0)
      : 0);
    scored.push({ score, error, edges: used, candidate: { ...profile, id: '', label: '', length: m,
      ...fit, legs, legTargets, overlap, arterial, trail, greenway, surfaces, snaps } });
  }
  const best = scored.sort((a, b) => Number(b.candidate.within) - Number(a.candidate.within)
    || (!a.candidate.within && !b.candidate.within ? a.error - b.error : 0) || a.score - b.score);
  const selected: Scored[] = [];
  const prior = previous.map(corridor);
  for (const item of best) {
    if (selected.length >= limit) break;
    const distinct = selected.every((other) => {
      let shared = 0;
      for (const [e, fraction] of item.edges) shared += Math.min(fraction, other.edges.get(e) ?? 0) * graph.lengths[e];
      return shared / Math.max(item.candidate.length, other.candidate.length) < .86;
    });
    if (!distinct) continue;
    const shape = item.corridor = corridor(item.candidate);
    if (prior.some((earlier) => sameCorridor(earlier, shape)) || selected.some((earlier) => sameCorridor(earlier.corridor!, shape))) continue;
    selected.push(item);
  }
  return selected.map(({ candidate: c }, i) => {
    const position = previous.length + i + 1;
    const first = previous[0] ?? selected[0].candidate;
    return { ...c, id: `route-${position}`,
      label: position === 1 ? (c.within === null ? 'Recommended route' : c.within ? 'Best match' : 'Closest match found')
        : target === null && c.length < first.length * .98 ? 'Shorter route'
          : c.trail > .60 ? 'Trail-heavy route' : req.flat && c.gain / c.length < .014 ? 'Gentler climb'
            : c.overlap < .06 && req.mode !== 'outback' ? 'Low repeat distance' : 'Different route' };
  });
}
