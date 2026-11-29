import type { FeatureCollection } from 'geojson';
import type { Coord } from './graph.ts';

const width = 64;
const xScale = 75000, yScale = 111195;
type Edge = { x: number; y: number; dx: number; dy: number; sq: number };
const bins = (x: number, y: number) => [Math.floor(x / width), Math.floor(y / width)] as const;
const key = (x: number, y: number) => `${x},${y}`;

export function activeGreenwayLines(geo?: FeatureCollection): Coord[][] {
  const coordinates = (values: number[][]): Coord[] => values.map(([x, y]) => [x, y]);
  return geo?.features.flatMap(({ geometry, properties }) => {
    if (properties?.kind !== 'greenway' || properties.status !== 'INSVC') return [];
    if (geometry.type === 'LineString') return [coordinates(geometry.coordinates)];
    if (geometry.type === 'MultiLineString') return geometry.coordinates.map(coordinates);
    return [];
  }) ?? [];
}

export class Greenways {
  private readonly cells = new Map<string, Edge[]>();
  private readonly bounds: [number, number, number, number][] = [];

  constructor(lines: Coord[][]) {
    for (const line of lines) for (let i = 1; i < line.length; i++) {
      const [x0, y0] = line[i - 1], [x1, y1] = line[i];
      if (![x0, y0, x1, y1].every(Number.isFinite)) continue;
      const x = x0 * xScale, y = y0 * yScale, dx = x1 * xScale - x, dy = y1 * yScale - y, sq = dx * dx + dy * dy;
      if (sq < .01) continue;
      this.bounds.push([Math.min(x0, x1) - 13 / xScale, Math.min(y0, y1) - 13 / yScale,
        Math.max(x0, x1) + 13 / xScale, Math.max(y0, y1) + 13 / yScale]);
      const entry = { x, y, dx, dy, sq };
      const [a, b] = bins(x, y), [c, d] = bins(x + dx, y + dy);
      for (let j = Math.min(a, c); j <= Math.max(a, c); j++) for (let k = Math.min(b, d); k <= Math.max(b, d); k++) {
        const id = key(j, k);
        const group = this.cells.get(id);
        if (group) group.push(entry); else this.cells.set(id, [entry]);
      }
    }
  }

  graphCells(cell: number) {
    const cover = new Set<string>();
    for (const [w, s, e, n] of this.bounds) {
      for (let x = Math.floor(w / cell); x <= Math.floor(e / cell); x++)
        for (let y = Math.floor(s / cell); y <= Math.floor(n / cell); y++) cover.add(key(x, y));
    }
    return cover;
  }

  near(a: Coord, b: Coord) {
    const ax = a[0] * xScale, ay = a[1] * yScale, bx = b[0] * xScale, by = b[1] * yScale;
    const mx = (ax + bx) / 2, my = (ay + by) / 2, dx = bx - ax, dy = by - ay, sq = dx * dx + dy * dy;
    if (sq < .01) return false;
    const [x, y] = bins(mx, my);
    for (let i = x - 1; i <= x + 1; i++) for (let j = y - 1; j <= y + 1; j++) {
      for (const e of this.cells.get(key(i, j)) ?? []) {
        const dot = dx * e.dx + dy * e.dy;
        if (dot * dot < .64 * sq * e.sq) continue;
        const fraction = Math.max(0, Math.min(1, ((mx - e.x) * e.dx + (my - e.y) * e.dy) / e.sq));
        if (Math.hypot(mx - e.x - e.dx * fraction, my - e.y - e.dy * fraction) <= 12) return true;
      }
    }
    return false;
  }
}
