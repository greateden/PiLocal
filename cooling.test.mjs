import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Cooling } from './cooling.mjs';

test('optional cooling leaves macOS fan automation in charge without daemon access', async () => {
  const cooling = new Cooling(() => assert.fail('optional cooling must not call ThermalForge'), { optional: true });
  await cooling.start();
  assert.equal(cooling.status.mode, 'system-auto');
  assert.equal(cooling.status.optional, true);
  assert.equal(cooling.status.ready, false);
  cooling.update(true);
  cooling.update(false);
  await cooling.stop();
  assert.equal(cooling.status.error, null);
});
