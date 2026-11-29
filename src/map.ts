import maplibre, { type GeoJSONSource, type Map as MapLibre, type MapGeoJSONFeature } from 'maplibre-gl';
import type { Feature, FeatureCollection, Geometry, Position } from 'geojson';
import type { Candidate, Coord, Sample } from './graph.ts';
import type { City, Context, Manifest } from './data.ts';
import { distanceMarks, MILE } from './distances.ts';
import { meters } from './graph.ts';
import { gradeColors, gradeSegments } from './grade-map.ts';
import { placeDistanceLabel, type ScreenBox } from './marker-layout.ts';
import 'maplibre-gl/dist/maplibre-gl.css';

const empty: FeatureCollection = { type: 'FeatureCollection', features: [] };
const collection = (features: Feature[]): FeatureCollection => ({ type: 'FeatureCollection', features });
const line = (coordinates: Position[], kind: string): Feature => ({
  type: 'Feature', properties: { kind }, geometry: { type: 'LineString', coordinates }
});
const point = (coordinates: Position, properties: Feature['properties'] = {}): Feature => ({
  type: 'Feature', properties, geometry: { type: 'Point', coordinates }
});
const tint = {
  land: '#eff0e5', park: '#d9e7cc', water: '#b8d5d8', street: '#fffefa',
  trail: '#94ad8c', arterial: '#d5c8ae', run: '#cc4e35', origin: '#235449'
};
export type MapPoint = { id: string; coord?: Coord; label: string; number: string; editable: boolean };
export type MarkerUnit = 'off' | 'mi' | 'km';

const neighborhoods: [string, Coord, number][] = [
  ['GREEN LAKE', [-122.3404, 47.6788], 12],
  ['WALLINGFORD', [-122.3361, 47.6626], 12],
  ['UNIVERSITY DISTRICT', [-122.3110, 47.6712], 12],
  ['LAKE UNION', [-122.3371, 47.6384], 11],
  ['FREMONT', [-122.3581, 47.6545], 12],
  ['BALLARD', [-122.3824, 47.6677], 11],
  ['QUEEN ANNE', [-122.3601, 47.6369], 12],
  ['CAPITOL HILL', [-122.3196, 47.6274], 11],
  ['DOWNTOWN', [-122.3311, 47.6091], 11],
  ['WEST SEATTLE', [-122.3876, 47.5671], 11],
  ['ELLIOTT BAY', [-122.3700, 47.6049], 10],
  ['MAGNOLIA', [-122.3974, 47.6471], 11],
  ['LAKE WASHINGTON', [-122.2632, 47.6209], 10],
  ['RAINIER VALLEY', [-122.2924, 47.5490], 11]
];

export class RouteMap {
  private readonly map: MapLibre;
  private readonly ready: Promise<void>;
  private readonly markers = new Map<string, { marker: maplibre.Marker; point: MapPoint }>();
  private distanceMarkers: maplibre.Marker[] = [];
  private distanceUnit: MarkerUnit = 'off';
  private placing = false;
  private tooltip?: maplibre.Popup;
  private readonly labels: { marker: maplibre.Marker; min: number }[] = [];
  private route?: Candidate;
  private withGrade = false;

