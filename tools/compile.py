import argparse
import gzip
import hashlib
import json
import math
from pathlib import Path
import re
import struct
import time

import numpy as np
import osmium
import rasterio
from rasterio.warp import transform
from rasterio.windows import Window
from shapely import contains_xy, prepare
from shapely.geometry import LineString, box, shape
from shapely.ops import unary_union


# Integer WGS84 positions; approximate local metric is only used for DEM sampling.
SCALE = 1_000_000
BOUNDS = (-122.465, 47.480, -122.185, 47.767)
SLICE = (-122.367, 47.624, -122.280, 47.701)
CORRIDORS = ('Burke-Gilman', 'Interurban Trail', 'Lake Washington Loop',
             'Mountains to Sound', 'I-90 Trail', 'Chief Sealth Trail',
             'Green River Trail', 'Elliott Bay Trail', 'Alki Trail',
             'Cross Kirkland Corridor', 'Eastrail', 'I-90 Bicycle Trail')
CLASSES = ('trail', 'shared path', 'sidewalk', 'local street', 'arterial', 'stairs')
SURFACES = ('unknown', 'paved', 'unpaved')
NODATA = -32768
BLOCKED = {'private', 'no', 'customers', 'use_sidepath', 'permit', 'delivery', 'agricultural', 'forestry'}
ALLOW = {'yes', 'designated', 'permissive', 'official'}
HARD_SKIP = {'motorway', 'motorway_link', 'trunk', 'trunk_link', 'raceway', 'construction',
             'proposed', 'abandoned', 'busway', 'bus_guideway', 'road', 'escape'}
