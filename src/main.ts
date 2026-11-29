import { assetUrl, compressed, manifest, type City, type Context, type Manifest } from './data.ts';
import { meters, type Candidate, type Coord, type Mode, type Request, type Surface } from './graph.ts';
import { gpx } from './gpx.ts';
import { pointCoords, RouteMap, type MapPoint, type MarkerUnit } from './map.ts';
import { distanceMarks, MILE, sampleAtDistance } from './distances.ts';
import { activeGreenwayLines } from './greenways.ts';
import { BasicMap } from './basic-map.ts';
import { durationLabel, paceSeconds, runDuration } from './profile.ts';
import { clearOffline, downloadOffline, offlineReady } from './offline.ts';
import { PointLocations } from './location.ts';
import workerPath from './worker.ts?worker&url';
import type { WorkerInput } from './worker.ts';
import './styles.css';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = '') => {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const button = (text: string, cls: string, click: () => void) => {
  const node = el('button', text, cls);
  node.type = 'button'; node.addEventListener('click', click); return node;
};
type Place = [string, number, number];
type PlaceInput = { id: string; text: string; coord?: Coord; locationStatus?: string };
type Saved = { id: string; date: string; name?: string; route: Candidate };
type Preset = { name: string; detail: string; start: Place; finish?: Place; via?: Place[]; target: number };
type Reply =
  | { type: 'ready' }
  | { type: 'feed-ready'; id: number; coverage: string; versions: string[] }
  | { type: 'search-progress'; id: number; more: boolean; round: number }
  | { type: 'routes' | 'more'; id: number; routes: Candidate[]; elapsed: number; exhausted: boolean }
  | { type: 'error'; stage: 'load' | 'feeds' | 'generate' | 'more' | 'greenways'; id?: number; message: string };
const landmarks: Place[] = [
  ['Green Lake East Beach', -122.32956, 47.68412],
  ['Green Lake Aqua Theater', -122.33682, 47.67390],
  ['Gas Works Park', -122.33439, 47.64766],
  ['UW Burke-Gilman Trail', -122.30336, 47.65354],
  ['University Bridge South', -122.32248, 47.64822],
  ['Seattle Waterfront', -122.34298, 47.608611],
  ['Discovery Park', -122.4119, 47.6591],
  ['Golden Gardens Park', -122.40262, 47.69154],
  ['Myrtle Edwards Park', -122.3589, 47.6214],
  ['Alki Beach', -122.4102, 47.5798],
  ['Kerry Park', -122.35994, 47.62941],
  ['Seward Park', -122.2573, 47.5543],
  ['Volunteer Park', -122.3157, 47.6313],
  ['Green Lake', -122.32956, 47.68412],
];
const presets: Preset[] = [
  { name: 'Green Lake lap', detail: 'Shoreline loop', start: landmarks[0], target: 4800, via: [
    ['Green Lake north trail', -122.337539, 47.684957], ['Green Lake south trail', -122.34347, 47.672148],
    ['Green Lake east trail', -122.332469, 47.677704]
  ] },
  { name: 'Burke-Gilman', detail: 'Shared trail', start: landmarks[2], finish: landmarks[3], target: 3200 },
  { name: 'Elliott Bay', detail: 'Waterfront', start: landmarks[5], finish: ['Interbay Trail', -122.3753, 47.63158], target: 4300 },
  { name: 'Alki Beach', detail: 'West Seattle loop', start: ['Alki Trail', -122.40957, 47.58013], target: 7000 },
  { name: 'Queen Anne', detail: 'Hill run', start: landmarks[10], finish: ['East Queen Anne Playfield', -122.353803, 47.6361325], target: 2700 },
  { name: 'Lake Forest Park', detail: 'Regional trail', start: ['Burke-Gilman south', -122.283178, 47.747862],
    finish: ['Burke-Gilman north', -122.26375, 47.75784], target: 2100 },
];
let places = landmarks;
let amenities: { point: Coord; name: string; kind: string; source: string }[] = [];
let mode: Mode = 'loop', units: 'mi' | 'km' = 'mi', adding: string | undefined, pointID = 0;
let pendingVia: string | undefined;
let markerUnit: MarkerUnit = 'off';
const pointLocations = new PointLocations();
const place = (entry?: Place): PlaceInput => ({
  id: `place-${++pointID}`, text: entry?.[0] ?? '', coord: entry ? [entry[1], entry[2]] : undefined
});
let start = place(landmarks[0]), finish = place(landmarks[2]);
let waypoints: PlaceInput[] = [], targets = new Map<string, number>();
let routes: Candidate[] = [], active: Candidate | undefined, generation = 0, ready = false;
let map: RouteMap | BasicMap | undefined, saved: Saved[] = [];
let simplifiedMap = false;
let mapIssue = '';
let inspectSample: ((at: number) => void) | undefined;
let estimatedPace: number | undefined;
let loading = false, moreLoading = false, exhausted = false, showingSaved = false, showingStarter = false;
let searched = false;
let feedGeneration = 0, feedsLoading = false;
let releaseInfo: Manifest | undefined;
let offlineBusy = false;
const storage = 'seattle-stride-runs-v1';
let saveTarget: { route: Candidate; previous?: Saved } | undefined;
const distance = $<HTMLInputElement>('distance'), planner = $<HTMLFormElement>('planner');
const anyDistance = $<HTMLInputElement>('any-distance');
const withoutTarget = () => mode === 'point' && anyDistance.checked;
function syncDistanceMode() {
  const untargeted = withoutTarget();
  $('any-distance-toggle').hidden = mode !== 'point';
  distance.disabled = distance.hidden = untargeted;
  $('units-label').hidden = untargeted;
  const caption = $<HTMLLabelElement>('distance-caption');
  caption.htmlFor = untargeted ? 'units' : 'distance';
  caption.textContent = untargeted ? 'Distance units' : 'Target distance';
}
const generateButton = $<HTMLButtonElement>('generate');
const generateState = () => { generateButton.disabled = !ready || loading || (mode === 'transit' && feedsLoading); };
const instructions = $('map-instruction');
const setStatus = (text: string) => { $('status').textContent = text; };
const scale = () => units === 'mi' ? MILE : 1000;
const human = (m: number, precision = 2) => `${(m / scale()).toFixed(precision)} ${units}`;
const signed = (m: number) => `${m >= 0 ? '+' : '−'}${human(Math.abs(m))}`;
const targetText = (m: number) => `${Number((m / scale()).toFixed(2))} ${units}`;
const gapText = (delta: number) => `${human(Math.abs(delta))} ${delta < 0 ? 'short' : 'over'}`;
const coords = (p: Coord) => `${p[1].toFixed(5)}, ${p[0].toFixed(5)}`;
const rows = () => [start, ...waypoints, ...(mode === 'point' || mode === 'transit' ? [finish] : [])];
const label = (p: PlaceInput) => p === start ? (mode === 'transit' ? 'Transit origin' : 'Start')
  : p === finish ? 'Finish' : (mode === 'outback' && p === waypoints.at(-1) ? 'Turnaround' : `Waypoint ${waypoints.indexOf(p) + 1}`);

const defaultMapInstruction = () => showingSaved ? 'Saved route. Generate a route to return to the planner pins.'
  : !map ? mapIssue || 'Map rendering is unavailable.'
    : simplifiedMap ? 'Basic map (WebGL unavailable). Use Set on map or search to edit pins.'
    : 'Select a pin to place, or drag one to move it.';
const updateMap = (notice?: string) => {
  const points: MapPoint[] = showingSaved && active
    ? active.snaps.filter((s, i, all) => i === 0 || s !== all[0]).map((s, i) =>
      ({ id: `saved-${i}`, coord: s.original, label: `Point ${i + 1}`, number: String(i + 1), editable: false }))
    : rows().map((p, i) => ({ id: p.id, coord: p.coord, label: label(p), number: String(i + 1), editable: true }));
  if (active?.transit) points.push({ id: 'run-start', coord: active.snaps[0].point, label: 'Actual run start after transit', number: 'R', editable: false });
  if (mode === 'outback' && !waypoints.length && active?.legs.length === 2 && !showingSaved) {
    const turn = sampleAtDistance(active.samples, active.legs[0]);
    if (turn) points.push({ id: 'turnaround', coord: turn.coord, label: 'Generated turnaround', number: 'T', editable: false });
  }
  map?.showPoints(points);
  const target = showingSaved ? undefined : rows().find((p) => p.id === adding);
  map?.placement(!!target);
  $('map-placement').hidden = !target;
  $('map-crosshair').hidden = !target;
  $('pick-start').textContent = mode === 'transit' ? 'Origin' : 'Start';
  const locateLabel = `Use my current location for ${label(start)} on the map`;
  $('locate').setAttribute('aria-label', locateLabel);
  $('locate').title = locateLabel;
  $('pick-start').setAttribute('aria-pressed', String(adding === start.id));
  $('pick-finish').hidden = mode === 'loop';
  $('pick-finish').textContent = mode === 'outback' ? 'Turnaround' : 'Finish';
  $('pick-finish').setAttribute('aria-pressed', String(mode === 'outback' ? adding !== undefined && adding === waypoints.at(-1)?.id : adding === finish.id));
  $('pick-via').setAttribute('aria-pressed', String(!!target && waypoints.includes(target) && (mode !== 'outback' || waypoints.at(-1) !== target)));
  $<HTMLButtonElement>('pick-via').disabled = waypoints.length >= 6 || !map;
  $<HTMLButtonElement>('pick-start').disabled = !map;
  $<HTMLButtonElement>('pick-finish').disabled = !map;
  for (const p of rows()) $(`${p.id}-pick`)?.setAttribute('aria-pressed', String(p.id === adding));
  instructions.textContent = target ? `Tap the map to place ${label(target).toLowerCase()}.` : (notice ?? defaultMapInstruction());
};

function resetResult() {
  if (loading || moreLoading) post({ type: 'cancel', id: generation });
  generation++;
  loading = false;
  moreLoading = false; exhausted = false; showingSaved = false;
  showingStarter = false;
  const hadResults = searched || !!routes.length;
  searched = false;
  $('more-status').textContent = '';
  generateState();
  if (!hadResults) return;
  routes = []; active = undefined;
  inspectSample = undefined;
  $('results').hidden = true;
  $('alternatives').replaceChildren();
  $('route-detail').replaceChildren();
  void map?.showRoute();
  void map?.focus();
  void map?.compare();
  updateMarkerNote();
  updateMap();
  setStatus('Inputs changed. Generate routes to update the map.');
}

function targetEdited() {
  resetResult();
  const m = distance.valueAsNumber * scale();
  if (Number.isFinite(m) && m > 0) setStatus(ready
    ? `Target set to ${targetText(m)}. Select Generate routes to search.`
    : `Target set to ${targetText(m)}. Route data is still loading.`);
}

function isDefaultDraft() {
  return !generation && mode === 'loop' && start.text === landmarks[0][0] && !waypoints.length
    && $<HTMLSelectElement>('units').value === 'mi' && distance.valueAsNumber === 3.1
    && !$<HTMLInputElement>('flat').checked && $<HTMLSelectElement>('surface').value === 'any'
    && !$<HTMLInputElement>('grade').value && !$<HTMLInputElement>('climb').value
    && planner.querySelector<HTMLInputElement>('input[name="mode"]:checked')?.value === 'loop';
}

function choose(point: PlaceInput, name: string, coord: Coord) {
  cancelPointLocation(point);
  resetResult();
  point.text = name; point.coord = coord;
  if (adding === point.id) adding = undefined;
  if (pendingVia === point.id) pendingVia = undefined;
  const field = $<HTMLInputElement>(point.id);
  if (field) {
    field.value = name;
    field.removeAttribute('aria-invalid');
    $(`${point.id}-suggestions`).replaceChildren();
    $(`${point.id}-pick`).setAttribute('aria-pressed', 'false');
  }
  updateMap(`${label(point)} pinned. Drag the pin to fine-tune its location.`);
}

function publishPointLocation(point: PlaceInput, status: string) {
  point.locationStatus = status;
  const notice = $(`${point.id}-location-status`);
  if (notice) notice.textContent = status;
  $(`${point.id}-locate`)?.setAttribute('aria-busy', String(pointLocations.isPending(point.id)));
}

function cancelPointLocation(point: PlaceInput) {
  pointLocations.cancel(point.id);
  publishPointLocation(point, '');
}

function cancelLocationRequests() {
  pointLocations.cancelAll();
  for (const point of [start, finish, ...waypoints]) publishPointLocation(point, '');
}

function useCurrentLocation(point: PlaceInput, fromMap = false) {
  if (pointLocations.isPending(point.id)) return;
  const role = label(point);
  const pending = `Getting your current location for ${role.toLowerCase()}…`;
  publishPointLocation(point, pending);
  if (fromMap) updateMap(pending);
  type Policy = { allowsFeature(name: string): boolean };
  const { permissionsPolicy, featurePolicy } = document as Document & { permissionsPolicy?: Policy; featurePolicy?: Policy };
  pointLocations.request(point.id, {
    secure: window.isSecureContext, source: navigator.geolocation,
    allowed: (permissionsPolicy ?? featurePolicy)?.allowsFeature('geolocation')
  }, (result) => {
    if (!rows().includes(point)) return;
    if ('error' in result) {
      publishPointLocation(point, result.error);
      if (fromMap) updateMap(result.error);
      return;
    }
    choose(point, 'My current location', result.coord);
    const message = `${role} set to your current location.`;
    publishPointLocation(point, message);
    if (fromMap) updateMap(message);
    map?.pan(result.coord);
  });
  $(`${point.id}-locate`)?.setAttribute('aria-busy', String(pointLocations.isPending(point.id)));
}

const placeOnMap = (p: Coord) => {
  const target = rows().find((row) => row.id === adding);
  if (target) choose(target, coords(p), p);
};
try {
  map = new RouteMap(placeOnMap, (id, dest) => {
    const target = rows().find((p) => p.id === id);
    if (!target) return;
    if (dest) choose(target, coords(dest), dest);
    else beginPlacement(target);
  }, (index) => inspectSample?.(index), (message) => { instructions.textContent = `Map data error: ${message}`; });
} catch (error) {
  try { map = new BasicMap(placeOnMap, (index) => inspectSample?.(index)); simplifiedMap = true; }
  catch { mapIssue = `Map rendering unavailable: ${error instanceof Error ? error.message : String(error)}. Search and export still work.`; }
}

function cancelPlacement(redraw = true) {
  const pending = waypoints.find((p) => p.id === pendingVia);
  adding = undefined; pendingVia = undefined;
  if (pending && !pending.coord) {
    cancelPointLocation(pending);
    waypoints = waypoints.filter((p) => p !== pending);
    if (redraw) drawPoints();
  } else if (redraw) updateMap('Pin placement canceled.');
}

function beginPlacement(target: PlaceInput, scroll = false) {
  if (!map) return;
  cancelPointLocation(target);
  if (showingSaved) resetResult();
  if (adding === target.id) { cancelPlacement(); return; }
  if (pendingVia && pendingVia !== target.id) cancelPlacement();
  adding = target.id;
  updateMap();
  if (scroll) $('map').scrollIntoView({ block: 'nearest', behavior: 'instant' });
}

function addWaypoint(fromMap: boolean) {
  if (waypoints.length >= 6) return;
  cancelPlacement(false);
  const turnaround = waypoints.at(-1);
  if (mode === 'outback' && turnaround) cancelPointLocation(turnaround);
  const next = place();
  waypoints.push(next);
  resetResult();
  if (fromMap) { adding = next.id; pendingVia = next.id; }
  drawPoints();
  if (!fromMap) $<HTMLInputElement>(next.id).focus();
}

function legs() {
  const points = mode === 'loop' ? [...rows(), start] : mode === 'outback'
    ? waypoints.length ? [...rows(), start] : [start, { id: 'turn', text: 'Turnaround' }, start] : rows();
  return points.slice(1).map((p, i) => ({
    key: `${points[i].id}:${p.id}`, title: `${points[i].id === 'turn' ? 'Turnaround' : label(points[i])} → ${p.id === 'turn' ? 'Turnaround' : label(p)}`
  }));
}

function drawLegs() {
  const host = $('legs');
  host.replaceChildren(el('strong', `Optional leg targets (${units})`));
  if (mode === 'transit') host.append(el('p', 'Leg 1 begins at the actual run start, not the transit origin.'));
  for (const [i, l] of legs().entries()) {
    const text = el('label', `${i + 1}. ${l.title}`);
    const field = el('input');
    field.type = 'number'; field.min = String(20 / scale()); field.step = 'any'; field.placeholder = 'No target';
    const value = targets.get(l.key);
    field.value = value ? String(Number((value / scale()).toFixed(4))) : '';
    field.addEventListener('input', () => {
      if (field.value === '') targets.delete(l.key);
      else targets.set(l.key, field.valueAsNumber * scale());
      resetResult();
    });
    text.append(field); host.append(text);
  }
}

const parseCoordinate = (value: string): Coord | undefined => {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*[, ]+\s*(-?\d+(?:\.\d+)?)\s*$/.exec(value);
  if (!m || Math.abs(+m[1]) > 90 || Math.abs(+m[2]) > 180) return;
  return [+m[2], +m[1]];
};
const normalize = (s: string) => s.toLocaleLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim().replace(/\s+/g, ' ');
function suggestions(value: string) {
  const q = normalize(value);
  if (!q) return landmarks.slice(0, 4);
  const bits = q.split(' ');
  const found: { entry: Place; score: number }[] = [], seen = new Set<string>();
  for (const p of places) {
    const name = normalize(p[0]);
    if (seen.has(name)) continue;
    if (bits.every((word) => name.includes(word))) {
      seen.add(name);
      found.push({ entry: p, score: name === q ? -2 : name.startsWith(q) ? 0 : 1 });
    }
  }
  return found.sort((a, b) => a.score - b.score || a.entry[0].length - b.entry[0].length).slice(0, 5).map((e) => e.entry);
}

function drawPoints() {
  const host = $('point-list');
  syncDistanceMode();
  $('shape-note').textContent = ({
    loop: 'A loop returns to your start.',
    point: 'Place a start and a separate finish.',
    outback: 'Run out to a turnaround and retrace the same path.',
    transit: 'Choose your transit origin and your running finish.'
  })[mode];
  host.replaceChildren();
  for (const [i, p] of rows().entries()) {
    const group = el('div', '', 'point');
    const field = el('input');
    field.id = p.id; field.type = 'search'; field.autocomplete = 'off'; field.value = p.text;
    field.placeholder = 'Search places or enter lat, lon';
    field.setAttribute('aria-describedby', `${p.id}-help`);
    const list = el('div', '', 'suggestions');
    list.id = `${p.id}-suggestions`;
    const select = (v: Place) => { choose(p, v[0], [v[1], v[2]]); map?.pan([v[1], v[2]]); };
    const fill = () => {
      list.replaceChildren(...suggestions(field.value).map((v) => button(v[0], 'suggestion', () => {
        select(v); field.focus();
      })));
    };
    field.addEventListener('input', () => {
      cancelPointLocation(p);
      resetResult();
      p.text = field.value; p.coord = parseCoordinate(field.value);
      const exact = suggestions(field.value).find(([name]) => normalize(name) === normalize(field.value));
      if (exact) p.coord = [exact[1], exact[2]];
      if (p.coord) field.removeAttribute('aria-invalid');
      updateMap(); fill();
    });
    field.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { list.replaceChildren(); return; }
      if (event.key === 'ArrowDown') { event.preventDefault(); fill(); list.querySelector('button')?.focus(); return; }
      if (event.key !== 'Enter') return;
      event.preventDefault();
      const coord = parseCoordinate(field.value);
      if (coord) { choose(p, coords(coord), coord); return; }
      const first = suggestions(field.value)[0];
      if (first) select(first);
      else { field.setAttribute('aria-invalid', 'true'); setStatus(`No local match for ${label(p).toLowerCase()}. Enter coordinates or choose on the map.`); }
    });
    group.addEventListener('focusout', (event) => {
      if (event.relatedTarget instanceof Node && group.contains(event.relatedTarget)) return;
      list.replaceChildren();
    });
    const head = el('div', '', 'point-head');
    const name = el('label', '', 'point-label');
    name.htmlFor = p.id;
    name.append(el('span', String(i + 1), 'point-badge'), document.createTextNode(label(p)));
    const pick = button('Set on map', 'point-action', () => beginPlacement(p, true));
    pick.disabled = !map;
    pick.id = `${p.id}-pick`; pick.setAttribute('aria-pressed', String(adding === p.id));
    head.append(name, pick);
    group.append(head, field, list);
    const locate = button('Use my current location', 'point-action point-locate', () => useCurrentLocation(p));
    locate.id = `${p.id}-locate`;
    locate.setAttribute('aria-label', `Use my current location for ${label(p)}`);
    locate.setAttribute('aria-busy', String(pointLocations.isPending(p.id)));
    const locationStatus = el('p', p.locationStatus, 'point-location-status');
    locationStatus.id = `${p.id}-location-status`;
    locationStatus.setAttribute('role', 'status');
    locate.setAttribute('aria-describedby', locationStatus.id);
    group.append(locate, locationStatus);
    const help = el('span', 'Press Enter to select a search result or coordinates. Use Down Arrow to browse matching places.', 'sr');
    help.id = `${p.id}-help`;
    group.append(help);
    const index = waypoints.indexOf(p);
    if (index >= 0) {
      const controls = el('div', '', 'point-actions');
      const move = (offset: number) => {
        cancelLocationRequests();
        [waypoints[index], waypoints[index + offset]] = [waypoints[index + offset], waypoints[index]];
        resetResult(); drawPoints(); $<HTMLInputElement>(p.id).focus();
      };
      const up = button('Move up', 'point-action', () => move(-1));
      const down = button('Move down', 'point-action', () => move(1));
      up.disabled = index === 0; down.disabled = index === waypoints.length - 1;
      controls.append(up, down, button('Remove', 'point-action', () => {
        cancelLocationRequests();
        if (adding === p.id) adding = undefined;
        if (pendingVia === p.id) pendingVia = undefined;
        waypoints.splice(index, 1); resetResult(); drawPoints(); $('waypoint').focus();
      }));
      group.append(controls);
    }
    host.append(group);
  }
  $<HTMLButtonElement>('waypoint').disabled = waypoints.length >= 6;
  $('reverse-pins').hidden = mode !== 'point';
  drawLegs(); updateMap();
}

