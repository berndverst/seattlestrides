import type { Greenways } from './greenways.ts';

export type Coord = [number, number];
export type Surface = 'any' | 'paved' | 'unpaved';
export type Mode = 'loop' | 'point' | 'outback' | 'transit';
export type Request = {
  points: Coord[]; legs: (number | null)[];
  flat: boolean; surface: Surface; grade?: number; climb?: number; departure?: string;
} & ({ mode: 'point'; target: number | null } | { mode: Exclude<Mode, 'point'>; target: number });
export type Snap = { original: Coord; point: Coord; distance: number; edge: number; fraction: number };
export type Sample = { coord: Coord; m: number; z: number | null };
export type Profile = {
  samples: Sample[]; gain: number; loss: number; maxGrade: number; maxClimb: number; complete: boolean;
};
export type Candidate = Profile & {
  id: string; label: string; length: number;
  legs: number[]; legTargets: (number | null)[]; overlap: number; trail: number; arterial: number;
  greenway?: number;
  surfaces: [number, number, number]; snaps: Snap[];
  transit?: { steps: TransitStep[]; coverage: string; walkPaths: Coord[][]; ridePaths?: Coord[][] };
} & ({ target: number; delta: number; within: boolean } | { target: null; delta: null; within: boolean | null });
export type TransitStep = { text: string; from?: Coord; to?: Coord };

export const meters = (a: Coord, b: Coord) => Math.hypot(
  (a[0] - b[0]) * 111195 * Math.cos((a[1] + b[1]) * Math.PI / 360),
  (a[1] - b[1]) * 111195
);
const cell = .002;
const key = (x: number, y: number) => `${x},${y}`;
const bucket = (p: Coord) => [Math.floor(p[0] / cell), Math.floor(p[1] / cell)] as const;
export const interpolate = (a: Coord, b: Coord, t: number): Coord => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
export type Arc = { to: number; edge: number; fraction: number };
type Extra = { points: Coord[]; heights: number[]; arcs: Map<number, Arc[]>; ignored: Set<number> };
export type Path = { nodes: number[]; edges: Arc[]; length: number };
type Policy = { variant: number; request: Request; avoid?: Set<number>; seed?: number; budget?: number; reversible?: boolean; heuristicWeight?: number };
type Components = { ids: Uint32Array; length: Map<number, number> };

export class Graph {
  readonly count: number;
  readonly edgeCount: number;
  readonly points: Int32Array;
  readonly edges: Uint32Array;
  readonly elevations: Int16Array;
  readonly lengths: Float32Array;
  readonly offsets: Uint32Array;
  private readonly codes: Uint32Array;
  private readonly spatial = new Map<string, number[]>();
  private readonly costs: Float64Array;
  private readonly parents: Int32Array;
  private readonly origins: Uint32Array;
  private readonly fractions: Float32Array;
  private readonly known: Uint32Array;
  private readonly frontier = new Heap();
  private readonly components: Components;
  private readonly knownComponents: Components;
  private greenway?: Uint8Array;
  private stamp = 0;

