import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { PointLocations } from '../src/location.ts';

function provider() {
  const calls: { success: PositionCallback; failure: PositionErrorCallback; options?: PositionOptions }[] = [];
  return {
    calls,
    source: { getCurrentPosition(success: PositionCallback, failure?: PositionErrorCallback | null, options?: PositionOptions) {
      calls.push({ success, failure: failure!, options });
    } },
    succeed(i: number, latitude = 47.68412, longitude = -122.32956) {
      calls[i].success({ coords: { latitude, longitude }, timestamp: 0 } as GeolocationPosition);
    },
    fail(i: number, code: number) { calls[i].failure({ code } as GeolocationPositionError); },
  };
}

test('location requests update only their own field and each callback settles once', () => {
  const request = new PointLocations();
  const api = provider();
  const events: unknown[] = [];
  for (const id of ['start', 'finish', 'waypoint']) request.request(id, { secure: true, source: api.source }, (value) => events.push([id, value]));
  assert.equal(api.calls.length, 3);
  assert.deepEqual(api.calls[0].options, { timeout: 9000, maximumAge: 0 });
  api.succeed(2, 47.65, -122.31);
  api.succeed(0);
  api.succeed(1, 47.64, -122.34);
  api.fail(2, 3);
  assert.deepEqual(events, [
    ['waypoint', { coord: [-122.31, 47.65] }], ['start', { coord: [-122.32956, 47.68412] }],
    ['finish', { coord: [-122.34, 47.64] }]
  ]);
  assert.equal(request.isPending('waypoint'), false);
});

test('canceled and superseded fixes cannot overwrite a newer point edit', () => {
  const request = new PointLocations();
  const api = provider();
  const events: unknown[] = [];
  const report = (value: unknown) => events.push(value);
  const env = { secure: true, source: api.source };
  request.request('start', env, report);
  request.cancel('start');
  request.request('start', env, report);
  request.request('waypoint', env, report);
  api.succeed(0);
  assert.equal(request.isPending('start'), true);
  api.succeed(1, 47.6, -122.3);
  request.cancelAll();
  api.fail(2, 1);
  assert.deepEqual(events, [{ coord: [-122.3, 47.6] }]);
});

test('location failures are actionable and insecure, blocked or unsupported contexts never call the API', () => {
  const request = new PointLocations();
  const api = provider();
  const errors: string[] = [];
  const report = (value: { error: string } | { coord: [number, number] }) => {
    assert.ok('error' in value);
    errors.push(value.error);
  };
  request.request('finish', { secure: false, source: api.source }, report);
  request.request('finish', { secure: true, allowed: false, source: api.source }, report);
  request.request('finish', { secure: true }, report);
  assert.equal(api.calls.length, 0);
  for (const [i, code] of [1, 2, 3].entries()) {
    request.request('finish', { secure: true, source: api.source }, report);
    api.fail(i, code);
  }
  request.request('finish', { secure: true, source: api.source }, report);
  api.succeed(3, Infinity);
  assert.match(errors[0], /HTTPS or localhost/);
  assert.match(errors[1], /not allowed/);
  assert.match(errors[2], /does not support/);
  assert.match(errors[3], /permission was denied or blocked/);
  assert.match(errors[4], /unavailable/);
  assert.match(errors[5], /timed out/);
  assert.match(errors[6], /unavailable/);
});