function profile(route: Candidate) {
  const box = el('section', '', 'profile');
  const caption = el('div', '', 'profile-heading');
  caption.append(el('strong', 'Elevation profile'), el('span', route.complete ? 'USGS 3DEP estimate' : 'Elevation gaps', 'profile-label'));
  box.append(caption);
  const good = route.samples.flatMap((p) => p.z === null ? [] : [p.z]);
  if (!good.length) { inspectSample = undefined; box.append(el('p', 'Terrain elevation is unavailable for this route.')); return box; }
  const low = good.reduce((a, b) => Math.min(a, b), Infinity), high = good.reduce((a, b) => Math.max(a, b), -Infinity);
  const span = Math.max(12, high - low);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 360 112'); svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('preserveAspectRatio', 'none');
  const line = document.createElementNS(ns, 'path');
  const x = (n: number) => 4 + 352 * n / route.length;
  const y = (z: number) => 90 - 78 * (z - low) / span;
  let d = '', next = true;
  for (const p of route.samples) {
    if (p.z === null) { next = true; continue; }
    d += `${next ? 'M' : 'L'}${x(p.m).toFixed(2)} ${y(p.z).toFixed(2)} `;
    next = false;
  }
  line.setAttribute('d', d);
  const cursor = document.createElementNS(ns, 'line');
  cursor.setAttribute('class', 'profile-cursor'); cursor.setAttribute('y1', '8'); cursor.setAttribute('y2', '94');
  svg.append(line, cursor);
  const readout = el('output', '', 'profile-reading');
  const slider = el('input');
  slider.type = 'range'; slider.min = '0'; slider.max = String(route.samples.length - 1);
  slider.setAttribute('aria-label', 'Inspect elevation by distance');
  const show = (i: number, focus = true) => {
    const p = route.samples[i];
    slider.value = String(i);
    const px = String(x(p.m));
    cursor.setAttribute('x1', px); cursor.setAttribute('x2', px);
    const description = `${human(p.m)} · ${p.z === null ? 'elevation unknown' : `${Math.round(p.z)} m elevation`}`;
    readout.textContent = description;
    slider.setAttribute('aria-valuetext', description);
    if (focus) void map?.focus(p);
  };
  inspectSample = (index) => show(index);
  show(0, false);
  slider.addEventListener('input', () => show(Number(slider.value)));
  svg.addEventListener('pointermove', (e) => {
    const rect = svg.getBoundingClientRect();
    const at = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * route.length;
    let l = 0, r = route.samples.length - 1;
    while (r - l > 1) { const mid = (l + r) >>> 1; if (route.samples[mid].m <= at) l = mid; else r = mid; }
    show(at - route.samples[l].m <= route.samples[r].m - at ? l : r);
  });
  const axis = el('div', '', 'profile-axis');
  axis.append(el('span', `${Math.round(low)}–${Math.round(high)} m`), el('span', human(route.length)));
  box.append(svg, axis, slider, readout);
  if (!route.complete) box.append(el('p', 'Gaps mark unknown terrain, bridges, or tunnels. Climb and gain estimates only cover known sections.', 'note'));
  return box;
}