  constructor(network: ArrayBuffer, elevation: ArrayBuffer) {
    const header = new DataView(network);
    if (network.byteLength < 12) throw new Error('Truncated network snapshot.');
    const format = header.getUint32(0, false);
    if (format !== 0x53545231 && format !== 0x53545232) throw new Error('Unsupported network snapshot.');
    this.count = header.getUint32(4, true);
    this.edgeCount = header.getUint32(8, true);
    if (elevation.byteLength !== this.count * 2 || !this.count || !this.edgeCount
        || (format === 0x53545231 ? network.byteLength !== 12 + this.count * 8 + this.edgeCount * 12
          : network.byteLength < 12 + this.count * 2 + this.edgeCount * 3))
      throw new Error('Network and elevation assets are incomplete or mismatched.');
    if (format === 0x53545231) {
      this.points = new Int32Array(network, 12, this.count * 2);
      this.edges = new Uint32Array(network, 12 + this.count * 8);
    } else {
      const { points, edges } = Graph.unpack(new Uint8Array(network), this.count, this.edgeCount);
      this.points = points;
      this.edges = edges;
    }
    this.elevations = new Int16Array(elevation);
    this.lengths = new Float32Array(this.edgeCount);
    this.offsets = new Uint32Array(this.count + 1);
    this.costs = new Float64Array(this.count + 16);
    this.parents = new Int32Array(this.count + 16);
    this.origins = new Uint32Array(this.count + 16);
    this.fractions = new Float32Array(this.count + 16);
    this.known = new Uint32Array(this.count + 16);
    for (let e = 0; e < this.edgeCount; ++e) {
      const a = this.a(e), b = this.b(e), flags = this.flags(e);
      if (a >= this.count || b >= this.count || flags > 255 || !(flags >> 6) || (flags & 7) > 5 || ((flags >> 3) & 3) > 2)
        throw new Error('Invalid network edge.');
      if (flags & 64) this.offsets[a + 1]++;
      if (flags & 128) this.offsets[b + 1]++;
      const p = this.coord(a), q = this.coord(b);
      this.lengths[e] = meters(p, q);
      const [x, y] = bucket(p), [j, k] = bucket(q);
      for (let i = Math.min(x, j); i <= Math.max(x, j); i++) {
        for (let h = Math.min(y, k); h <= Math.max(y, k); h++) {
          const index = key(i, h);
          const group = this.spatial.get(index);
          if (group) group.push(e);
          else this.spatial.set(index, [e]);
        }
      }
    }
    for (let i = 1; i < this.offsets.length; i++) this.offsets[i] += this.offsets[i - 1];
    this.codes = new Uint32Array(this.offsets[this.count]);
    const cursor = this.offsets.slice();
    for (let e = 0; e < this.edgeCount; e++) {
      if (this.flags(e) & 64) this.codes[cursor[this.a(e)]++] = e * 2;
      if (this.flags(e) & 128) this.codes[cursor[this.b(e)]++] = e * 2 + 1;
    }
    this.components = this.makeComponents(false);
    this.knownComponents = this.makeComponents(true);
  }

    private static unpack(data: Uint8Array, count: number, edgeCount: number) {
      let at = 12;
      const read = () => {
        let value = 0;
        for (let shift = 0; shift <= 28; shift += 7) {
          if (at >= data.length) break;
          const b = data[at++];
          if (shift === 28 && (b & 0xf0)) break;
          value |= (b & 127) << shift;
          if (b < 128) return value >>> 0;
        }
        throw new Error('Invalid compressed graph integer.');
      };
      const signed = () => { const n = read(); return (n >>> 1) ^ -(n & 1); };
      const points = new Int32Array(count * 2);
      const edges = new Uint32Array(edgeCount * 3);
      let x = 0, y = 0, a = 0;
      for (let i = 0; i < points.length; i += 2) {
        x += signed(); y += signed();
        if (Math.abs(x) > 180_000_000 || Math.abs(y) > 90_000_000) throw new Error('Invalid graph position.');
        points[i] = x; points[i + 1] = y;
      }
      for (let i = 0; i < edges.length; i += 3) {
        a += read();
        const b = a + read();
        if (at >= data.length || a >= count || b >= count) throw new Error('Invalid compressed graph edge.');
        edges[i] = a; edges[i + 1] = b; edges[i + 2] = data[at++];
      }
      if (at !== data.length) throw new Error('Compressed graph has trailing bytes.');
      return { points, edges };
    }

  coord(n: number, extra?: Extra): Coord {
    return n >= this.count && extra ? extra.points[n - this.count] : [this.points[n * 2] / 1e6, this.points[n * 2 + 1] / 1e6];
  }
  height(n: number, extra?: Extra): number | null {
    const z = n >= this.count && extra ? extra.heights[n - this.count] : this.elevations[n] / 10;
    return !Number.isFinite(z) || z === -3276.8 ? null : z;
  }
  a(e: number) { return this.edges[e * 3]; }
  b(e: number) { return this.edges[e * 3 + 1]; }
  flags(e: number) { return this.edges[e * 3 + 2]; }
  isGreenway(e: number) { return !!this.greenway?.[e]; }

