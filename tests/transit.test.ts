import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { parseFeeds, rideShape, serviceActive, serviceEpoch } from '../src/transit.ts';

test('service calendars, exception overrides and Seattle DST service epoch', () => {
  const s = { start: '20261101', end: '20261130', days: 1 << 1,
    exceptions: new Map([['20261123', false], ['20261126', true]]) };
  assert.equal(serviceActive(s, '20261109'), true);
  assert.equal(serviceActive(s, '20261123'), false);
  assert.equal(serviceActive(s, '20261126'), true);
  assert.equal(serviceActive(s, '20261207'), false);
  assert.equal(serviceEpoch('20261101'), Date.parse('2026-11-01T08:00:00Z') / 1000);
  assert.equal(serviceEpoch('20260308'), Date.parse('2026-03-08T07:00:00Z') / 1000);
});

test('official-format zip retains exceptions, quoted names and after-midnight stops', () => {
  const feed = {
    'agency.txt': 'agency_name,agency_timezone\r\nTest Agency,America/Los_Angeles\r\n',
    'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\r\nA,"Stop A, North",47.6,-122.30\r\nB,Stop B,47.62,-122.31\r\n',
    'routes.txt': 'route_id,route_short_name\nA1,15\n',
    'calendar_dates.txt': 'service_id,date,exception_type\nS,20261128,1\n',
    'trips.txt': 'route_id,service_id,trip_id,trip_headsign,shape_id\nA1,S,T,Seattle,p1\n',
    'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type,shape_dist_traveled\nT,25:10:00,25:10:00,A,1,0,1,0\nT,25:22:30,25:22:30,B,2,1,0,3\n',
    'shapes.txt': 'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled\np1,47.62,-122.31,3,3\np1,47.603,-122.30,2,1\np1,47.6,-122.30,1,0\n'
  };
  const archive = zipSync(Object.fromEntries(Object.entries(feed).map(([name, text]) => [name, strToU8(text)])));
  const data = Uint8Array.from(archive).buffer;
  const network = parseFeeds([{ name: 'official.zip', data }]);
  assert.equal(network.start, '20261128'); assert.equal(network.end, '20261128');
  assert.equal(network.stops[0].name, 'Stop A, North');
  assert.equal(network.trips[0].events[1].arr, 91350);
  assert.equal(network.trips[0].events[0].alight, false);
  assert.equal(network.trips[0].events[1].board, false);
  assert.deepEqual(rideShape(network.trips[0], network.stops, 0, 1),
    [[-122.30, 47.6], [-122.30, 47.603], [-122.31, 47.62]]);
  assert.equal(rideShape(network.trips[0], network.stops, 1, 0), undefined);
  assert.throws(() => parseFeeds([{ name: 'a.zip', data }, { name: 'b.zip', data }]), /more than once/);
});