function nearAmenities(route: Candidate) {
  const result = el('details', '', 'nearby');
  const seen = new Set<string>();
  const selected = amenities.flatMap((a) => {
    const key = `${a.kind}:${a.point.map((v) => v.toFixed(4)).join(':')}`;
    if (seen.has(key)) return [];
    seen.add(key);
    let nearest = 100, at = 0;
    for (const p of route.samples) {
      const d = meters(p.coord, a.point);
      if (d < nearest) { nearest = d; at = p.m; }
    }
    return nearest < 75 ? [{ ...a, nearest, at }] : [];
  }).sort((a, b) => a.at - b.at);
  result.append(el('summary', `Water & restrooms near route (${selected.length})`));
  result.append(el('p', 'Within 75 m straight-line distance. Hours, access and working status are unverified.', 'note'));
  for (const p of selected.slice(0, 24)) {
    result.append(button(`${p.name || (p.kind === 'drinking_water' ? 'Drinking fountain' : 'Restroom')} · ${human(p.at, 1)} · ${p.source}`,
      'amenity-row', () => map?.pan(p.point)));
  }
  if (selected.length > 24) result.append(el('p', 'Additional markers are visible on the map.', 'note'));
  return result;
}

function pacePlanner(route: Candidate) {
  const details = el('details', '', 'nearby pace-planner');
  details.append(el('summary', 'Estimate your running time'));
  const fieldLabel = el('label', `Pace per ${units === 'mi' ? 'mile' : 'kilometer'} (min:sec)`);
  const input = el('input');
  input.type = 'text'; input.placeholder = units === 'mi' ? '9:30' : '5:45';
  input.inputMode = 'text'; input.autocomplete = 'off'; input.maxLength = 6;
  const output = el('output', '', 'note');
  const value = () => {
    if (estimatedPace === undefined) { output.textContent = 'Enter a pace to estimate elapsed running time.'; return; }
    const time = runDuration(route.length, estimatedPace * scale() / 1000, units);
    output.textContent = time === undefined ? 'Time estimate unavailable.' : `Estimated run: ${durationLabel(time)} (excluding stops and transit).`;
  };
  if (estimatedPace !== undefined) {
    const seconds = Math.round(estimatedPace * scale() / 1000);
    input.value = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }
  input.addEventListener('input', () => {
    if (!input.value.trim()) { estimatedPace = undefined; input.removeAttribute('aria-invalid'); value(); return; }
    const seconds = paceSeconds(input.value);
    if (seconds === undefined) { input.setAttribute('aria-invalid', 'true'); output.textContent = 'Enter a pace from 2:00 to 60:00.'; return; }
    input.removeAttribute('aria-invalid');
    estimatedPace = seconds / scale() * 1000;
    value();
  });
  fieldLabel.append(input); details.append(fieldLabel, output); value();
  return details;
}