  private makeComponents(requireTerrain: boolean): Components {
    const ids = new Uint32Array(this.count), rank = new Uint8Array(this.count);
    for (let i = 0; i < this.count; i++) ids[i] = i;
    const root = (node: number): number => {
      while (node !== ids[node]) { ids[node] = ids[ids[node]]; node = ids[node]; }
      return node;
    };
    const good = (e: number) => !requireTerrain || (!(this.flags(e) & 32)
      && this.elevations[this.a(e)] !== -32768 && this.elevations[this.b(e)] !== -32768);
    for (let e = 0; e < this.edgeCount; e++) if (good(e)) {
      let a = root(this.a(e)), b = root(this.b(e));
      if (a === b) continue;
      if (rank[a] < rank[b]) [a, b] = [b, a];
      ids[b] = a;
      if (rank[a] === rank[b]) rank[a]++;
    }
    for (let n = 0; n < this.count; n++) ids[n] = root(n);
    const length = new Map<number, number>();
    for (let e = 0; e < this.edgeCount; e++) if (good(e)) {
      const id = ids[this.a(e)];
      length.set(id, (length.get(id) ?? 0) + this.lengths[e]);
    }
    return { ids, length };
  }

  component(e: number, elevationKnown: boolean) {
    return (elevationKnown ? this.knownComponents : this.components).ids[this.a(e)];
  }

  extent(component: number, elevationKnown: boolean) {
    return (elevationKnown ? this.knownComponents : this.components).length.get(component) ?? 0;
  }

  setGreenways(layer?: Greenways) {
    if (!layer) { this.greenway = undefined; return; }
    this.greenway = new Uint8Array(this.edgeCount);
    const tested = new Set<number>();
    for (const cellID of layer.graphCells(cell)) for (const e of this.spatial.get(cellID) ?? []) {
      const kind = this.flags(e) & 7;
      if (tested.has(e) || (kind !== 3 && kind !== 2)) continue;
      tested.add(e);
      if (layer.near(this.coord(this.a(e)), this.coord(this.b(e)))) this.greenway[e] = 1;
    }
  }

  snap(original: Coord, limit = 160, onlyComponent?: number, elevationKnown = false, reversible = false): Snap | undefined {
    return [...this.snapOptions(original, limit, elevationKnown, onlyComponent, reversible).values()].sort((a, b) => a.distance - b.distance)[0];
  }

  snapOptions(original: Coord, limit = 160, elevationKnown = false, onlyComponent?: number, reversible = false): Map<number, Snap> {
    const found = new Map<number, Snap>();
    if (!original.every(Number.isFinite) || !Number.isFinite(limit) || limit < 0 || limit > 3000) return found;
    const [x, y] = bucket(original);
    const range = Math.max(1, Math.ceil(limit / 145));
    const seen = new Set<number>();
    for (let i = x - range; i <= x + range; i++) for (let j = y - range; j <= y + range; j++) {
      for (const e of this.spatial.get(key(i, j)) ?? []) {
        if (seen.has(e)) continue;
        seen.add(e);
        const group = this.component(e, elevationKnown);
        if (onlyComponent !== undefined && group !== onlyComponent) continue;
        if (reversible && (this.flags(e) >> 6) !== 3) continue;
        if (elevationKnown && ((this.flags(e) & 32) || this.elevations[this.a(e)] === -32768 || this.elevations[this.b(e)] === -32768)) continue;
        const a = this.coord(this.a(e)), b = this.coord(this.b(e));
        const ratio = Math.cos(original[1] * Math.PI / 180) ** 2;
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const denominator = dx * dx * ratio + dy * dy;
        if (!denominator) continue;
        const fraction = Math.max(0, Math.min(1, ((original[0] - a[0]) * dx * ratio + (original[1] - a[1]) * dy) / denominator));
        const point = interpolate(a, b, fraction), distance = meters(point, original);
        const best = found.get(group);
        if (distance <= limit && (!best || distance < best.distance)) found.set(group, { original, point, distance, edge: e, fraction });
      }
    }
    return found;
  }