  constructor(onClick: (point: Coord) => void, private readonly onPoint: (id: string, dest?: Coord) => void,
              onInspect: (index: number) => void,
              onError: (message: string) => void) {
    this.map = new maplibre.Map({
      container: 'map', center: [-122.3326, 47.6777], zoom: 13.2, minZoom: 9, maxZoom: 19,
      attributionControl: false, canvasContextAttributes: { antialias: true },
      dragRotate: false,
      maxBounds: [[-122.74, 47.29], [-121.97, 47.96]],
      style: { version: 8, sources: {
        context: { type: 'geojson', data: empty, tolerance: .55 },
        city: { type: 'geojson', data: empty }, stops: { type: 'geojson', data: empty },
        course: { type: 'geojson', data: empty }, cursor: { type: 'geojson', data: empty },
        compare: { type: 'geojson', data: empty }, 'distance-dots': { type: 'geojson', data: empty }
      }, layers: [
        { id: 'land', type: 'background', paint: { 'background-color': tint.land } },
        { id: 'city-water', type: 'fill', source: 'city', filter: ['==', ['get', 'kind'], 'water'], paint: { 'fill-color': tint.water } },
        { id: 'natural-water', type: 'fill', source: 'context', filter: ['==', ['get', 'kind'], 'water'], paint: { 'fill-color': tint.water } },
        { id: 'park', type: 'fill', source: 'context', filter: ['==', ['get', 'kind'], 'park'], paint: { 'fill-color': tint.park } },
        { id: 'city-parks', type: 'fill', source: 'city', filter: ['==', ['get', 'kind'], 'parks'], paint: { 'fill-color': tint.park, 'fill-opacity': .72 } },
        { id: 'streets', type: 'line', source: 'context', minzoom: 11,
          filter: ['match', ['get', 'kind'], ['local street', 'arterial', 'sidewalk'], true, false],
          layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: {
            'line-color': ['case', ['==', ['get', 'kind'], 'arterial'], tint.arterial, tint.street],
            'line-width': ['interpolate', ['linear'], ['zoom'], 11, .7, 13, 1.6, 16, 5]
          } },
        { id: 'city-paths', type: 'line', source: 'city', minzoom: 13, filter: ['match', ['get', 'kind'], ['parkTrails', 'multiUseTrails', 'greenway'], true, false],
          paint: { 'line-color': '#87a488', 'line-width': 1.4, 'line-opacity': .63, 'line-dasharray': [2, 2] } },
        { id: 'trail', type: 'line', source: 'context', minzoom: 11,
          filter: ['match', ['get', 'kind'], ['trail', 'shared path', 'stairs'], true, false],
          layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: {
            'line-color': tint.trail, 'line-opacity': .72,
            'line-width': ['interpolate', ['linear'], ['zoom'], 11, .65, 13, 1.35, 16, 3.2]
          } },
        { id: 'amenities', type: 'circle', source: 'stops', minzoom: 12, paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 3, 15, 5.5],
          'circle-color': ['case', ['==', ['get', 'kind'], 'drinking_water'], '#1c6f8a', '#5a5088'],
          'circle-stroke-width': 1.5, 'circle-stroke-color': '#ffffff'
        } },
        { id: 'walk', type: 'line', source: 'course', filter: ['==', ['get', 'kind'], 'walk'],
          paint: { 'line-color': '#45549a', 'line-width': 3, 'line-dasharray': [1.5, 1.5] } },
        { id: 'transit', type: 'line', source: 'course', filter: ['==', ['get', 'kind'], 'ride'],
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#5160a1', 'line-width': 4.1, 'line-opacity': .78 } },
        { id: 'snap', type: 'line', source: 'course', filter: ['==', ['get', 'kind'], 'snap'],
          paint: { 'line-color': tint.origin, 'line-width': 2.5, 'line-dasharray': [1, 1.5] } },
        { id: 'compare', type: 'line', source: 'compare', paint: {
          'line-color': '#4c5281', 'line-opacity': .85, 'line-width': 4, 'line-dasharray': [2, 1.7] } },
        { id: 'track-halo', type: 'line', source: 'course', filter: ['==', ['get', 'kind'], 'run'],
          layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 8.5 } },
        { id: 'track', type: 'line', source: 'course', filter: ['==', ['get', 'kind'], 'run'],
          layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': tint.run, 'line-width': 5.1 } },
        { id: 'track-grade', type: 'line', source: 'course', filter: ['==', ['get', 'kind'], 'grade'],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': ['get', 'color'], 'line-width': 5.1 } },
        { id: 'snap-points', type: 'circle', source: 'course', filter: ['==', ['get', 'kind'], 'snap-point'],
          paint: { 'circle-color': '#ffffff', 'circle-radius': 3.2, 'circle-stroke-color': tint.origin, 'circle-stroke-width': 1.6 } },
        { id: 'distance-dots', type: 'circle', source: 'distance-dots',
          paint: { 'circle-color': '#fffdf6', 'circle-radius': 3.7, 'circle-stroke-color': '#934432', 'circle-stroke-width': 1.7 } },
        { id: 'profile-cursor', type: 'circle', source: 'cursor', paint: {
          'circle-color': tint.origin, 'circle-radius': 6, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 }
        }
      ] }
    });
    this.map.addControl(new maplibre.NavigationControl({ showCompass: false }), 'bottom-right');
    this.map.scrollZoom.disable();
    this.map.touchZoomRotate.disableRotation();
    this.map.addControl(new maplibre.ScaleControl({ maxWidth: 90, unit: 'metric' }), 'bottom-left');
    this.ready = new Promise((resolve) => this.map.once('load', () => resolve()));
    this.map.on('error', (event) => onError(event.error.message));
    this.map.on('click', (e) => {
      onClick([e.lngLat.lng, e.lngLat.lat]);
    });
    this.map.on('click', 'amenities', (e) => { if (!this.placing) this.amenity(e.features?.[0]); });
    const inspect = (coord: Coord) => {
      if (this.placing || !this.route) return;
      let closest = Infinity, at = 0;
      for (const [i, sample] of this.route.samples.entries()) {
        const distance = meters(coord, sample.coord);
        if (distance < closest) { closest = distance; at = i; }
      }
      onInspect(at);
    };
    for (const id of ['track', 'track-grade']) this.map.on('click', id, (event) => {
      inspect([event.lngLat.lng, event.lngLat.lat]);
    });
    this.map.on('mouseenter', 'amenities', () => { this.map.getCanvas().style.cursor = 'pointer'; });
    this.map.on('mouseleave', 'amenities', () => { this.map.getCanvas().style.cursor = ''; });
    this.map.on('zoomend', () => this.updateLabels());
    this.map.on('moveend', () => this.drawDistances());
    this.map.getCanvas().setAttribute('aria-label', 'Seattle map. To choose a point without the map, use the location search.');
  }

