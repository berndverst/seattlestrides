import type { Feature, Geometry } from 'geojson';
import type { City, Context, Manifest } from './data.ts';
import { distanceMarks, MILE } from './distances.ts';
import { gradeColors, gradeSegments } from './grade-map.ts';
import { meters, type Candidate, type Coord, type Sample } from './graph.ts';
import type { MapPoint, MarkerUnit } from './map.ts';

const xScale = 75000, yScale = 111195;
type Projected = { x: number; y: number };

export class BasicMap {
  private readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private focusAt: Coord = [-122.3326, 47.6777];
  private radius = 1750;
  private points: MapPoint[] = [];
  private showing?: Candidate;
  private comparison?: Candidate;
  private cursor?: Sample;
  private layers: Feature[] = [];
  private amenities = true;
  private grade = false;
  private placing = false;
  private unit: MarkerUnit = 'off';

  constructor(onPlace: (p: Coord) => void, onInspect: (index: number) => void) {
    const container = document.getElementById('map')!;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'basic-map';
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', 'Basic Seattle route map. Arrow keys pan; + and − zoom. Use the planner to edit pins.');
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas rendering is disabled.');
    this.context = ctx;
    container.replaceChildren(this.canvas);
    new ResizeObserver(() => this.resize()).observe(container);
    const currentPoint = (x: number, y: number): Coord => {
      const { width, height, left, top } = this.canvas.getBoundingClientRect();
      const scale = this.scale(width, height);
      return [this.focusAt[0] + (x - left - width / 2) / scale / xScale,
        this.focusAt[1] - (y - top - height / 2) / scale / yScale];
    };
    this.canvas.addEventListener('click', (e) => {
      const p = currentPoint(e.clientX, e.clientY);
      if (this.placing) { onPlace(p); return; }
      let near = 55, item = -1;
      for (const [i, sample] of (this.showing?.samples ?? []).entries()) {
        const distance = meters(p, sample.coord);
        if (distance < near) { near = distance; item = i; }
      }
      if (item >= 0) onInspect(item);
    });
    this.canvas.addEventListener('keydown', (event) => {
      const direction: Record<string, Coord> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
      const move = direction[event.key];
      if (move) this.focusAt = [this.focusAt[0] + .28 * this.radius * move[0] / xScale,
        this.focusAt[1] + .28 * this.radius * move[1] / yScale];
      else if (['+', '='].includes(event.key)) this.radius = Math.max(130, this.radius * .73);
      else if (event.key === '-') this.radius = Math.min(20_000, this.radius * 1.36);
      else return;
      event.preventDefault();
      this.render();
    });
    this.resize();
  }

  async install(_manifest: Manifest, context: Context, _base: string, city?: City) {
    this.layers = [...(context.map?.features.filter((f) => ['water', 'park'].includes(f.properties?.kind)) ?? []),
      ...Object.entries(city?.layers ?? {}).filter(([kind]) => ['water', 'parks', 'parkTrails', 'multiUseTrails', 'restrooms', 'fountains'].includes(kind))
        .flatMap(([, layer]) => layer.features), ...context.amenities.features];
    this.render();
  }
  showPoints(points: MapPoint[]) { this.points = points; this.render(); }
  async showRoute(route?: Candidate, fit = true) { this.showing = route; if (route && fit) this.fit(); else this.render(); }
  async compare(alt?: Candidate) { this.comparison = alt; this.render(); }
  async focus(sample?: Sample) { this.cursor = sample; this.render(); }
  async showAmenities(visible: boolean) { this.amenities = visible; this.render(); }
  async grades(visible: boolean) { this.grade = visible; this.render(); }
  distanceMode(unit: MarkerUnit) { this.unit = unit; this.render(); }
  placement(on: boolean) { this.placing = on; this.canvas.classList.toggle('placing', on); }
  center() { return this.focusAt; }
  pan(p: Coord) { this.focusAt = p; this.render(); }