const filename = (name?: string) => {
  const safe = name?.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 62);
  return `${safe || 'seattle-stride-run'}.gpx`;
};
const download = (route: Candidate, name?: string) => {
  const url = URL.createObjectURL(new Blob([gpx(route, name)], { type: 'application/gpx+xml' }));
  const a = el('a'); a.href = url; a.download = filename(name); a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
function writeSaves(next: Saved[]) {
  try { localStorage.setItem(storage, JSON.stringify(next)); }
  catch { throw new Error('Browser storage is full or disabled. Download the GPX to keep this route.'); }
  saved = next;
  $('saved-count').textContent = String(saved.length);
}

function promptSave(route: Candidate, previous?: Saved) {
  saveTarget = { route, previous };
  $('name-title').textContent = previous ? 'Rename this run' : 'Save this run';
  $('save-error').textContent = '';
  const input = $<HTMLInputElement>('save-name');
  const from = rows()[0].text.trim();
  input.value = previous?.name || (from && !parseCoordinate(from) ? `${from} · ${human(route.length, 1)}` : `Seattle run · ${human(route.length, 1)}`);
  $<HTMLDialogElement>('name-dialog').showModal();
  input.select();
}

function drawRoute(fit: boolean) {
  const route = active;
  if (!route) return;
  $('results').hidden = false;
  const options = $('alternatives');
  $('compare-note').hidden = routes.length < 2;
  options.replaceChildren(...routes.map((r, i) => {
    const option = button('', 'route-option', () => {
      active = r; drawRoute(true); $('alternatives').querySelectorAll('button')[i]?.focus({ preventScroll: true });
    });
    option.setAttribute('aria-pressed', String(r === route));
    const name = el('strong');
    name.append(el('span', String(i + 1).padStart(2, '0'), 'route-number'), document.createTextNode(r.label));
    const info = el('span', human(r.length) + (r.delta === null ? '' : ` · ${r.within ? signed(r.delta) : gapText(r.delta)}`), 'route-length');
    const height = r.samples.some((s) => s.z !== null) ? `+${Math.round(r.gain)} m${r.complete ? '' : ' known'}` : 'elevation unknown';
    const overview = el('span', `${Math.round(r.trail * 100)}% trail · ${height}`, 'route-overview');
    option.append(name, info, overview);
    if (r !== route) {
      const preview = () => { void map?.compare(r); };
      const clear = () => { void map?.compare(); };
      option.addEventListener('pointerenter', preview); option.addEventListener('pointerleave', clear);
      option.addEventListener('focus', preview); option.addEventListener('blur', clear);
    }
    return option;
  }));
  $('more-routes').hidden = showingSaved || showingStarter;
  $<HTMLButtonElement>('generate-more').disabled = moreLoading || exhausted;
  if (fit) { void map?.focus(); void map?.compare(); void map?.showRoute(route); }
  updateMap();
  updateMarkerNote();
  const body = $('route-detail');
  const metrics = el('dl', '', 'metrics');
  const hasElevation = route.samples.some((s) => s.z !== null);
  const estimate = (v: string) => hasElevation ? v : 'Unknown';
  for (const [heading, value] of [
    ['Distance', human(route.length)], ['Ascent / descent', estimate(`+${Math.round(route.gain)} / −${Math.round(route.loss)} m`)],
    ['Trail / shared path', `${Math.round(route.trail * 100)}%`], ['Repeated distance', `${Math.round(route.overlap * 100)}%`],
    ['Max uphill grade', estimate(`${route.maxGrade.toFixed(1)}%`)], ['Max sustained climb', estimate(`${Math.round(route.maxClimb)} m`)]
  ]) {
    const item = el('div');
    item.append(el('dt', heading), el('dd', value)); metrics.append(item);
  }
  const match = showingStarter ? `Example only: ${human(route.length)} around Green Lake. Custom routing is loading.`
    : route.target === null ? route.within === null ? '' : route.within
      ? 'All requested legs are within 5% of their targets.' : 'One or more requested legs are outside their 5% target range.'
      : route.within ? 'Within 5% of the total and all specified leg targets.'
        : Math.abs(route.delta) > route.target * .05
          ? `Not a distance match: ${human(route.length)} for a ${targetText(route.target)} target (${gapText(route.delta)}).`
          : 'Total distance is within 5%, but one or more requested legs are not.';
  body.replaceChildren(...(match ? [el('p', match, route.within ? 'match good' : 'match')] : []), metrics, profile(route));
  const greenway = route.greenway ? ` Neighborhood greenway: ${Math.round(route.greenway * 100)}%.` : '';
  const stats = el('p', `Surface: ${Math.round(route.surfaces[1] / route.length * 100)}% paved · ${Math.round(route.surfaces[2] / route.length * 100)}% unpaved · ${Math.round(route.surfaces[0] / route.length * 100)}% unknown. Arterial: ${Math.round(route.arterial * 100)}%.${greenway}`, 'note');
  body.append(stats);
  const leg = el('details', '', 'nearby');
  leg.append(el('summary', 'Leg distances and map snaps'));
  for (const [i, count] of route.legs.entries()) {
    const target = route.legTargets[i];
    leg.append(el('p', `Leg ${i + 1}: ${human(count)}${target === null ? '' : ` · target ${human(target)} (${signed(count - target)})`}`));
  }
  for (const [i, snap] of route.snaps.entries()) if (snap.distance > 1) {
    leg.append(el('p', `Point ${i + 1}: ${Math.round(snap.distance)} m to the mapped path. Dashes show the snap, not a verified connection.`));
  }
  body.append(leg, nearAmenities(route), pacePlanner(route));
  if (route.transit) {
    const transit = el('section', '', 'transit-result');
    const list = el('ol');
    for (const step of route.transit.steps) list.append(el('li', step.text));
    const mapped = route.transit.ridePaths?.length
      ? 'Solid indigo shows available agency ride shapes; dotted indigo shows mapped walks.'
      : 'Dotted indigo shows mapped walks. No verified vehicle shape was available.';
    transit.append(el('h3', 'Scheduled transit to the run'), list,
      el('p', `${mapped} Walk lines do not verify stop access. GPX contains only the run.`, 'note'),
      el('p', `Seattle time · ${route.transit.coverage}. No live delays or service alerts.`, 'note'));
    body.append(transit);
  }
  const actions = el('div', '', 'route-actions');
  const name = showingSaved ? saved.find((record) => record.route === route)?.name : undefined;
  actions.append(button('Download GPX', 'button secondary', () => download(route, name)),
    button('Save run', 'button subtle', () => promptSave(route)));
  if (navigator.share && navigator.canShare) {
    const shareFile = () => new File([gpx(route, name)], filename(name), { type: 'application/gpx+xml' });
    if (navigator.canShare({ files: [shareFile()] })) actions.append(button('Share GPX', 'button subtle', () => {
      void navigator.share({ title: 'Seattle Stride run', files: [shareFile()] }).catch((e: unknown) => {
        if (!(e instanceof DOMException && e.name === 'AbortError')) setStatus('Sharing failed. Download the GPX instead.');
      });
    }));
  }
  body.append(actions);
}

function routeSearchStatus(choices: Candidate[]) {
  const first = choices[0];
  if (first.target === null) {
    const count = `${choices.length} ${choices.length === 1 ? 'route' : 'routes'} found.`;
    return first.within === null ? count : `${count} ${choices.some((r) => r.within)
      ? 'At least one meets the requested leg targets.' : 'None meet all the requested leg targets.'}`;
  }
  if (choices.some((r) => r.within)) return `${choices.length} ${choices.length === 1 ? 'option' : 'options'} found for ${targetText(first.target)}. At least one is within 5%.`;
  let nearest = first;
  for (const option of choices) if (option.target !== null && Math.abs(option.delta) < Math.abs(nearest.delta)) nearest = option;
  return Math.abs(nearest.delta) > first.target * .05
    ? `No route within 5% of ${targetText(first.target)}. Closest found: ${human(nearest.length)} (${gapText(nearest.delta)}).`
    : 'No route met the total and all leg targets within 5%. Showing the closest options found.';
}

function drawNoRoute() {
  $('results').hidden = false;
  $('compare-note').hidden = true;
  $('alternatives').replaceChildren();
  $('more-routes').hidden = false;
  $<HTMLButtonElement>('generate-more').disabled = moreLoading || exhausted;
  $('route-detail').replaceChildren(el('p', exhausted
    ? 'No routes were found under these settings. Adjust the points or constraints to start a new search.'
    : 'No routes in the first search. You can try more corridors without changing the route criteria.', 'note'));
}

function drawSaves() {
  const list = $('saved-list');
  list.replaceChildren();
  if (!saved.length) list.append(el('p', 'Your saved runs stay in this browser. Download GPX to keep a copy elsewhere.'));
  for (const record of saved) {
    const row = el('div', '', 'saved-row');
    const info = el('div', '', 'saved-info');
    info.append(el('strong', record.name || 'Seattle run'),
      el('small', `${human(record.route.length)} · ${new Date(record.date).toLocaleDateString()}`));
    row.append(info,
      button('View', 'button subtle', () => {
        cancelLocationRequests();
        cancelPlacement();
        resetResult();
        showingSaved = true; active = record.route; routes = [active]; drawRoute(true);
        $<HTMLDialogElement>('saved-dialog').close();
      }), button('GPX', 'button subtle', () => download(record.route, record.name)),
      button('Rename', 'button subtle', () => promptSave(record.route, record)),
      button('Remove', 'button subtle', () => {
        try { writeSaves(saved.filter((item) => item.id !== record.id)); drawSaves(); }
        catch (e) { list.prepend(el('p', (e as Error).message)); }
      }));
    list.append(row);
  }
}

const worker = new Worker(workerPath, { type: 'module' });
const post = (message: WorkerInput, transfer: Transferable[] = []) => worker.postMessage(message, transfer);
const optional = (id: string) => {
  const input = $<HTMLInputElement>(id);
  return input.value === '' ? undefined : input.valueAsNumber;
};
function request() {
  if (!ready || loading || (mode === 'transit' && feedsLoading)) return;
  const points: Coord[] = [];
  for (const p of rows()) {
    if (!p.coord) {
      const input = $<HTMLInputElement>(p.id);
      input.setAttribute('aria-invalid', 'true'); input.focus();
      setStatus(`Choose a location for ${label(p).toLowerCase()}.`); return;
    }
    points.push(p.coord);
  }
  const total = distance.valueAsNumber * scale();
  const options = {
    points, legs: legs().map((l) => targets.get(l.key) ?? null),
    flat: $<HTMLInputElement>('flat').checked, surface: $<HTMLSelectElement>('surface').value as Surface,
    grade: optional('grade'), climb: optional('climb'), departure: $<HTMLInputElement>('departure').value
  };
  const req: Request = mode === 'point' ? { ...options, mode, target: withoutTarget() ? null : total } : { ...options, mode, target: total };
  resetResult(); loading = true;
  generateState();
  setStatus(req.target === null ? 'Searching between your selected points…' : `Searching for ${targetText(req.target)} routes…`);
  post({ type: 'generate', request: req, id: ++generation });
}

function choosePreset(preset: Preset) {
  cancelLocationRequests();
  cancelPlacement(false);
  resetResult();
  mode = preset.finish ? 'point' : 'loop';
  start = place(preset.start);
  if (preset.finish) finish = place(preset.finish);
  waypoints = preset.via?.map((p) => place(p)) ?? []; targets = new Map();
  const radio = planner.querySelector<HTMLInputElement>(`input[name="mode"][value="${mode}"]`);
  if (radio) radio.checked = true;
  $<HTMLDetailsElement>('transit-options').hidden = true;
  anyDistance.checked = false;
  distance.value = String(Number((preset.target / scale()).toFixed(4)));
  drawPoints();
  $('presets').closest('details')?.removeAttribute('open');
  request();
}

function drawPresets(scope: 'slice' | 'city') {
  $('presets').replaceChildren(...presets.slice(0, scope === 'slice' ? 2 : presets.length).map((p) => {
    const option = button('', 'preset', () => choosePreset(p));
    option.append(el('strong', p.name), el('span', `${p.detail} · ${human(p.target, 1)}`));
    return option;
  }));
}

worker.onmessage = ({ data }: MessageEvent<Reply>) => {
  if (data.type === 'ready') {
    planner.dataset.engine = 'ready';
    ready = true; generateState();
    $<HTMLButtonElement>('offline-download').disabled = offlineBusy;
    if (!showingSaved) setStatus('Choose your distance and generate a route.');
    if (!showingSaved && isDefaultDraft()) request();
  } else if (data.type === 'feed-ready') {
    if (data.id !== feedGeneration) return;
    feedsLoading = false; generateState();
    $('feed-status').textContent = `Timetable indexed: ${data.coverage}${data.versions.length ? ` · ${data.versions.join(' / ')}` : ''}`;
  } else if (data.type === 'search-progress') {
    if (data.id !== generation) return;
    if (data.more) $('more-status').textContent = `Searching additional corridors (round ${data.round} of 6)…`;
    else setStatus(withoutTarget() ? 'Searching more corridors between your selected points…'
      : `Searching more corridors for ${targetText(distance.valueAsNumber * scale())}…`);
  } else if (data.type === 'error') {
    if (data.stage === 'feeds') {
      if (data.id !== feedGeneration) return;
      feedsLoading = false; generateState();
      $('feed-status').textContent = data.message; return;
    }
    if (data.stage === 'more') {
      if (data.id !== generation) return;
      moreLoading = false; $<HTMLButtonElement>('generate-more').disabled = false;
      $('more-status').textContent = data.message; return;
    }
    if (data.stage === 'generate' && data.id !== generation) return;
    loading = false; generateState(); setStatus(data.message);
  } else if (data.id === generation) {
    if (data.type === 'more') {
      const id = active?.id;
      moreLoading = false; exhausted = data.exhausted;
      routes.push(...data.routes);
      if (!active && routes.length) { active = routes[0]; drawRoute(true); }
      else if (active) drawRoute(false);
      else drawNoRoute();
      if (active) setStatus(routeSearchStatus(routes));
      $('more-status').textContent = data.routes.length
        ? `${data.routes.length} ${data.routes.length === 1 ? 'new route' : 'new routes'} added.${exhausted ? ' Search limit reached.' : ''}`
        : routes.length ? 'No more distinct routes found within the search limit. Your existing options are unchanged.'
          : 'No routes found within the search limit. Route constraints were not relaxed.';
      if (id) Array.from($('alternatives').querySelectorAll('button'))[routes.findIndex((r) => r.id === id)]?.focus({ preventScroll: true });
      return;
    }
    loading = false; generateState();
    exhausted = data.exhausted;
    searched = true;
    routes = data.routes; active = routes[0];
    setStatus(active ? routeSearchStatus(routes)
      : `No route found ${withoutTarget() ? 'between those points' : `for ${targetText(distance.valueAsNumber * scale())}`} in the initial search. Try more corridors without changing the criteria.`);
    if (active) drawRoute(true); else drawNoRoute();
  }
};
worker.onerror = () => { loading = false; generateButton.disabled = true; setStatus('The offline route engine stopped. Reload this page to try again.'); };

planner.addEventListener('submit', (event) => { event.preventDefault(); request(); });
$('generate-more').addEventListener('click', () => {
  if (moreLoading || exhausted || showingSaved || !searched) return;
  moreLoading = true;
  $<HTMLButtonElement>('generate-more').disabled = true;
  $('more-status').textContent = 'Exploring different corridors with the same settings…';
  post({ type: 'more', id: generation });
});
for (const input of planner.querySelectorAll<HTMLInputElement>('input[name="mode"]')) input.addEventListener('change', () => {
  if (!input.checked) return;
  cancelLocationRequests();
  cancelPlacement(false);
  mode = input.value as Mode; resetResult();
  const opts = $<HTMLDetailsElement>('transit-options');
  opts.hidden = mode !== 'transit';
  if (mode === 'transit') opts.open = true;
  drawPoints();
});
$<HTMLSelectElement>('units').addEventListener('change', (event) => {
  const before = distance.valueAsNumber * scale();
  units = (event.target as HTMLSelectElement).value as typeof units;
  if (Number.isFinite(before)) distance.value = String(Number((before / scale()).toFixed(4)));
  distance.min = String(300 / scale());
  drawLegs(); drawPresets(useSlice ? 'slice' : 'city'); drawRoute(false);
});
distance.addEventListener('input', targetEdited);
anyDistance.addEventListener('change', () => {
  syncDistanceMode();
  if (withoutTarget()) {
    resetResult();
    setStatus('No total distance target. Select Generate routes to search between your points.');
  } else targetEdited();
});
for (const id of ['flat', 'surface', 'grade', 'climb', 'departure']) $(id).addEventListener('input', resetResult);
$('waypoint').addEventListener('click', () => addWaypoint(false));
$('reverse-pins').addEventListener('click', () => {
  if (mode !== 'point') return;
  cancelLocationRequests();
  cancelPlacement(false);
  const forward = legs();
  [start, finish] = [finish, start];
  waypoints.reverse();
  const backward = legs(), old = targets;
  targets = new Map();
  for (const [i, leg] of backward.entries()) {
    const target = old.get(forward[forward.length - 1 - i].key);
    if (target !== undefined) targets.set(leg.key, target);
  }
  resetResult();
  drawPoints();
  setStatus('Pins reversed. Generate again to apply hill and access rules in the new direction.');
});
$('pick-start').addEventListener('click', () => beginPlacement(start));
$('pick-finish').addEventListener('click', () => {
  if (mode !== 'outback') { beginPlacement(finish); return; }
  const last = waypoints.at(-1);
  if (last) beginPlacement(last);
  else addWaypoint(true);
});
$('pick-via').addEventListener('click', () => addWaypoint(true));
$('pin-cancel').addEventListener('click', () => cancelPlacement());
$('pin-center').addEventListener('click', () => {
  const target = rows().find((p) => p.id === adding);
  if (target && map) {
    const p = map.center(); choose(target, coords(p), p);
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && adding && !$<HTMLDialogElement>('saved-dialog').open) cancelPlacement();
});
$('fit').addEventListener('click', () => map?.fit());
$('show-amenities').addEventListener('click', (e) => {
  const target = e.currentTarget as HTMLInputElement;
  void map?.showAmenities(target.checked);
});
$('show-grade').addEventListener('change', (e) => {
  const enabled = (e.currentTarget as HTMLInputElement).checked;
  $('grade-key').hidden = !enabled;
  void map?.grades(enabled);
});
$('map-expand').addEventListener('click', (event) => {
  const toggle = event.currentTarget as HTMLButtonElement;
  const expanded = toggle.getAttribute('aria-expanded') !== 'true';
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.textContent = expanded ? 'Smaller map' : 'Larger map';
  $('map').closest('.map-pane')?.classList.toggle('map-expanded', expanded);
  map?.resize();
});
$('locate').addEventListener('click', () => useCurrentLocation(start, true));

function updateMarkerNote() {
  const count = active && markerUnit !== 'off'
    ? distanceMarks(active.samples, markerUnit === 'mi' ? MILE : 1000).length : 0;
  $('marker-note').textContent = markerUnit === 'off' ? '' : !active ? 'Markers appear when you generate a route.'
    : count ? `${count} full ${markerUnit === 'mi' ? 'mile' : 'kilometer'} ${count === 1 ? 'marker' : 'markers'} along the run.`
      : `This run is shorter than one ${markerUnit === 'mi' ? 'mile' : 'kilometer'}.`;
}
const markerSetting = $<HTMLSelectElement>('distance-markers');
try {
  const remembered = localStorage.getItem('seattle-stride-distances');
  if (remembered === 'mi' || remembered === 'km') markerUnit = remembered;
} catch { markerSetting.title = 'Marker preference will not persist in this browser.'; }
markerSetting.value = markerUnit;
map?.distanceMode(markerUnit);
updateMarkerNote();
markerSetting.addEventListener('change', () => {
  const value = markerSetting.value;
  if (value !== 'off' && value !== 'mi' && value !== 'km') return;
  markerUnit = value; map?.distanceMode(value); updateMarkerNote();
  try { localStorage.setItem('seattle-stride-distances', value); }
  catch { markerSetting.title = 'Marker preference will not persist in this browser.'; }
});

$('saved-button').addEventListener('click', () => { drawSaves(); $<HTMLDialogElement>('saved-dialog').showModal(); });
$('name-cancel').addEventListener('click', () => $<HTMLDialogElement>('name-dialog').close());
$('name-dialog').addEventListener('close', () => { saveTarget = undefined; });
$('name-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const name = $<HTMLInputElement>('save-name').value.trim(), target = saveTarget;
  if (!name || !target) { $('save-error').textContent = 'Enter a name to save this run.'; return; }
  try {
    const { route, previous } = target;
    writeSaves(previous ? saved.map((record) => record.id === previous.id ? { ...record, name } : record)
      : [{ id: crypto.randomUUID(), date: new Date().toISOString(), route, name }, ...saved].slice(0, 30));
    if ($<HTMLDialogElement>('saved-dialog').open) drawSaves();
    $<HTMLDialogElement>('name-dialog').close();
    setStatus('Saved on this device.');
  } catch (error) { $('save-error').textContent = (error as Error).message; }
});
$<HTMLInputElement>('gtfs').addEventListener('change', async (e) => {
  const files = [...((e.currentTarget as HTMLInputElement).files ?? [])];
  if (!files.length) return;
  const id = ++feedGeneration;
  feedsLoading = true;
  if (mode === 'transit') resetResult();
  else generateState();
  $('feed-status').textContent = 'Indexing the official timetable on this device…';
  try {
    const feeds = await Promise.all(files.map(async (file) => ({ name: file.name, data: await file.arrayBuffer() })));
    if (id !== feedGeneration) return;
    post({ type: 'feeds', id, feeds }, feeds.map((f) => f.data));
  } catch (error) {
    if (id !== feedGeneration) return;
    feedsLoading = false; generateState();
    $('feed-status').textContent = `Could not read the schedule: ${String(error)}`;
  }
});
const now = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()).replace(' ', 'T');
$<HTMLInputElement>('departure').value = now;
drawPoints();
generateButton.disabled = true;
try {
  const value = localStorage.getItem(storage);
  if (value) {
    const record = JSON.parse(value) as Saved[];
    if (!Array.isArray(record) || record.some((r) => !r.route?.samples?.length)) throw new Error('Saved runs are invalid.');
    saved = record; $('saved-count').textContent = String(saved.length);
  }
} catch { $('saved-count').title = 'Browser storage could not be read.'; }