ROADWAYS = {'primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'service', 'living_street'}
NUMBERED_HIGHWAY = re.compile(r'(?:^|[;,])\s*(?:I|US|WA|SR)\s*-?\s*\d+\b', re.IGNORECASE)


def access(t):
    return (t.get('foot') not in BLOCKED and t.get('access') != 'private'
            and (t.get('foot') in ALLOW or t.get('access') not in BLOCKED)
            and not any(t.get(key) for key in ('foot:conditional', 'access:conditional', 'foot:forward:conditional',
                                               'foot:backward:conditional', 'disused:highway', 'abandoned:highway',
                                               'construction:highway', 'proposed:highway'))
            and t.get('temporary:access') not in BLOCKED and t.get('temporary:foot') not in BLOCKED
            and t.get('locked') != 'yes' and t.get('disused') != 'yes')


def classification(t):
    road, sidewalk = t.get('highway', ''), t.get('sidewalk', '')
    if not road or road in HARD_SKIP or road.endswith('_link') or not access(t):
        return None
    if t.get('motorroad') == 'yes' or (road in ROADWAYS and (
        t.get('expressway') == 'yes' or NUMBERED_HIGHWAY.search(t.get('ref', ''))
    )):
        return None
    explicit_sidewalk = sidewalk in {'yes', 'both', 'left', 'right'} or any(
        t.get(f'sidewalk:{side}') == 'yes' for side in ('left', 'right', 'both'))
    if road in {'cycleway', 'bridleway'} and t.get('foot') not in ALLOW:
        return None
    if road in {'tertiary', 'primary', 'secondary'}:
        if not explicit_sidewalk and t.get('foot') not in ALLOW:
            return None
        kind = 4
    elif road in {'living_street', 'residential', 'unclassified', 'service'}:
        if t.get('service') in {'emergency_access', 'driveway', 'drive-through', 'parking_aisle'} and t.get('foot') not in ALLOW:
            return None
        kind = 3
    elif road == 'steps':
        kind = 5
    elif road == 'cycleway' or (road in {'path', 'footway'} and t.get('bicycle') in ALLOW):
        kind = 1
    elif road == 'pedestrian' or (road == 'footway' and t.get('footway') in {'sidewalk', 'crossing'}):
        kind = 2
    elif road in {'footway', 'path', 'track', 'bridleway'}:
        kind = 0
    else:
        return None
    if kind in {3, 4} and sidewalk == 'separate' and not explicit_sidewalk and t.get('foot') not in ALLOW:
        return None
    surface = t.get('surface', '')
    if surface in {'paved', 'asphalt', 'concrete', 'concrete:plates', 'concrete:lanes', 'paving_stones',
                   'sett', 'cobblestone', 'chipseal', 'wood', 'metal', 'bricks'}:
        surface = 1
    elif surface in {'unpaved', 'gravel', 'fine_gravel', 'ground', 'dirt', 'earth', 'sand', 'grass',
                     'compacted', 'mud', 'rock', 'pebblestone', 'woodchips'}:
        surface = 2
    else:
        surface = 0
    deck = ((t.get('bridge') not in {None, 'no'}) or (t.get('tunnel') not in {None, 'no', 'building_passage'})
            or t.get('covered') == 'yes' or t.get('indoor') == 'yes' or t.get('location') == 'underground')
    direction = {'yes': 1, '1': 1, 'true': 1, '-1': 2}.get(t.get('oneway:foot'), 3)
    if t.get('foot:forward') in BLOCKED:
        direction &= 2
    if t.get('foot:backward') in BLOCKED:
        direction &= 1
    return (kind, surface, deck, direction) if direction else None


def feature(geom, props):
    return {'type': 'Feature', 'geometry': geom, 'properties': props}


def point_feature(p, **props):
    return feature({'type': 'Point', 'coordinates': [p[0] / SCALE, p[1] / SCALE]}, props)


def collection(features):
    return {'type': 'FeatureCollection', 'features': features}


def normalized_name(text):
    return re.sub(r'[^a-z0-9]', '', text.casefold())


CORRIDOR_KEYS = tuple(normalized_name(name) for name in CORRIDORS)


def has_corridor_name(tags):
    for tag in ('name', 'official_name', 'alt_name'):
        value = tags.get(tag)
        if value:
            name = normalized_name(value)
            if any(key in name for key in CORRIDOR_KEYS):
                return True
    return False


class CorridorRelations(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.relations = {}

    def relation(self, relation):
        if relation.tags.get('type') in {'route', 'superroute'}:
            is_corridor = has_corridor_name(relation.tags)
            route = relation.tags.get('route')
            if is_corridor or route in {'bicycle', 'hiking', 'foot', 'mtb'}:
                self.relations[relation.id] = (is_corridor, [(m.type, m.ref) for m in relation.members])

    def members(self):
        seen, ways = set(), set()

        def visit(rel_id):
            if rel_id in seen or rel_id not in self.relations:
                return
            seen.add(rel_id)
            for kind, ref in self.relations[rel_id][1]:
                if kind == 'w':
                    ways.add(ref)
                elif kind == 'r':
                    visit(ref)

        for rel_id, (corridor, _) in self.relations.items():
            if corridor:
                visit(rel_id)
        return ways


class CorridorGeometry(osmium.SimpleHandler):
    def __init__(self, nodes, members):
        super().__init__()
        self.nodes = nodes
        self.members = members
        self.segments = []

    def way(self, way):
        if way.tags.get('highway') not in {'path', 'footway', 'cycleway', 'track', 'bridleway', 'pedestrian'}:
            return
        if way.id not in self.members and not has_corridor_name(way.tags):
            return
        classified = classification(way.tags)
        if not classified or classified[0] not in {0, 1, 2}:
            return
        part = []
        for node in way.nodes:
            rec = self.nodes.get(node.ref)
            if rec and rec[1]:
                part.append((rec[0][0] / SCALE, rec[0][1] / SCALE))
            else:
                self.add(part)
                part = []
        self.add(part)

    def add(self, part):
        if len(set(part)) > 1:
            self.segments.append(LineString(part))


class Nodes(osmium.SimpleHandler):
    def __init__(self, bounds):
        super().__init__()
        self.bounds = bounds
        self.coords = {}
        self.amenities = []
        self.places = []

    def node(self, n):
        x, y = n.location.lon, n.location.lat
        w, s, e, north = self.bounds
        if not (w <= x <= e and s <= y <= north):
            return
        t = n.tags
        barrier = t.get('barrier')
        passable = access(t) and (barrier not in {'wall', 'fence', 'gate', 'lift_gate', 'swing_gate',
                                                  'chain', 'guard_rail', 'block', 'turnstile', 'hampshire_gate'}
                                  or t.get('foot') in ALLOW or t.get('access') in ALLOW)
        p = round(x * SCALE), round(y * SCALE)
        self.coords[n.id] = (p, passable)
        amenity = t.get('amenity')
        if amenity in {'toilets', 'drinking_water'} and access(t):
            self.amenities.append(point_feature(p, kind=amenity, name=t.get('name', ''), source='OpenStreetMap'))
        if t.get('name') and (t.get('place') in {'neighbourhood', 'suburb', 'quarter', 'town', 'city'}
                              or t.get('leisure') == 'park' or t.get('tourism') == 'viewpoint'
                              or t.get('information') == 'trailhead' or t.get('public_transport') == 'station'):
            self.places.append([t['name'], x, y])


class Ways(osmium.SimpleHandler):
    def __init__(self, nodes, zone):
        super().__init__()
        self.nodes = nodes
        self.zone = zone
        self.node_ids = {}
        self.points = []
        self.edges = []
        self.map = []
        self.places = []
        self.names = set()

    def add_node(self, p, osm_id=None):
        if osm_id is not None and osm_id in self.node_ids:
            return self.node_ids[osm_id]
        index = len(self.points)
        self.points.append(p)
        if osm_id is not None:
            self.node_ids[osm_id] = index
        return index

    def add_edge(self, a, b, pa, pb, flags):
        dx = (pb[0] - pa[0]) * .075
        dy = (pb[1] - pa[1]) * .1112
        count = max(1, math.ceil(math.hypot(dx, dy) / 18))
        prev = a
        for i in range(1, count):
            pt = (round(pa[0] + (pb[0] - pa[0]) * i / count),
                  round(pa[1] + (pb[1] - pa[1]) * i / count))
            nxt = self.add_node(pt)
            self.edges.append((prev, nxt, flags))
            prev = nxt
        self.edges.append((prev, b, flags))

    def way(self, w):
        t = w.tags
        kind = classification(t)
        park = t.get('leisure') in {'park', 'nature_reserve', 'recreation_ground'} or t.get('landuse') == 'recreation_ground'
        water = t.get('natural') == 'water' or t.get('waterway') in {'riverbank', 'dock'}
        if kind is None and not park and not water:
            return
        refs = [n.ref for n in w.nodes]
        nodes = [self.nodes.get(i) for i in refs]
        if not any(nodes):
            return
        name = t.get('name', '')
        if (park or water) and len(nodes) > 3 and refs[0] == refs[-1] and all(nodes):
            coordinates = [[p[0] / SCALE, p[1] / SCALE] for p, _ in nodes]
            self.map.append(feature({'type': 'Polygon', 'coordinates': [coordinates]},
                                    {'kind': 'park' if park else 'water', 'name': name}))
            if name and park:
                marker = shape(self.map[-1]['geometry']).representative_point()
                self.places.append([name, marker.x, marker.y])
        if kind is None or t.get('area') == 'yes':
            return
        category, surface, uncertain, direction = kind
        flags = category | (surface << 3) | (int(uncertain) << 5) | (direction << 6)
        # Connect only shared OSM node IDs or explicit points along the same OSM segment.
        mapped = []
        present = np.asarray([n[0] if n else (0, 0) for n in nodes], dtype='float64') / SCALE
        on_zone = contains_xy(self.zone, present[:, 0], present[:, 1])
        for i in range(len(refs) - 1):
            n, m = nodes[i:i + 2]
            if (not n or not m or not n[1] or not m[1] or n[0] == m[0]
                    or not (on_zone[i] and on_zone[i + 1])):
                if len(mapped) > 1:
                    self.map_line(mapped, category, name)
                mapped = []
                continue
            a, b = self.add_node(n[0], refs[i]), self.add_node(m[0], refs[i + 1])
            self.add_edge(a, b, n[0], m[0], flags)
            if not mapped:
                mapped.append(present[i].tolist())
            mapped.append(present[i + 1].tolist())
        if len(mapped) > 1:
            self.map_line(mapped, category, name)

    def map_line(self, coords, kind, name):
        simplified = LineString(coords).simplify(.000025).coords
        self.map.append(feature({'type': 'LineString', 'coordinates': list(simplified)},
                                {'kind': CLASSES[kind], 'name': name if kind != 2 else ''}))
        if name and name not in self.names:
            self.names.add(name)
            self.places.append([name, *coords[len(coords) // 2]])


def sample(points, rasters):
    result = np.full(len(points), NODATA, dtype='<i2')
    lon, lat = np.asarray(points, dtype='float64').T / SCALE
    usage = []
    for path in rasters:
        with rasterio.open(path) as src:
            valid = np.flatnonzero(result == NODATA)
            if not len(valid):
                break
            x, y = transform('EPSG:4326', src.crs, lon[valid].tolist(), lat[valid].tolist())
            col, row = (~src.transform) * (np.array(x), np.array(y))
            col, row = np.floor(col).astype(int), np.floor(row).astype(int)
            ok = (col >= 0) & (col < src.width) & (row >= 0) & (row < src.height)
            if not ok.any():
                continue
            col, row, valid = col[ok], row[ok], valid[ok]
            left, top = int(col.min()), int(row.min())
            z = src.read(1, window=Window(left, top, int(col.max()) - left + 1, int(row.max()) - top + 1),
                         masked=True)[row - top, col - left]
            good = ~np.ma.getmaskarray(z) & np.isfinite(z.data) & (np.abs(z.data) < 2000)
            result[valid[good]] = np.rint(z.data[good] * 10).astype('<i2')
            usage.append({'file': Path(src.name).name, 'points': int(good.sum()), 'crs': str(src.crs),
                          'pixelSize': list(src.res), 'sha256': file_sha(Path(path))})
    return result, usage


def main():
    parser = argparse.ArgumentParser(description='Build static Seattle pedestrian snapshots from public sources.')
    parser.add_argument('--osm', type=Path, required=True)
    parser.add_argument('--boundary', type=Path)
    parser.add_argument('--dem', action='append', required=True, help='Highest-resolution raster first; fallback last')
    parser.add_argument('--overlay', type=Path)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--slice', action='store_true')
    args = parser.parse_args()
    if not args.slice and args.boundary is None:
        parser.error('city coverage requires the Seattle boundary GeoJSON')
    started = time.monotonic()
    bounds = SLICE if args.slice else BOUNDS
    zone = box(*bounds)
    if not args.slice:
        city = json.loads(args.boundary.read_text(encoding='utf-8-sig'))
        if not city.get('features') or any(f['geometry']['type'] not in {'Polygon', 'MultiPolygon'} for f in city['features']):
            raise ValueError('Boundary must contain actual Seattle polygons, not boundary lines')
        zone = unary_union([shape(f['geometry']).buffer(0) for f in city['features']])
        # Modest fringe for entry streets and regional connections; no geometric topology inference.
        zone = zone.buffer(.004).intersection(box(*bounds))
    nodes = Nodes(bounds)
    nodes.apply_file(str(args.osm))
    print(f'{len(nodes.coords):,} source nodes in envelope', flush=True)
    corridor_count = 0
    if not args.slice:
        relations = CorridorRelations()
        relations.apply_file(str(args.osm))
        corridors = CorridorGeometry(nodes.coords, relations.members())
        corridors.apply_file(str(args.osm))
        corridor_count = len(corridors.segments)
        print(f'{corridor_count:,} verified named or relation-member trail portions', flush=True)
        if corridor_count:
            # The buffer controls eligibility only; routes still connect exclusively at shared OSM nodes.
            zone = zone.union(unary_union(corridors.segments).buffer(.0019)).intersection(box(*bounds))
    prepare(zone)
    ways = Ways(nodes.coords, zone)
    ways.apply_file(str(args.osm))
    if not ways.edges:
        raise ValueError('No legal links in input bounds')
    print(f'{len(ways.points):,} graph positions, {len(ways.edges):,} segments', flush=True)
    z, usage = sample(ways.points, args.dem)
    points = np.array(ways.points, dtype='<i4')
    edge = np.array(ways.edges, dtype='<u4')
    args.out.mkdir(parents=True, exist_ok=True)
    stats = {'scope': 'representative slice' if args.slice else 'Seattle and nearby connections',
             'bounds': bounds, 'osm': args.osm.name, 'osmSha256': file_sha(args.osm),
             'nodes': len(points), 'edges': len(edge), 'elevation': usage,
             'corridorPortions': corridor_count,
             'missingElevation': int(np.sum(z == NODATA)),
             'uncertainDeckEdges': int(np.sum((edge[:, 2] & 32) != 0)), 'assets': {}}

    def write(name, data, compress=True):
        raw = gzip.compress(data, compresslevel=8, mtime=0) if compress else data
        (args.out / name).write_bytes(raw)
        stats['assets'][name] = {'bytes': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()}

    def encode(data):
        return json.dumps(data, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()

    write('network.bin.gz', struct.pack('<4sII', b'STR1', len(points), len(edge))
          + points.tobytes() + edge.tobytes())
    write('elevation.bin.gz', z.tobytes())
    write('context.json.gz', encode({'map': collection(ways.map), 'amenities': collection(nodes.amenities),
                                    'places': sorted({tuple(p) for p in nodes.places + ways.places})}))
    if args.overlay:
        city_layers = json.loads(args.overlay.read_text(encoding='utf-8'))
        write('city.json.gz', encode(city_layers))
        stats['layers'] = {key: v.get('publishedCount', 'inventoried only') for key, v in city_layers['sources'].items()}
        stats['unavailable'] = sorted(city_layers['unavailable'])
    if args.boundary:
        stats['boundarySha256'] = file_sha(args.boundary)
    (args.out / 'manifest.json').write_bytes(json.dumps(stats, indent=2).encode() + b'\n')
    print(json.dumps({**stats, 'compileSeconds': round(time.monotonic() - started, 2)}, indent=2))


def file_sha(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


if __name__ == '__main__':
    main()