  fit() {
    const route = this.showing;
    if (!route?.samples.length) return;
    const points = [...route.samples.map((p) => p.coord), ...route.snaps.map((p) => p.original),
      ...(route.transit?.walkPaths ?? []).flat(), ...(route.transit?.ridePaths ?? []).flat()];
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const [x, y] of points) { w = Math.min(w, x); s = Math.min(s, y); e = Math.max(e, x); n = Math.max(n, y); }
    this.focusAt = [(w + e) / 2, (s + n) / 2];
    const box = this.canvas.getBoundingClientRect();
    this.radius = Math.max(220, (e - w) * xScale * .65 * Math.min(1, box.height / Math.max(1, box.width)),
      (n - s) * yScale * .65 * Math.min(1, box.width / Math.max(1, box.height)));
    this.render();
  }

  resize() {
    const { width, height } = this.canvas.getBoundingClientRect(), ratio = Math.min(2, devicePixelRatio);
    this.canvas.width = Math.max(1, Math.round(width * ratio)); this.canvas.height = Math.max(1, Math.round(height * ratio));
    this.render();
  }

  private scale(width: number, height: number) { return Math.min(width, height) / (this.radius * 2); }

  private render() {
    const c = this.context;
    const { width, height } = this.canvas.getBoundingClientRect();
    if (!width || !height) return;
    const scale = this.scale(width, height);
    c.setTransform(this.canvas.width / width, 0, 0, this.canvas.height / height, 0, 0);
    c.fillStyle = '#edf0e3'; c.fillRect(0, 0, width, height);
    const project = ([lon, lat]: number[]): Projected => ({
      x: width / 2 + (lon - this.focusAt[0]) * xScale * scale, y: height / 2 - (lat - this.focusAt[1]) * yScale * scale
    });
    const trace = (points: number[][], close = false) => {
      for (const [i, at] of points.entries()) {
        const p = project(at);
        if (i) c.lineTo(p.x, p.y); else c.moveTo(p.x, p.y);
      }
      if (close) c.closePath();
    };
    const draw = (geom: Geometry, label: string) => {
      if (geom.type === 'Polygon' || geom.type === 'MultiPolygon') {
        c.fillStyle = label === 'water' ? '#b8d5d8' : '#d6e5ca'; c.beginPath();
        const polygons = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
        for (const p of polygons) for (const ring of p) trace(ring, true);
        c.fill('evenodd');
      } else if (geom.type === 'Point' && this.amenities) {
        const { x, y } = project(geom.coordinates);
        c.fillStyle = label === 'drinking_water' ? '#216b85' : '#67578e'; c.beginPath(); c.arc(x, y, 3, 0, Math.PI * 2); c.fill();
      } else if (geom.type === 'LineString' || geom.type === 'MultiLineString') {
        c.strokeStyle = '#98ae91'; c.lineWidth = 1.2; c.beginPath();
        for (const points of geom.type === 'LineString' ? [geom.coordinates] : geom.coordinates) trace(points);
        c.stroke();
      }
    };
    for (const f of this.layers) draw(f.geometry, String(f.properties?.kind ?? ''));
    const paint = (coords: Coord[], color: string, width: number, dash: number[] = []) => {
      if (coords.length < 2) return;
      c.strokeStyle = color; c.lineWidth = width; c.lineJoin = 'round'; c.lineCap = 'round'; c.setLineDash(dash);
      c.beginPath(); trace(coords); c.stroke(); c.setLineDash([]);
    };
    const note = (p: Coord, text: string, fill: string, small = false) => {
      const { x, y } = project(p);
      c.font = `${small ? 11 : 13}px system-ui`; c.textAlign = 'center'; c.textBaseline = 'middle';
      const labelW = Math.max(18, c.measureText(text).width + 8);
      c.fillStyle = fill; c.fillRect(x - labelW / 2, y - 9, labelW, 18); c.fillStyle = '#fffefa'; c.fillText(text, x, y);
    };
    if (this.comparison) paint(this.comparison.samples.map(({ coord }) => coord), '#4c5281', 4, [6, 5]);
    if (this.showing) {
      const run = this.showing.samples.map(({ coord }) => coord);
      for (const p of this.showing.transit?.ridePaths ?? []) paint(p, '#5160a1', 3.5);
      for (const p of this.showing.transit?.walkPaths ?? []) paint(p, '#5160a1', 3.5, [3, 4]);
      for (const p of this.showing.snaps) if (p.distance > 1) paint([p.original, p.point], '#28544a', 2, [3, 3]);
      paint(run, '#fffefa', 8);
      if (this.grade) for (const b of gradeSegments(this.showing.samples)) paint(b.coords, gradeColors[b.band], 5);
      else paint(run, '#c64b34', 5);
      if (this.unit !== 'off') for (const { sample, index } of distanceMarks(this.showing.samples, this.unit === 'mi' ? MILE : 1000))
        note(sample.coord, `${index} ${this.unit}`, '#923e2e', true);
    }
    for (const p of this.points) if (p.coord) note(p.coord, p.number, '#284f44');
    if (this.cursor) note(this.cursor.coord, '•', '#284f44');
  }
}
