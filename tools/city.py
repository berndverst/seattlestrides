import argparse
from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
import json
from pathlib import Path
from urllib.parse import urlencode
from urllib.error import HTTPError
from urllib.request import urlopen

from shapely.geometry import box, mapping, shape

from compile import BOUNDS, collection, feature


ORG = 'https://services.arcgis.com/ZOyb2t4B0UYuYNYH/arcgis/rest/services/'
LAYERS = {
    'restrooms': ('e3304497b6844247a3159b454c3875bf', ORG + 'Parks_Restrooms/FeatureServer/0'),
    'fountains': ('703a15f2fd924cb4beab92b0c28d7c07', ORG + 'Drinking_Fountain/FeatureServer/0'),
    'parks': ('9baab63b52df417a9b2a168e3f288b1b', ORG + 'Park_Boundaries/FeatureServer/2'),
    'parkTrails': ('f0fc3db2a9db4a8bb9d220a0c9a1871b', ORG + 'SPR_Trails_1/FeatureServer/1'),
    'multiUseTrails': ('bf36bd11b499489d8cc1d491b72eb712', ORG + 'SDOT_Bike_Facilities/FeatureServer/1'),
    'bikeFacilities': ('bf36bd11b499489d8cc1d491b72eb712', ORG + 'SDOT_Bike_Facilities/FeatureServer/2'),
    'water': ('2a4c8808713946d8ac22e9b7b27b284f',
              'https://services.arcgis.com/Ej0PsM5Aw677QF1W/arcgis/rest/services/WTRBDY_AREA_485/FeatureServer/0'),
}
CHECKS = {
    'sidewalks': ('20abc2269f6f4283a53cf31b93de718f', ORG + 'Sidewalks_CDL/FeatureServer/0'),
    'crosswalks': ('53635945962e42b9a1f4473557176861', ORG + 'Marked_Crosswalks_CDL/FeatureServer/0'),
    'stairs': ('5dcd34dcd042430f9b134b8e2854d149', ORG + 'Stairways_CDL/FeatureServer/0'),
    'streetNetwork': ('783fd63545304bdf9d3c5f2065751614', ORG + 'Street_Network_Database_SND/FeatureServer/0'),
}
NAMES = ('name', 'common_name', 'commonname', 'parkname', 'park_name', 'pma_name', 'location', 'label', 'trail_name',
         'trl_name', 'feature_name', 'wat_name', 'water_name', 'gnis_name')


def fetch(url, **query):
    target = f'{url}?{urlencode(query)}'
    try:
        with urlopen(target, timeout=45) as r:
            result = json.load(r)
    except HTTPError as e:
        raise ValueError(f'{url}: HTTP {e.code} ({", ".join(query)})') from e
    if 'error' in result:
        raise ValueError(f'{url}: {result["error"]}')
    return result


def snapshot(entry):
    kind, (item, url) = entry
    metadata = fetch(f'https://www.arcgis.com/sharing/rest/content/items/{item}', f='json')
    service = fetch(url, f='pjson')
    envelope = ','.join(map(str, BOUNDS))
    ids = fetch(url + '/query', where='1=1', returnIdsOnly='true', f='json', inSR=4326,
                geometry=envelope, geometryType='esriGeometryEnvelope')['objectIds']
    if not ids:
        raise ValueError(f'No {kind} features returned')
    info = {'title': metadata.get('title'), 'url': url, 'item': item, 'modified': metadata['modified'],
            'licenseInfo': metadata.get('licenseInfo'), 'sourceCount': len(ids)}
    if kind in CHECKS:
        return kind, None, info
    polygon = box(*BOUNDS)
    features = []
    facility_fields = {'facilitytype', 'facility_type', 'fac_type', 'facility', 'category'}
    fields = [f['name'] for f in service['fields'] if f['name'].lower() in {*NAMES, *facility_fields, 'current_status'}]
    ids.sort()
    for i in range(0, len(ids), 90):
        data = fetch(url + '/query', objectIds=','.join(map(str, ids[i:i + 90])),
                     outFields=','.join(fields) or '*', outSR=4326, f='geojson')
        if data.get('properties', {}).get('exceededTransferLimit'):
            raise ValueError(f'Truncated batch: {kind}')
        for f in data['features']:
            if not f['geometry']:
                continue
            geom = shape(f['geometry'])
            if not geom.is_valid:
                geom = geom.buffer(0)
            geom = geom.intersection(polygon).simplify(.000035)
            if geom.is_empty or geom.geom_type == 'GeometryCollection':
                continue
            attrs = {k.lower(): str(v).strip() for k, v in f['properties'].items() if v}
            name = next((attrs[k] for k in NAMES if k in attrs), '')
            facility = next((attrs[k] for k in ('facilitytype', 'facility_type', 'fac_type', 'facility', 'category') if k in attrs), '')
            status = attrs.get('current_status', '')
            subtype = 'greenway' if kind == 'bikeFacilities' and facility == 'BKF-NGW' and status == 'INSVC' else kind
            features.append(feature(mapping(geom), {
                'kind': {'restrooms': 'toilets', 'fountains': 'drinking_water'}.get(kind, subtype),
                'name': name, 'facility': facility, 'status': status,
                'source': 'King County GIS' if kind == 'water' else 'City of Seattle',
            }))
    info['publishedCount'] = len(features)
    if kind == 'bikeFacilities':
        info['activeGreenways'] = sum(f['properties']['kind'] == 'greenway' for f in features)
    return kind, collection(features), info


def main():
    parser = argparse.ArgumentParser(description='Snapshot Seattle GIS reference layers separately from OSM.')
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--attach', type=Path, help='Add already-downloaded reference layers to a compiled static snapshot')
    parser.add_argument('--cached', action='store_true', help='Use the existing --out snapshot without refreshing')
    parser.add_argument('--only', action='append', choices=sorted(LAYERS | CHECKS), help='Refresh only these layers into an existing snapshot')
    args = parser.parse_args()
    if not args.cached:
        result = json.loads(args.out.read_text(encoding='utf-8')) if args.only else {'layers': {}, 'sources': {}, 'unavailable': {}}
        all_layers = LAYERS | CHECKS
        selected = {name: all_layers[name] for name in args.only} if args.only else all_layers
        with ThreadPoolExecutor(max_workers=6) as pool:
            futures = {kind: pool.submit(snapshot, (kind, entry)) for kind, entry in selected.items()}
            for kind, work in futures.items():
                try:
                    key, layer, info = work.result()
                except (OSError, ValueError, KeyError) as e:
                    result['unavailable'][kind] = str(e)
                    print(f'{kind}: unavailable - {e}', flush=True)
                    continue
                result['unavailable'].pop(kind, None)
                result['sources'][key] = info
                if layer:
                    result['layers'][key] = layer
                print(f'{kind}: {info["sourceCount"]} source features', flush=True)
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(result, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    if args.attach:
        raw = gzip.compress(args.out.read_bytes(), compresslevel=8, mtime=0)
        data = json.loads(args.out.read_text(encoding='utf-8'))
        filename = 'city.json.gz'
        (args.attach / filename).write_bytes(raw)
        manifest_path = args.attach / 'manifest.json'
        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
        manifest['assets'][filename] = {'bytes': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()}
        manifest['layers'] = {key: v.get('publishedCount', 'inventoried only') for key, v in data['sources'].items()}
        manifest['unavailable'] = sorted(data['unavailable'])
        manifest_path.write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
