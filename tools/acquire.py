import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import json
from pathlib import Path
import shutil
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

from compile import BOUNDS, file_sha


GEOFABRIK = 'https://download.geofabrik.de/north-america/us/washington/'
BOUNDARY = ('https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/'
            'Places_CouSub_ConCity_SubMCD/MapServer/4/query?' +
            urlencode({'where': "GEOID='5363000'", 'outFields': 'NAME,GEOID', 'outSR': 4326, 'f': 'geojson'}))
FALLBACK = 'https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/13/TIFF/current/n48w123/USGS_13_n48w123.tif'
TNM = 'https://tnmaccess.nationalmap.gov/api/v1/products?' + urlencode({
    'datasets': 'Digital Elevation Model (DEM) 1 meter',
    'bbox': ','.join(map(str, BOUNDS)), 'max': 100, 'outputFormat': 'JSON',
})


def request(url):
    return urlopen(Request(url, headers={'User-Agent': 'SeattleStride snapshot builder'}), timeout=90)


def filename(url):
    return Path(urlsplit(url).path).name


def download(local, url, expected):
    if local.is_file():
        present = file_sha(local)
        if expected is None or present == expected:
            print(f'Cached {local.name}: {present}', flush=True)
            return
        raise ValueError(f'Checksum mismatch for cached {local}; move it out of the selected cache to reacquire.')
    temporary = local.with_suffix(local.suffix + '.part')
    try:
        with request(url) as remote, temporary.open('wb') as sink:
            shutil.copyfileobj(remote, sink, length=1024 * 1024)
        current = file_sha(temporary)
        if expected and current != expected:
            raise ValueError(f'Published bytes changed for {url}: expected {expected}, got {current}')
        temporary.replace(local)
        print(f'Fetched {local.name}: {current}', flush=True)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description='Acquire Seattle open-data snapshots with optional checksum locks.')
    parser.add_argument('--cache', type=Path, default=Path('.data-cache'))
    pin = parser.add_mutually_exclusive_group(required=True)
    pin.add_argument('--manifest', type=Path, help='Use exact raw inputs referred to by this saved snapshot manifest.')
    pin.add_argument('--osm-date', help='Refresh to the Geofabrik Washington archive in YYMMDD format.')
    args = parser.parse_args()
    if args.osm_date:
        parsed = datetime.strptime(args.osm_date, '%y%m%d')
        if parsed.strftime('%y%m%d') != args.osm_date:
            parser.error('--osm-date must be YYMMDD')
    locked = json.loads(args.manifest.read_text(encoding='utf-8')) if args.manifest else None
    with request(TNM) as response:
        products = json.load(response)
    urls = {filename(product['downloadURL']): product['downloadURL'] for product in products['items']}
    urls[filename(FALLBACK)] = FALLBACK
    elevation = {record['file']: record.get('sha256') for record in locked['elevation']} if locked else {
        name: None for name in sorted(urls) if name != filename(FALLBACK)
    } | {filename(FALLBACK): None}
    for name in elevation:
        if name not in urls:
            raise ValueError(f'Pinned DEM {name} is no longer listed by the National Map. Use the saved original tile.')
    osm_name = Path(locked['osm']).name if locked else f'washington-{args.osm_date}.osm.pbf'
    if not osm_name.startswith('washington-') or not osm_name.endswith('.osm.pbf'):
        raise ValueError('This helper only downloads named Geofabrik Washington snapshots.')
    args.cache.mkdir(parents=True, exist_ok=True)
    jobs = [(args.cache / osm_name, GEOFABRIK + osm_name, locked.get('osmSha256') if locked else None)]
    if not locked or locked.get('boundarySha256'):
        jobs.append((args.cache / 'seattle.geojson', BOUNDARY, locked.get('boundarySha256') if locked else None))
    for name, digest in elevation.items():
        jobs.append((args.cache / name, urls[name], digest))
    with ThreadPoolExecutor(max_workers=5) as pool:
        futures = [pool.submit(download, *job) for job in jobs]
        for future in futures:
            future.result()
    inputs = {'osm': osm_name, 'elevation': list(elevation),
              'sources': {local.name: {'url': url, 'sha256': file_sha(local)} for local, url, _ in jobs}}
    (args.cache / 'inputs.json').write_text(json.dumps(inputs, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