  private updateLabels() {
    for (const { marker, min } of this.labels) marker.getElement().hidden = this.map.getZoom() < min;
  }

  async install(manifest: Manifest, context: Context, base: string, city?: City) {
    await this.ready;
    if (manifest.tiles) {
      this.map.addSource('stride-tiles', {
        type: 'vector', tiles: [`${base}tiles/{z}/{x}/{y}.pbf?v=${manifest.assets['tiles-index.json'].sha256.slice(0, 20)}`], bounds: manifest.bounds,
        minzoom: manifest.tiles.minzoom, maxzoom: manifest.tiles.maxzoom
      });
      for (const id of ['natural-water', 'park', 'streets', 'trail']) {
        const layers = this.map.getStyle().layers;
        const i = layers.findIndex((layer) => layer.id === id);
        const layer = layers[i];
        if (layer?.type !== 'line' && layer?.type !== 'fill') throw new Error(`Missing offline map layer: ${id}`);
        this.map.removeLayer(id);
        this.map.addLayer({ ...layer, source: 'stride-tiles', 'source-layer': 'osm' }, layers[i + 1]?.id);
      }
    } else if (context.map) this.source('context').setData(context.map);
    else throw new Error('No basemap layers are available in this snapshot.');
    this.source('city').setData(collection(Object.values(city?.layers ?? {}).flatMap((layer) =>
      layer.features.filter((f) => f.geometry.type !== 'Point'))));
    this.source('stops').setData(collection([...context.amenities.features,
      ...(city?.layers.fountains?.features ?? []), ...(city?.layers.restrooms?.features ?? [])]));
    const [w, s, e, n] = manifest.bounds;
    for (const [name, p, min] of neighborhoods) if (p[0] >= w && p[0] <= e && p[1] >= s && p[1] <= n) {
      const el = document.createElement('span');
      el.className = 'neighborhood'; el.setAttribute('aria-hidden', 'true'); el.textContent = name;
      const marker = new maplibre.Marker({ element: el }).setLngLat(p).addTo(this.map);
      el.removeAttribute('role');
      this.labels.push({ marker, min });
    }
    this.updateLabels();
  }