const useSlice = new URLSearchParams(location.search).get('snapshot') === 'slice';
const base = new URL(useSlice ? 'slice/' : 'data/', location.href).href;
drawPresets(useSlice ? 'slice' : 'city');
if (import.meta.env.PROD && 'serviceWorker' in navigator && 'caches' in globalThis) {
  $('offline-options').hidden = false;
  $<HTMLButtonElement>('offline-download').disabled = true;
  void offlineReady(base).then((active) => {
    $('offline-remove').hidden = !active;
    if (active) $('offline-status').textContent = 'This Seattle snapshot is available offline in this browser.';
  }).catch((error: unknown) => { $('offline-status').textContent = `Offline storage unavailable: ${String(error)}`; });
  $('offline-download').addEventListener('click', async () => {
    if (!ready || !releaseInfo || offlineBusy) return;
    offlineBusy = true; $<HTMLButtonElement>('offline-download').disabled = true; $('offline-remove').hidden = true;
    const status = $('offline-status');
    status.textContent = 'Preparing offline files…';
    try {
      await downloadOffline(releaseInfo, base, workerPath, (done, total) => {
        if (!done || done === total || (done % 40) === 0) status.textContent = `Saving offline files: ${done} of ${total}.`;
      });
      status.textContent = 'Offline map and routes are ready. Reopen this page in the same browser.';
      $('offline-remove').hidden = false;
    } catch (error) { status.textContent = `Offline download did not finish: ${String(error)}`; $('offline-remove').hidden = false; }
    finally { offlineBusy = false; $<HTMLButtonElement>('offline-download').disabled = false; }
  });
  $('offline-remove').addEventListener('click', async () => {
    try {
      await clearOffline();
      $('offline-remove').hidden = true;
      $('offline-status').textContent = 'Offline map data removed. Saved runs were kept.';
    } catch (error) { $('offline-status').textContent = `Could not remove offline data: ${String(error)}`; }
  });
}
async function load() {
  try {
    const info = await manifest(base);
    releaseInfo = info;
    if (info.tiles) {
      const dataBytes = ['network.bin.gz', 'elevation.bin.gz', 'city.json.gz', 'lookup.json.gz', 'starter.json.gz']
        .reduce((n, file) => n + (info.assets[file]?.bytes ?? 0), info.tiles.bytes);
      $('offline-download').textContent = `Download for offline (~${Math.ceil(dataBytes / 1e6)} MB)`;
    }
    $('coverage').textContent = info.scope === 'representative slice' ? 'SEATTLE DEMO SLICE' : 'SEATTLE, WA';
    const overlay = !!info.assets['city.json.gz'];
    if (info.assets['starter.json.gz']) void compressed(assetUrl(base, info, 'starter.json.gz'))
      .then(async (response) => await response.json() as Candidate)
      .then((starter) => {
        if (ready || !isDefaultDraft() || !starter.samples.length) return;
        showingStarter = true; routes = [starter]; active = starter;
        drawRoute(true);
      }).catch((error: unknown) => { generateButton.title = `Example could not load; live routes are still loading (${String(error)}).`; });
    post({ type: 'load', network: assetUrl(base, info, 'network.bin.gz'), elevation: assetUrl(base, info, 'elevation.bin.gz'), overlay });
    const cityData = overlay ? compressed(assetUrl(base, info, 'city.json.gz')).then(async (r) => await r.json() as City)
      .then((city) => { post({ type: 'greenways', lines: activeGreenwayLines(city.layers.bikeFacilities) }); return city; })
      .catch((error: unknown) => {
        post({ type: 'greenways', lines: [] });
        $('coverage').textContent = 'SEATTLE · OSM ONLY';
        $('coverage').title = error instanceof Error ? error.message : String(error);
        return undefined;
      }) : undefined;
    const [context, city] = await Promise.all([
      compressed(assetUrl(base, info, info.tiles ? 'lookup.json.gz' : 'context.json.gz')).then(async (r) => await r.json() as Context),
      cityData
    ]);
    places = [...landmarks, ...context.places];
    const all = [...(city?.layers.fountains?.features ?? []), ...(city?.layers.restrooms?.features ?? []), ...context.amenities.features];
    amenities = all.flatMap((f) => {
      const p = pointCoords(f.geometry);
      return p && f.properties ? [{ point: p, name: String(f.properties.name ?? ''), kind: String(f.properties.kind), source: String(f.properties.source) }] : [];
    });
    await map?.install(info, context, base, city);
    if (active) await map?.showRoute(active);
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}
void load();
