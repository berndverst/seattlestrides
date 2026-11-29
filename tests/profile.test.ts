import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { MILE } from '../src/distances.ts';
import { durationLabel, paceSeconds, runDuration } from '../src/profile.ts';

test('pace converts to running time under either distance unit', () => {
  assert.equal(paceSeconds('9:30'), 570);
  assert.equal(paceSeconds('9:3'), undefined);
  assert.equal(paceSeconds('9:60'), undefined);
  assert.equal(paceSeconds('0:40'), undefined);
  assert.equal(paceSeconds('60:00'), 3600);
  assert.equal(runDuration(3 * MILE, 570, 'mi'), 1710);
  assert.equal(runDuration(5000, 330, 'km'), 1650);
  assert.equal(durationLabel(3702), '1:01:42');
});
