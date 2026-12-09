import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Cooling, parseLowPowerMode, effectiveCoolingMode, nextCoolingMode, toggleCoolingMode } from './cooling.mjs';

test('pmset active power mode supports recent and older macOS output', () => {
  for (const [output, expected] of [
    ['Currently in use:\n powermode 1\n', true],
    [' powermode 0\n', false], [' powermode 2\n', false],
    [' lowpowermode 1\n', true], [' lowpowermode 0\n', false],
    [' powermode 2\n lowpowermode 1\n', false],
    [' powermode 9\n', null], [' sleep 1\n', null], ['', null],
  ]) assert.equal(parseLowPowerMode(output), expected);
});

test('adaptive unknown state is Apple Auto; manual overrides ignore power mode', () => {
  assert.equal(effectiveCoolingMode('adaptive', true), 'default');
  assert.equal(effectiveCoolingMode('adaptive', false), 'smart');
  assert.equal(effectiveCoolingMode('adaptive', null), 'default');
  for (const mode of ['default', 'smart', 'max']) {
    assert.equal(effectiveCoolingMode(mode, true), mode);
    assert.equal(effectiveCoolingMode(mode, false), mode);
  }
});

test('keyboard policy helpers preserve all four modes and direct override', () => {
  assert.deepEqual(['adaptive', 'default', 'smart', 'max'].map(nextCoolingMode),
    ['default', 'smart', 'max', 'adaptive']);
  assert.equal(toggleCoolingMode({ mode: 'smart' }), 'default');
  assert.equal(toggleCoolingMode({ mode: 'default' }), 'smart');
  assert.equal(toggleCoolingMode({ mode: 'adaptive', effectiveMode: 'default' }), 'smart');
  assert.equal(toggleCoolingMode({ mode: 'adaptive', effectiveMode: 'smart' }), 'default');
});

test('adaptive releases maximum hold in Low Power Mode and reacquires it after exit', async () => {
  let low = false, reads = 0;
  const cooling = new Cooling(() => {}, async () => { reads++; return low; });
  const commands = [];
  cooling.command = async (verb) => {
    commands.push(verb);
    cooling.status.fans = [{ mode: verb === 'max' ? 'manual' : 'auto', target_rpm: 7800, max_rpm: 7800 }];
  };
  cooling.sample = async () => {};
  await cooling.start();
  cooling.busy = true;
  await cooling.reconcile();
  assert.equal(cooling.status.effectiveMode, 'smart');
  assert.equal(cooling.held, true);
  low = true;
  cooling.nextPowerCheck = 0;
  await cooling.reconcile();
  assert.equal(cooling.status.effectiveMode, 'default');
  assert.equal(cooling.held, false);
  low = false;
  cooling.nextPowerCheck = 0;
  await cooling.reconcile();
  assert.equal(cooling.held, true);
  await cooling.select('default');
  assert.equal(cooling.held, false);
  const previousReads = reads;
  await cooling.reconcile();
  assert.equal(reads, previousReads);
  await cooling.stop();
  assert.deepEqual(commands, ['max', 'auto', 'max', 'auto', 'max', 'auto', 'auto']);
});

test('failed power query falls back to Apple Auto without cooling error', async () => {
  const cooling = new Cooling(() => {}, async () => { throw new Error('pmset unavailable'); });
  cooling.status.fans = [{ mode: 'auto' }];
  cooling.sample = async () => {};
  await cooling.reconcile();
  assert.equal(cooling.status.lowPowerMode, null);
  assert.equal(cooling.status.effectiveMode, 'default');
  assert.equal(cooling.status.error, null);
});