  attach(snaps: Snap[]): { nodes: number[]; extra: Extra } {
    const extra: Extra = { points: [], heights: [], arcs: new Map(), ignored: new Set() };
    const byEdge = new Map<number, { t: number; i: number }[]>();
    const nodes = snaps.map((s, i) => {
      if (s.fraction < 1e-8) return this.a(s.edge);
      if (s.fraction > 1 - 1e-8) return this.b(s.edge);
      const hits = byEdge.get(s.edge) ?? [];
      hits.push({ t: s.fraction, i });
      byEdge.set(s.edge, hits);
      return -1;
    });
    const add = (from: number, to: number, edge: number, fraction: number) => {
      const arcs = extra.arcs.get(from) ?? [];
      arcs.push({ to, edge, fraction });
      extra.arcs.set(from, arcs);
    };
    for (const [e, hits] of byEdge) {
      extra.ignored.add(e);
      const a = this.a(e), b = this.b(e), za = this.height(a), zb = this.height(b);
      const flags = this.flags(e);
      let n = a, last = 0;
      for (const { t, i } of hits.sort((p, q) => p.t - q.t)) {
        if (Math.abs(t - last) < 1e-8) {
          nodes[i] = n;
          continue;
        }
        const next = this.count + extra.points.length;
        extra.points.push(snaps[i].point);
        extra.heights.push(za === null || zb === null || flags & 32 ? NaN : za + (zb - za) * t);
        nodes[i] = next;
        if (flags & 64) add(n, next, e, t - last);
        if (flags & 128) add(next, n, e, t - last);
        n = next;
        last = t;
      }
      if (flags & 64) add(n, b, e, 1 - last);
      if (flags & 128) add(b, n, e, 1 - last);
    }
    return { nodes, extra };
  }

