import test from 'node:test';
import assert from 'node:assert/strict';
import { pairable, energyMode, powerSource, gate, Power } from '../src/power.mjs';

const normal = { memory: { pressure_level: 0 }, fans: [{ rpm: 0 }], battery_percent: 60,
  battery_plugged: true, temp: { cpu_temp_avg: 58, gpu_temp_avg: 49 } };

test('power source and energy mode are independent',()=>{
  assert.equal(powerSource("Now drawing from 'AC Power'"), true);
  assert.equal(powerSource("Now drawing from 'Battery Power'"), false);
  assert.equal(powerSource("AC Power:"), undefined);
  for (const plugged of [true,false]) {
    for (const [text,expected] of [['powermode 0','automatic'],['powermode 1','low'],
      ['lowpowermode 1','low'],['powermode 2','high'],['','unknown']]) {
      assert.equal(energyMode(text),expected);
      const hardware={...normal,battery_plugged:plugged};
      assert.deepEqual(gate('battery',hardware),{});
      assert.equal(Boolean(gate('night',hardware).error),!plugged);
    }
  }
});

test('only short, same-session, non-thinking Flash sketches can share a batch',()=>{
  const body={branch:true,reasoning_effort:'none',messages:[{content:'data'}]};
  const a={role:'flash',session:'a',chat:true,body,maxTokens:128};
  assert.equal(pairable(a,a,2),true);
  assert.equal(pairable(a,a,1),false);
  assert.equal(pairable(a,undefined,2),false);
  for (const change of [{cancelled:true},{maxTokens:256},{session:'b'},{chat:false},{role:'qwen'},
    {body:{...body,branch:false}},{body:{...body,reasoning_effort:'high'}},
    {body:{...body,messages:['語'.repeat(6000)]}}])
    assert.equal(pairable(a,{...a,...change},2),false);
});

test('a parked sampler can forecast a pair, but only fresh AC and healthy telemetry admit it', () => {
  const p = new Power();
  const ac = { mode: 'day', energyMode: 'automatic', energyAt: Date.now(), plugged: true };
  Object.assign(p, ac);
  assert.equal(p.status.pairing, true);
  assert.equal(p.status.sampling, false);
  for (const invalid of [{ mode: 'night' }, { mode: 'battery' }, { mode: 'standard' },
    { energyMode: 'low' }, { energyMode: 'unknown' }, { plugged: false }, { plugged: undefined },
    { energyAt: Date.now() - 3000 }]) {
    Object.assign(p, ac, invalid);
    assert.equal(p.status.pairing, false);
  }
  Object.assign(p, ac, { child: {}, mode: 'max', energyMode: 'high' });
  assert.equal(p.status.pairing, false);
  p.observe(normal, Date.now());
  assert.equal(p.status.pairing, true);
  for (const invalid of [{ battery_plugged: false }, { memory: { pressure_level: 1 } },
    { temp: { cpu_temp_avg: 96, gpu_temp_avg: 67 } }]) {
    p.observe({ ...normal, ...invalid }, Date.now());
    assert.equal(p.status.pairing, false);
  }
});

test('a new sample wakes admission and a source change during the mode probe fails closed', async () => {
  const p = new Power();
  p.mode = 'day';
  p.refreshEnergy = async () => p.observe({ ...normal, battery_plugged: false }, Date.now());
  const waits = {};
  const pending = p.admit(() => false, waits, true);
  assert.equal(p.wait, 'sampling');
  p.observe(normal, Date.now());
  await assert.rejects(pending, /AC disconnected/);
  assert.ok(waits.sampling >= 0);
  assert.equal(p.listenerCount('sample'), 0);
  assert.equal(p.wait, null);
});

test('malformed fan readings block admission but leave status readable', async () => {
  const p = new Power();
  Object.assign(p, { mode: 'day', child: {} });
  for (const fans of [[null], {}, [], [{ rpm: -1 }]]) {
    p.observe({ ...normal, fans }, Date.now());
    assert.match(p.status.error, /Incomplete/);
    assert.equal(p.status.pairing, false);
    await assert.rejects(p.admit(() => false), /Incomplete/);
  }
  p.observe(normal, Date.now());
  assert.equal(p.status.error, null);
  assert.deepEqual(p.status.rpm, [0]);
  await p.admit(() => false);
});