  private source(id: string) { return this.map.getSource<GeoJSONSource>(id)!; }

  showPoints(points: MapPoint[]) {
    const ids = new Set(points.filter((p) => p.coord).map((p) => p.id));
    for (const [id, old] of this.markers) if (!ids.has(id)) { old.marker.remove(); this.markers.delete(id); }
    for (const p of points) {
      if (!p.coord) continue;
      const old = this.markers.get(p.id);
      if (old) {
        old.marker.setLngLat(p.coord);
        this.describePin(old.marker.getElement(), p);
        old.point = p;
        continue;
      }
      const el = document.createElement(p.editable ? 'button' : 'span');
      if (el instanceof HTMLButtonElement) el.type = 'button';
      this.describePin(el, p);
      const marker = new maplibre.Marker({ element: el, draggable: p.editable, clickTolerance: 6 }).setLngLat(p.coord).addTo(this.map);
      if (p.editable) {
        el.addEventListener('click', (event) => {
          event.stopPropagation();
          this.onPoint(p.id);
        });
        marker.on('dragend', () => {
          const end = marker.getLngLat();
          this.onPoint(p.id, [end.lng, end.lat]);
        });
      } else {
        el.setAttribute('role', 'img');
      }
      this.markers.set(p.id, { marker, point: p });
    }
  }

  private describePin(el: HTMLElement, p: MapPoint) {
    const style = p.id === 'run-start' ? 'run-start' : p.number === '1' ? 'start' : p.editable ? 'next' : 'run-start';
    const description = p.editable ? `Move ${p.label.toLowerCase()} pin` : p.label;
    el.classList.remove('pin-start', 'pin-next', 'pin-run-start');
    el.classList.add('pin', `pin-${style}`);
    el.textContent = p.number;
    el.title = description; el.setAttribute('aria-label', description);
  }

  async showRoute(route?: Candidate, fit = true) {
    this.route = route;
    await this.ready;
    this.drawDistances();
    if (!route) { this.source('course').setData(empty); return; }
    const features: Feature[] = [line(route.samples.map((p) => p.coord), 'run')];
    if (this.withGrade) for (const item of gradeSegments(route.samples)) {
      const segment = line(item.coords, 'grade');
      segment.properties = { kind: 'grade', color: gradeColors[item.band] };
      features.push(segment);
    }
    for (const path of route.transit?.walkPaths ?? []) if (path.length > 1) features.push(line(path, 'walk'));
    for (const path of route.transit?.ridePaths ?? []) if (path.length > 1) features.push(line(path, 'ride'));
    for (const snap of route.snaps) if (snap.distance > 1) {
      features.push(line([snap.original, snap.point], 'snap'), point(snap.point, { kind: 'snap-point' }));
    }
    this.source('course').setData(collection(features));
    if (fit) this.fit();
  }

  fit() {
    if (!this.route?.samples.length) return;
    const bounds = new maplibre.LngLatBounds();
    for (const { coord } of this.route.samples) bounds.extend(coord);
    for (const snap of this.route.snaps) bounds.extend(snap.original);
    for (const walk of this.route.transit?.walkPaths ?? []) for (const p of walk) bounds.extend(p);
    for (const ride of this.route.transit?.ridePaths ?? []) for (const p of ride) bounds.extend(p);
    this.map.fitBounds(bounds, { padding: { left: 48, right: 48, top: 72, bottom: 60 }, maxZoom: 16,
      duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 295 });
  }