  search(start: number, finish: number, extra: Extra, policy: Policy, limit: number): Path | undefined {
    if (start === finish) return { nodes: [start], edges: [], length: 0 };
    if (extra.points.length > 16) throw new Error('Too many points snapped into the network.');
    const cost = this.costs, parent = this.parents, origin = this.origins, fraction = this.fractions, known = this.known;
    if (this.stamp === 0xffffffff) { known.fill(0); this.stamp = 0; }
    const stamp = ++this.stamp;
    const heap = this.frontier, target = this.coord(finish, extra);
    heap.clear();
    const heuristic = (n: number) => {
      const virtual = n >= this.count ? extra.points[n - this.count] : undefined;
      const x = virtual ? virtual[0] : this.points[n * 2] / 1e6;
      const y = virtual ? virtual[1] : this.points[n * 2 + 1] / 1e6;
      return Math.hypot((x - target[0]) * 74_500, (y - target[1]) * 111_000) * (policy.heuristicWeight ?? .74);
    };
    let budget = policy.budget ?? 110_000;
    cost[start] = 0; known[start] = stamp;
    heap.push(start, 0);
    const { request, variant, avoid, seed } = policy;
    const cap = request.grade !== undefined || request.climb !== undefined;
    const factors = weights[variant % weights.length];
    const surfaceCosts = surfaceWeights[request.surface];
    const climbWeight = request.flat || cap ? 12 + 5 * variant : 1.4;
    while (heap.size && --budget) {
      const rank = heap.priority, u = heap.pop();
      if (rank > cost[u] + heuristic(u) + 1e-6) continue;
      if (u === finish) {
        const nodes = [u], edges: Arc[] = [];
        let length = 0;
        for (let n = u; n !== start; n = parent[n]) {
          edges.push({ to: n, edge: origin[n], fraction: fraction[n] });
          nodes.push(parent[n]);
          length += this.lengths[origin[n]] * fraction[n];
        }
        return { nodes: nodes.reverse(), edges: edges.reverse(), length };
      }
      let ripple = 0;
      if (seed) {
        const [x, y] = this.coord(u, extra);
        const region = Math.imul(Math.floor(x * 670), 73856093) ^ Math.imul(Math.floor(y * 900), 19349663);
        ripple = (Math.imul(region ^ Math.imul(seed, 83492791), 2246822519) >>> 24) / 255 * .48;
      }
      const za = this.height(u, extra);
      const relax = (v: number, e: number, f: number) => {
        const flags = this.flags(e), kind = flags & 7, surface = (flags >> 3) & 3;
        if (policy.reversible && (flags >> 6) !== 3) return;
        const d = this.lengths[e] * f;
        const zb = this.height(v, extra);
        const uncertain = !!(flags & 32) || za === null || zb === null;
        if (cap && uncertain) return;
        const up = za === null || zb === null || uncertain ? 0
          : Math.max(0, (policy.reversible && (request.flat || cap) ? Math.abs(zb - za) : zb - za) - .12);
        const surfaceCost = surfaceCosts[surface];
        const greenwayBenefit = this.isGreenway(e) ? .19 : 0;
        const value = cost[u] + d * Math.max(.74, factors[kind] + surfaceCost + ripple + (avoid?.has(e) ? 2 : 0) - greenwayBenefit)
          + up * climbWeight + (uncertain && request.flat ? d * .12 : 0);
        if ((known[v] === stamp && value >= cost[v]) || value > limit) return;
        known[v] = stamp;
        cost[v] = value;
        parent[v] = u; origin[v] = e; fraction[v] = f;
        heap.push(v, value + heuristic(v));
      };
      if (u < this.count) for (let i = this.offsets[u]; i < this.offsets[u + 1]; i++) {
        const code = this.codes[i], e = code >>> 1;
        if (!extra.ignored.has(e)) relax((code & 1) ? this.a(e) : this.b(e), e, 1);
      }
      for (const a of extra.arcs.get(u) ?? []) relax(a.to, a.edge, a.fraction);
    }
    return undefined;
  }
}

const weights = [
  [.92, .90, 1.12, 1.25, 2.4, 1.7],
  [.78, .76, 1.35, 1.7, 3.6, 2.0],
  [1, 1, 1.02, 1.04, 1.42, 1.22],
  [.88, .80, 1.22, 1.45, 3.0, 3.5]
];
const surfaceWeights = { any: [0, 0, 0], paved: [.12, 0, .55], unpaved: [.15, .35, 0] };

class Heap {
  private nodes = new Uint32Array(4096);
  private priorities = new Float64Array(4096);
  size = 0;
  get priority() { return this.priorities[0]; }
  clear() { this.size = 0; }
  push(node: number, priority: number) {
    let i = this.size++;
    if (i === this.nodes.length) {
      const nodes = new Uint32Array(i * 2), priorities = new Float64Array(i * 2);
      nodes.set(this.nodes); priorities.set(this.priorities);
      this.nodes = nodes; this.priorities = priorities;
    }
    while (i > 0) {
      const p = (i - 1) >>> 1;
      if (this.priorities[p] <= priority) break;
      this.nodes[i] = this.nodes[p]; this.priorities[i] = this.priorities[p]; i = p;
    }
    this.nodes[i] = node; this.priorities[i] = priority;
  }
  pop(): number {
    const result = this.nodes[0], last = --this.size, node = this.nodes[last], priority = this.priorities[last];
    let i = 0;
    while (2 * i + 1 < this.size) {
      let j = 2 * i + 1;
      if (j + 1 < this.size && this.priorities[j + 1] < this.priorities[j]) j++;
      if (this.priorities[j] >= priority) break;
      this.nodes[i] = this.nodes[j]; this.priorities[i] = this.priorities[j]; i = j;
    }
    if (this.size) { this.nodes[i] = node; this.priorities[i] = priority; }
    return result;
  }
}

