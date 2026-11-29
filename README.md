# Seattle Stride

Seattle Stride is a static, local-first running route planner. The browser serves the WebGL map and runs the pedestrian routing engine in a Web Worker; a runtime routing, geocoding, or tile service is not required.

## Run and publish

Use Node.js 24 and run `npm ci`, then `npm run dev`. The built app from `npm run build` is in `dist`. `npm run preview` serves it locally. Relative asset URLs support GitHub Pages project subpaths and custom domains. The supplied Pages workflow deploys `main` when **GitHub Actions** is the publishing source in repository settings. Nothing is published by a local build.

The configured Pages domain is `run.bernd.dev`. Its DNS record is a DNS-only `CNAME` from `run` to `berndverst.github.io` (no repository suffix). Actions-based Pages reads the custom domain from repository settings, not a `CNAME` file. After DNS resolves and GitHub issues a certificate, enable **Enforce HTTPS** in Pages settings if it isn't already enabled.

The app loads the Seattle snapshot by default; `?snapshot=slice` selects the benchmark slice. Press **Start**, **Finish**, or **+ Waypoint** on the map toolbar to place a pin, drag a placed pin to move it, or use the keyboard-accessible search/coordinate fields. Choose **Layers** to toggle water, restrooms, and full mile or kilometer markers. **Generate more routes** keeps the current settings and earlier choices; it searches six bounded rounds and retains at most fifteen options. Materially similar parallel paths are filtered.

Each Start, Finish, and waypoint row can use a one-time browser location fix. Use HTTPS on a phone or localhost on the device running the preview, and allow location for the site when prompted. The app does not upload the position. If the browser cannot provide a fix, use the map or search instead.

In **Point to point**, select **Any distance** to compare routes without a total-distance goal. The planner still considers trail, surface and hill preferences, keeps waypoints in order, and honors hard limits and any leg targets you enter. Turn off **Any distance** to reuse the numeric target.

On the production build over HTTPS or loopback, **Offline map and routing** downloads the current Seattle snapshot into browser storage after explicit selection. Reload offline in that same browser. Stored files may be evicted by the browser; offline data and saved runs can be removed separately. Agency ZIPs are still imported locally for a transit search.

Choose **Transit + run** and load one or both unchanged agency ZIPs in **Transit schedule**. Use the actual King County Metro and Sound Transit feed links and terms linked in the app. A transformed schedule is deliberately not included in the release: Sound Transit's terms forbid changing its published data. Schedules are indexed on-device, expire, and do not account for live service, fares, frequency-only trips, guaranteed transfers, elevators, or official station access. Mapped walk segments can require an unverified short snap to the stop.

## Data pipeline

The [MIT license](LICENSE) applies to the app code, not to third-party data or dependencies. The release includes dependency notices and preserves each dataset's own license and attribution.

- `public/data/manifest.json` and `public/slice/manifest.json` record asset digests and sizes. The map's [data and coverage page](public/sources.html) links to source terms and downloadable ODbL databases. The [binary format](public/data-format.txt) documents those files. Municipal sources and their layer timestamps are embedded in `city.json.gz`; use `tools/city.py` to snapshot them again. The GIS layers are separate from OSM routing data.
- Python 3.14: `python -m pip install -r tools/requirements.txt`. Compile pinned source inputs with `python tools/compile.py --osm path/to/washington.osm.pbf --boundary path/to/seattle.geojson --dem path/to/one-meter.tif --dem path/to/fallback.tif --overlay path/to/city.json --out public/data`. Repeat `--dem` in order of preference. `--slice --out public/slice` runs the slice without a boundary. `python tools/city.py --out path/to/city.json` fetches current City and County layers; use `--attach public/data --cached` to refresh overlays without replacing the graph.
- `python tools/acquire.py --manifest public/data/manifest.json` acquires checksum-pinned raw inputs when the original public versions remain online, writing `.data-cache/inputs.json` with URLs and input order. For an explicit refresh use `--osm-date YYMMDD` with an empty cache. [Source manifest](public/source-manifest.json) records data terms and refresh rules across all sources.
- Download the [Geofabrik Washington PBF](https://download.geofabrik.de/north-america/us/washington.html) and pin a dated file rather than `latest` in a release. The topology uses only shared OSM node IDs or subdivisions of an actual edge. Official GIS lines are not joined at overlaps. Verify ODbL notices, downloadable database and changed snapshot hashes before publishing. Refresh topology/amenities monthly or after important closures; rerun the spot checks after updates.
- The [Census Seattle polygon query](https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Places_CouSub_ConCity_SubMCD/MapServer/4/query?where=GEOID%3D%275363000%27&outFields=NAME%2CGEOID&outSR=4326&f=geojson) uses GEOID 5363000. Use the [USGS National Map product API](https://tnmaccess.nationalmap.gov/api/v1/products?datasets=Digital%20Elevation%20Model%20(DEM)%201%20meter&bbox=-122.465,47.480,-122.185,47.767&max=100&outputFormat=JSON) to retrieve lidar tiles intersecting the coverage envelope. The [3DEP fallback](https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/13/TIFF/current/n48w123/USGS_13_n48w123.tif) covers Seattle. The compiler records the actual tiles that contributed heights and their checksums. Recheck terrain when a new dataset is published.
- Run `python tools/pack.py public/data` to losslessly compress the street network, `node tools/tiles.mjs public/data` to build regular XYZ vector tiles and lookup data, and `node --experimental-strip-types tools/starter.mjs public/data` to prepare a small Green Lake example from the same graph for slow launches. The release manifest and tile index record hashes. The browser only requests the map tiles in view; no HTTP Range support is needed.
- Verify currently available agency schedules before travelling. Direct GTFS is not hosted or refreshed by Pages, and input files are never sent to any server. No Strava popularity/heatmap, account integration, or realtime service is used.

## Verification

Run `npm test`, `python tools/test_compiler.py`, and `node --experimental-strip-types tools/benchmark.mjs public/data`. A representative slice can be checked with `node --experimental-strip-types tools/benchmark.mjs public/slice`. `tools/check-transit.mjs` accepts a data directory and official Metro/Sound Transit ZIP paths; its reference departure is November 28, 2026. Data versions may change; choose a current equivalent scenario when refreshing the feeds.

`tools/transit-matrix.mjs` covers evening, weekend, weekday, holiday, and capped-run trips with direct agency input, including expiry and invalid Seattle wall times. Pass the snapshot directory, output JSONL path, and the same official ZIP paths.

`node --experimental-strip-types tools/quality-matrix.mjs public/data matrix.jsonl quick` checks route geometry, distance and leg labels, caps, and distinct options against Seattle neighborhood scenarios. Pass `full` for the larger batch with more distances and preference combinations, or `diagnose` with a final scenario regex to target a neighborhood or route mode.