  pan(p: Coord) { this.map.easeTo({ center: p, zoom: Math.max(14, this.map.getZoom()), duration: 250 }); }
  center(): Coord {
    const center = this.map.getCenter();
    return [center.lng, center.lat];
  }

  placement(on: boolean) {
    this.placing = on;
    this.map.getContainer().classList.toggle('placing', on);
    if (on) this.tooltip?.remove();
  }

  resize() { this.map.resize(); }

  distanceMode(unit: MarkerUnit) {
    this.distanceUnit = unit;
    this.drawDistances();
  }

  async grades(visible: boolean) {
    this.withGrade = visible;
    await this.showRoute(this.route, false);
  }

  async compare(path?: Candidate) {
    await this.ready;
    this.source('compare').setData(path ? collection([line(path.samples.map((p) => p.coord), 'comparison')]) : empty);
  }

  private drawDistances() {
    for (const marker of this.distanceMarkers) marker.remove();
    this.distanceMarkers = [];
    const dots = this.map.getSource<GeoJSONSource>('distance-dots');
    if (!this.route || this.distanceUnit === 'off') { dots?.setData(empty); return; }
    const groups: { at: Coord; values: number[] }[] = [];
    const marks = distanceMarks(this.route.samples, this.distanceUnit === 'mi' ? MILE : 1000);
    for (const { index, sample } of marks) {
      const nearby = groups.find((g) => meters(g.at, sample.coord) < 6);
      if (nearby) nearby.values.push(index);
      else groups.push({ at: sample.coord, values: [index] });
    }
    dots?.setData(collection(marks.map(({ sample }) => point(sample.coord))));
    const occupied: ScreenBox[] = [];
    for (const { point: p } of this.markers.values()) if (p.coord) {
      const { x, y } = this.map.project(p.coord);
      occupied.push({ left: x - 18, right: x + 18, top: y - 18, bottom: y + 18 });
    }
    const view = { x: this.map.getCanvas().clientWidth, y: this.map.getCanvas().clientHeight };
    for (const { at, values } of groups) {
      const element = document.createElement('span');
      element.className = 'distance-marker'; element.dataset.marker = values.join(',');
      element.textContent = `${values.join(' / ')} ${this.distanceUnit}`;
      element.setAttribute('aria-hidden', 'true');
      const offset = placeDistanceLabel(this.map.project(at), element.textContent, view, occupied);
      const marker = new maplibre.Marker({ element, anchor: 'bottom', offset }).setLngLat(at).addTo(this.map);
      element.removeAttribute('role');
      this.distanceMarkers.push(marker);
    }
  }

  async showAmenities(visible: boolean) {
    await this.ready;
    this.map.setLayoutProperty('amenities', 'visibility', visible ? 'visible' : 'none');
  }

  async focus(sample?: Sample) {
    await this.ready;
    this.source('cursor').setData(sample ? collection([point(sample.coord)]) : empty);
  }

  private amenity(f?: MapGeoJSONFeature) {
    if (!f || f.geometry.type !== 'Point') return;
    this.tooltip?.remove();
    const element = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = f.properties.name || (f.properties.kind === 'drinking_water' ? 'Drinking fountain' : 'Restroom');
    const body = document.createElement('div');
    body.textContent = `${f.properties.source} · Availability and hours unverified`;
    element.append(title, body);
    this.tooltip = new maplibre.Popup().setLngLat(f.geometry.coordinates as Coord).setDOMContent(element).addTo(this.map);
  }
}

export function pointCoords(geom: Geometry): Coord | null {
  return geom.type === 'Point' && geom.coordinates.length >= 2 ? [geom.coordinates[0], geom.coordinates[1]] : null;
}
