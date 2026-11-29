import type { Candidate } from './graph.ts';

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

export function gpx(route: Candidate, name = 'Seattle Stride run') {
  const points = route.samples.map(({ coord: [lon, lat], z }) =>
    `      <trkpt lat="${lat.toFixed(7)}" lon="${lon.toFixed(7)}">${z === null ? '' : `<ele>${z.toFixed(1)}</ele>`}</trkpt>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Seattle Stride" xmlns="http://www.topografix.com/GPX/1/1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.topografix.com/GPX/1/1 https://www.topografix.com/GPX/1/1/gpx.xsd">
  <metadata>
    <desc>Planned running track. Elevation estimates from USGS 3DEP; unknown values are omitted.</desc>
    <copyright author="OpenStreetMap contributors"><license>https://www.openstreetmap.org/copyright</license></copyright>
  </metadata>
  <trk><name>${escape(name)}</name><type>running</type><trkseg>
${points.join('\n')}
  </trkseg></trk>
</gpx>
`;
}
