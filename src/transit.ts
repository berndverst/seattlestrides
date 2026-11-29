import { strFromU8, unzipSync } from 'fflate';
import { Graph, meters, type Candidate, type Coord, type Request, type TransitStep } from './graph.ts';
import { generate, type Explore } from './routing.ts';
import { corridor, sameCorridor } from './distances.ts';

type Stop = { name: string; coord: Coord; code: string };
type Event = { stop: number; arr: number; dep: number; board: boolean; alight: boolean; distance?: number };
type ShapePoint = { coord: Coord; distance?: number };
type Trip = { name: string; service: Service; events: Event[]; shape?: ShapePoint[] };
type Service = { start: string; end: string; days: number; exceptions: Map<string, boolean> };
type Transfer = { min: number; blocked: boolean };
type FeedData = { name: string; data: ArrayBuffer };
export type TransitNetwork = {
  stops: Stop[]; trips: Trip[]; byStop: Map<number, [number, number][]>; transfers: Map<string, Transfer>;
  start: string; end: string; coverage: string; services: Service[]; versions: string[];
};
type Ride = { trip: number; board: number; alight: number };
type State = { time: number; steps: TransitStep[]; paths: Coord[][]; rides: Ride[] };
const zone = 'America/Los_Angeles';
const local = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const display = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' });
const localValue = (t: number) => local.format(new Date(t * 1000)).replace(' ', 'T');
const iso = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
const fromWall = (v: string) => {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/.test(v)) throw new Error('Choose a valid Seattle departure date and time.');
  const utc = Date.parse(`${v}Z`) / 1000;
  const candidates = [utc + 7 * 3600, utc + 8 * 3600].filter((n) => localValue(n).slice(0, v.length) === v);
  if (candidates.length !== 1) throw new Error('This Seattle clock time is invalid or ambiguous due to daylight saving; choose another time.');
  return candidates[0];
};
const dayAt = (t: number) => localValue(t).slice(0, 10).replaceAll('-', '');
const dayBefore = (d: string, days: number) => new Date(Date.parse(`${iso(d)}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '');
export const serviceEpoch = (d: string) => fromWall(`${iso(d)}T12:00`) - 43_200;
export const serviceActive = (s: Service, d: string) => s.exceptions.get(d) ??
  (s.start <= d && d <= s.end && !!(s.days & (1 << new Date(`${iso(d)}T12:00:00Z`).getUTCDay())));

function* csv(content: Uint8Array | undefined) {
  if (!content) return;
  const source = strFromU8(content).replace(/^\uFEFF/, '');
  let header: string[] | undefined, row: string[] = [], field = '', quoted = false;
  for (let i = 0; i <= source.length; i++) {
    const c = source[i] ?? '\n';
    if (quoted) {
      if (c === '"') {
        if (source[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += c;
    } else if (c === '"' && !field) quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && source[i + 1] === '\n') i++;
      row.push(field);
      if (row.length > 1 || row[0]) {
        if (!header) header = row;
        else {
          const record: Record<string, string> = {};
          for (let j = 0; j < header.length; j++) record[header[j]] = row[j] ?? '';
          yield record;
        }
      }
      field = ''; row = [];
    } else field += c;
  }
  if (quoted) throw new Error('GTFS contains an unfinished CSV field.');
}

function time(str: string) {
  const parts = /^(\d{1,2}):([0-5]\d):([0-5]\d)$/.exec(str);
  return parts ? +parts[1] * 3600 + +parts[2] * 60 + +parts[3] : NaN;
}
const numerical = (str: string | undefined) => str && Number.isFinite(+str) ? +str : undefined;
const finiteLocation = (p: Coord) => p.every(Number.isFinite) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;

export function parseFeeds(feeds: FeedData[]): TransitNetwork {
  const result: TransitNetwork = { stops: [], trips: [], byStop: new Map(), transfers: new Map(),
    start: '99999999', end: '00000000', coverage: '', services: [], versions: [] };
  if (feeds.length < 1 || feeds.length > 2) throw new Error('Select one or two original agency ZIP files.');
  const networks = new Set<string>();
  const activeWindows: [string, string][] = [];
  for (const feed of feeds) {
    if (feed.data.byteLength > 35_000_000) throw new Error(`${feed.name}: ZIP exceeds the 35 MB input limit.`);
    const accepted = new Set(['agency.txt', 'stops.txt', 'routes.txt', 'calendar.txt', 'calendar_dates.txt',
      'trips.txt', 'stop_times.txt', 'transfers.txt', 'frequencies.txt', 'feed_info.txt', 'shapes.txt']);
    let bytes = 0;
    const files = unzipSync(new Uint8Array(feed.data), { filter: ({ name, originalSize }) => {
      if (!accepted.has(name)) return false;
      bytes += originalSize;
      if (bytes > 220_000_000) throw new Error('Uncompressed timetable exceeds 220 MB.');
      return true;
    } });
    const agencies = [...csv(files['agency.txt'])];
    if (!agencies.length || agencies.some((a) => a.agency_timezone !== zone))
      throw new Error(`${feed.name}: missing or unsupported agency time zone.`);
    const agency = agencies.map((a) => a.agency_name).join(', ');
    if (networks.has(agency)) throw new Error('The same agency timetable was selected more than once.');
    networks.add(agency);
    const stops = new Map<string, number>();
    for (const r of csv(files['stops.txt'])) {
      const coordinate: Coord = [+r.stop_lon, +r.stop_lat];
      if ((r.location_type && r.location_type !== '0') || coordinate[0] < -122.465 || coordinate[0] > -122.185
          || coordinate[1] < 47.480 || coordinate[1] > 47.767 || !coordinate.every(Number.isFinite)) continue;
      stops.set(r.stop_id, result.stops.length);
      result.stops.push({ name: r.stop_name, coord: coordinate, code: r.stop_code || r.stop_id });
    }
    const services = new Map<string, Service>();
    const ensure = (id: string) => {
      const value = services.get(id) ?? { start: '99999999', end: '00000000', days: 0, exceptions: new Map<string, boolean>() };
      services.set(id, value);
      return value;
    };
    for (const r of csv(files['calendar.txt'])) {
      const s = ensure(r.service_id);
      s.start = r.start_date; s.end = r.end_date;
      s.days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
        .reduce((a, k, i) => a | ((r[k] === '1' ? 1 : 0) << i), 0);
    }
    for (const r of csv(files['calendar_dates.txt'])) ensure(r.service_id).exceptions.set(r.date, r.exception_type === '1');
    let agencyStart = '99999999', agencyEnd = '00000000';
    for (const s of services.values()) {
      result.services.push(s);
      const dates = [...s.exceptions].filter(([, active]) => active).map(([d]) => d).sort();
      const start = [s.start, dates[0] ?? s.start].sort()[0];
      const end = [s.end, dates.at(-1) ?? s.end].sort()[1];
      if (start < agencyStart) agencyStart = start;
      if (end > agencyEnd) agencyEnd = end;
    }
    for (const r of csv(files['feed_info.txt'])) {
      if (r.feed_start_date > agencyStart) agencyStart = r.feed_start_date;
      if (r.feed_end_date && r.feed_end_date < agencyEnd) agencyEnd = r.feed_end_date;
      if (r.feed_version) result.versions.push(`${r.feed_publisher_name || agency} ${r.feed_version}`);
    }
    if (agencyStart > agencyEnd) throw new Error(`${feed.name}: no dated service in timetable.`);
    activeWindows.push([agencyStart, agencyEnd]);
    const routes = new Map<string, string>();
    for (const r of csv(files['routes.txt'])) routes.set(r.route_id, r.route_short_name || r.route_long_name || r.route_id);
    const skipped = new Set([...csv(files['frequencies.txt'])].map((r) => r.trip_id));
    type RawTrip = { name: string; service: Service; events: (Event & { sequence: number })[]; shapeID: string };
    const scheduled = new Map<string, RawTrip>();
    for (const r of csv(files['trips.txt'])) {
      const service = services.get(r.service_id);
      if (!service || skipped.has(r.trip_id)) continue;
      scheduled.set(r.trip_id, { name: [routes.get(r.route_id), r.trip_headsign].filter(Boolean).join(' toward '),
        service, events: [], shapeID: r.shape_id });
    }
    for (const r of csv(files['stop_times.txt'])) {
      const trip = scheduled.get(r.trip_id), stop = stops.get(r.stop_id);
      if (!trip || stop === undefined) continue;
      const arr = time(r.arrival_time), dep = time(r.departure_time);
      if (!Number.isFinite(arr) || !Number.isFinite(dep) || arr > dep) continue;
      trip.events.push({ stop, arr, dep, board: !r.pickup_type || r.pickup_type === '0',
        alight: !r.drop_off_type || r.drop_off_type === '0', sequence: +r.stop_sequence, distance: numerical(r.shape_dist_traveled) });
    }
    const retained = [...scheduled.values()].filter((trip) => trip.events.length >= 2);
    const shapes = new Map<string, (ShapePoint & { sequence: number })[]>();
    for (const { shapeID } of retained) if (shapeID) shapes.set(shapeID, []);
    for (const r of csv(files['shapes.txt'])) {
      const shape = shapes.get(r.shape_id);
      if (!shape) continue;
      const coord: Coord = [+r.shape_pt_lon, +r.shape_pt_lat], sequence = +r.shape_pt_sequence;
      if (!r.shape_pt_lon || !r.shape_pt_lat || !finiteLocation(coord) || !Number.isFinite(sequence)) continue;
      shape.push({ coord, sequence, distance: numerical(r.shape_dist_traveled) });
    }
    for (const shape of shapes.values()) shape.sort((a, b) => a.sequence - b.sequence);
    for (const { name, service, events, shapeID } of retained) {
      events.sort((a, b) => a.sequence - b.sequence);
      const trip = { name, service, events, shape: shapes.get(shapeID) };
      const tripIndex = result.trips.push(trip) - 1;
      for (const [i, event] of trip.events.entries()) if (event.board && i < trip.events.length - 1) {
        const options = result.byStop.get(event.stop) ?? [];
        options.push([tripIndex, i]);
        result.byStop.set(event.stop, options);
      }
    }
    for (const r of csv(files['transfers.txt'])) {
      const a = stops.get(r.from_stop_id), b = stops.get(r.to_stop_id);
      if (a === undefined || b === undefined) continue;
      const key = `${a}:${b}`, existing = result.transfers.get(key);
      const blocked = r.transfer_type === '3' || !!(r.from_route_id || r.to_route_id || r.from_trip_id || r.to_trip_id);
      result.transfers.set(key, { min: Math.max(existing?.min ?? 0, Number(r.min_transfer_time) || 0),
        blocked: blocked || !!existing?.blocked });
    }
  }
  if (!result.trips.length) throw new Error('No scheduled Metro-area trips were found in these feeds.');
  // Require date coverage from every selected agency; never silently use an expired feed.
  result.start = activeWindows.map(([s]) => s).sort().at(-1)!;
  result.end = activeWindows.map(([, e]) => e).sort()[0];
  if (result.start > result.end) throw new Error('The selected feeds have no common coverage dates.');
  result.coverage = `${iso(result.start)} to ${iso(result.end)} (Seattle time)`;
  return result;
}

export function rideShape(trip: Trip, stops: Stop[], board: number, alight: number): Coord[] | undefined {
  const shape = trip.shape, a = trip.events[board], b = trip.events[alight];
  if (!shape || shape.length < 2 || !a || !b || board >= alight) return;
  const from = stops[a.stop].coord, to = stops[b.stop].coord;
  if (a.distance !== undefined && b.distance !== undefined && b.distance > a.distance
      && shape.every((point, i) => point.distance !== undefined && (!i || point.distance >= shape[i - 1].distance!))) {
    const low = a.distance, high = b.distance;
    const selected = shape.filter((p, i) => p.distance! >= low && p.distance! <= high
      || (p.distance! < low && shape[i + 1]?.distance! > low) || (p.distance! > high && shape[i - 1]?.distance! < high));
    if (selected.length > 1 && meters(from, selected[0].coord) < 280 && meters(to, selected.at(-1)!.coord) < 280)
      return selected.map((p) => p.coord);
  }
  // Choose ordered vertices; keep agency geometry rather than drawing a straight line between stops.
  const best = { start: -1, startMeters: Infinity, score: Infinity, range: null as [number, number] | null };
  for (const [j, { coord }] of shape.entries()) {
    const toDist = meters(coord, to);
    if (toDist < 220 && best.start >= 0 && best.startMeters + toDist < best.score) {
      best.score = best.startMeters + toDist; best.range = [best.start, j];
    }
    const fromDist = meters(coord, from);
    if (fromDist < 220 && fromDist < best.startMeters) { best.start = j; best.startMeters = fromDist; }
  }
  return best.range ? shape.slice(best.range[0], best.range[1] + 1).map(({ coord }) => coord) : undefined;
}

type Walk = { seconds: number; coordinates: Coord[] };
type StopLink = { to: number; seconds: number; coordinates?: Coord[] };
type AccessCache = { stopAccess: Map<number, ReturnType<Graph['snap']>>; neighbors: Map<number, StopLink[]> };
const caches = new WeakMap<Graph, WeakMap<TransitNetwork, AccessCache>>();

export function planTransit(graph: Graph, network: TransitNetwork | undefined, req: Request & { target: number },
                            { round = 0, previous = [], limit = 3 }: Explore = {}): Candidate[] {
  if (!network) throw new Error('Load agency GTFS ZIPs in Transit schedule before planning.');
  if (!req.departure || req.points.length < 2) throw new Error('Set a departure, transit origin, and running finish.');
  const departure = fromWall(req.departure), today = dayAt(departure);
  if (today < network.start || today > network.end) throw new Error(`No valid timetable for that date. Coverage: ${network.coverage}.`);
  const [origin, ...runPoints] = req.points;
  const { stops, trips, byStop, transfers } = network;
  let graphCache = caches.get(graph);
  if (!graphCache) { graphCache = new WeakMap(); caches.set(graph, graphCache); }
  let cache = graphCache.get(network);
  if (!cache) { cache = { stopAccess: new Map(), neighbors: new Map() }; graphCache.set(network, cache); }
  const { stopAccess, neighbors } = cache;
  const access = (i: number) => {
    if (!stopAccess.has(i)) stopAccess.set(i, graph.snap(stops[i].coord, 45));
    return stopAccess.get(i);
  };
  const horizon = departure + 3 * 3600;
  const dates = [-1, 0, 1].map((n) => dayBefore(today, n)).filter((d) => network.start <= d && d <= network.end)
    .map((d) => ({ epoch: serviceEpoch(d), date: d }));
  const active = new Map<Service, number[]>();
  const walking: Request = { mode: 'point', points: [], target: 200, legs: [], flat: false, surface: 'any' };
  const walk = (s: ReturnType<Graph['snap']>, t: ReturnType<Graph['snap']>, max: number): Walk | undefined => {
    if (!s || !t) return;
    const query = graph.attach([s, t]);
    const path = graph.search(query.nodes[0], query.nodes[1], query.extra,
      { request: walking, variant: 2 }, max * 1.65);
    if (!path) return;
    const distance = path.length + s.distance + t.distance;
    if (distance > max) return;
    return { seconds: Math.ceil(distance / 1.25), coordinates: path.nodes.map((n) => graph.coord(n, query.extra)) };
  };
  let frontier = new Map<number, State>();
  const final = new Map<number, State>();
  const earliest = [...stops.entries()].map(([i, s]) => ({ i, d: meters(s.coord, origin) }))
    .filter(({ d }) => d < 800).sort((a, b) => a.d - b.d).slice(0, 22);
  const originSnap = graph.snap(origin, 45);
  for (const { i } of earliest) {
    const walkingAccess = walk(originSnap, access(i), 1000);
    if (!walkingAccess) continue;
    frontier.set(i, { time: departure + walkingAccess.seconds + 60,
      steps: [{ text: `Walk about ${Math.max(1, Math.ceil(walkingAccess.seconds / 60))} min to ${stops[i].name} (${stops[i].code}).`, from: origin, to: stops[i].coord }],
      paths: [walkingAccess.coordinates], rides: [] });
  }
  const boarded = new Map<string, number>();
  for (let round = 0; round < 3 && frontier.size; round++) {
    const arrivals = new Map<number, State>();
    for (const [stop, state] of [...frontier].sort((a, b) => a[1].time - b[1].time)) {
      for (const [ti, si] of byStop.get(stop) ?? []) {
        const trip = trips[ti], event = trip.events[si];
        let epochs = active.get(trip.service);
        if (!epochs) {
          epochs = dates.filter(({ date }) => serviceActive(trip.service, date)).map(({ epoch }) => epoch);
          active.set(trip.service, epochs);
        }
        for (const epoch of epochs) {
          const depart = epoch + event.dep;
          if (depart < state.time || depart > horizon || depart - state.time > 70 * 60) continue;
          const mark = `${ti}:${epoch}`, already = boarded.get(mark);
          if (already !== undefined && already <= si) continue;
          boarded.set(mark, si);
          for (let j = si + 1; j < trip.events.length; j++) {
            const next = trip.events[j];
            const arrival = epoch + next.arr;
            if (!next.alight || arrival < depart || arrival > horizon ||
                (arrivals.get(next.stop)?.time ?? Infinity) <= arrival ||
                (final.get(next.stop)?.time ?? Infinity) <= arrival) continue;
            arrivals.set(next.stop, { time: arrival, paths: state.paths, rides: [...state.rides, { trip: ti, board: si, alight: j }], steps: [...state.steps, {
              text: `${display.format(depart * 1000)}: Take ${trip.name} from ${stops[stop].name} to ${stops[next.stop].name}; arrive ${display.format(arrival * 1000)}.`,
              from: stops[stop].coord, to: stops[next.stop].coord
            }] });
          }
        }
      }
    }
    for (const [i, state] of arrivals) final.set(i, state);
    frontier = new Map();
    if (round === 2) break;
    for (const [i, state] of [...arrivals].sort((a, b) => a[1].time - b[1].time).slice(0, 130)) {
      const s = stops[i];
      let links = neighbors.get(i);
      if (!links) {
        links = [];
        const rule = transfers.get(`${i}:${i}`);
        if (!rule?.blocked) links.push({ to: i, seconds: Math.max(120, rule?.min ?? 0) });
        const near = [...stops.entries()].flatMap(([j, t]) => {
          const dist = meters(s.coord, t.coord);
          return i !== j && dist <= 200 ? [{ j, dist }] : [];
        }).sort((a, b) => a.dist - b.dist).slice(0, 5);
        for (const { j } of near) {
          const rule = transfers.get(`${i}:${j}`);
          if (rule?.blocked) continue;
          const w = walk(access(i), access(j), 280);
          if (w) links.push({ to: j, seconds: Math.max(120 + w.seconds, rule?.min ?? 0), coordinates: w.coordinates });
        }
        neighbors.set(i, links);
      }
      for (const link of links) {
        const arrival = state.time + link.seconds;
        if ((frontier.get(link.to)?.time ?? Infinity) <= arrival) continue;
        frontier.set(link.to, { time: arrival, paths: link.coordinates ? [...state.paths, link.coordinates] : state.paths, rides: state.rides,
          steps: [...state.steps, { text: link.coordinates ? `Walk to transfer at ${stops[link.to].name} (${stops[link.to].code}).`
            : `Transfer at ${s.name}; allow ${Math.ceil(link.seconds / 60)} min.`, from: s.coord, to: stops[link.to].coord }] });
      }
    }
  }
  const finish = runPoints.at(-1)!;
  const candidates = [...final].flatMap(([stop, state]) => {
    const point = stops[stop].coord;
    if (meters(point, origin) < 400 || meters(point, finish) < 150 || !access(stop)) return [];
    const chord = meters(point, runPoints[0]) + runPoints.slice(1).reduce((d, p, i) => d + meters(p, runPoints[i]), 0);
    const rank = Math.abs(req.target - chord * 1.24) / req.target + (state.time - departure) / 12600;
    return [{ stop, state, rank }];
  }).sort((a, b) => a.rank - b.rank);
  const sampled = previous.map((r) => r.snaps[0].point);
  const prior = previous.map(corridor);
  const results: { route: Candidate; rank: number }[] = [];
  const stage = round > 0 && !previous.length ? candidates.slice(round * 5) : candidates;
  for (const { stop, state } of stage) {
    const p = stops[stop].coord, s = stops[stop];
    if (sampled.some((q) => meters(p, q) < 350)) continue;
    if (sampled.length >= previous.length + 7) break;
    sampled.push(p);
    const route = generate(graph, { ...req, mode: 'point', points: [p, ...runPoints] }, { limit: 1, round })[0];
    if (!route || route.target === null || route.snaps[0].distance > 45) continue;
    const shape = corridor(route);
    if (prior.some((earlier) => sameCorridor(earlier, shape))) continue;
    const steps = [...state.steps, { text: `Start the run on the mapped path near ${s.name} (${s.code}).`, to: route.snaps[0].point }];
    const ridePaths = state.rides.flatMap((ride) => {
      const shape = rideShape(trips[ride.trip], stops, ride.board, ride.alight);
      return shape ? [shape] : [];
    });
    results.push({ route: { ...route, transit: { steps, coverage: network.coverage, walkPaths: state.paths, ridePaths } },
      rank: Math.abs(route.delta) / req.target + (state.time - departure) / 18000 });
  }
  const chosen: Candidate[] = [];
  for (const { route } of results.sort((a, b) => Number(b.route.within) - Number(a.route.within) || a.rank - b.rank)) {
    if (chosen.length >= limit) break;
    const shape = corridor(route);
    if (chosen.some((r) => sameCorridor(corridor(r), shape))) continue;
    const i = chosen.length + previous.length;
    chosen.push({ ...route, id: `transit-${i + 1}`, label: i ? 'Alternate run start' : 'Transit + run' });
  }
  return chosen;
}
