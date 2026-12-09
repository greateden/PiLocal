import assert from 'node:assert/strict';
import { test } from 'node:test';
import { History, RateWindow, Telemetry, qwegnTime } from './telemetry.mjs';
import { visibleWidth, stripTerminalSequences } from '@earendil-works/pi-tui/dist/utils.js';
import { layout } from './dashboard.mjs';
import { changedLines, dispatchKey, render } from './monitor.mjs';

test('Qwegn numeric and ISO dates use their declared epochs', () => {
  const iso = '2026-12-07T20:26:17Z';
  const swift = (Date.parse(iso) - Date.UTC(2001, 0, 1)) / 1000;
  assert.equal(qwegnTime(swift), Date.parse(iso));
  assert.equal(qwegnTime(iso), Date.parse(iso));
  assert.ok(Number.isNaN(qwegnTime(undefined)));
});

test('rates count accepted deltas over elapsed time and drop stale baselines', () => {
  const window = new RateWindow();
  const update = (...args) => window.update(...args);
  assert.equal(update('a', 20, 1), null);
  assert.equal(update('a', 40, 2), 20);
  assert.equal(update('a', 80, 3), 30);
  assert.equal(update('a', 80, 7), null);
  assert.equal(update('a', 81, 8), 1);
  assert.equal(update('a', 0, 9), null);
  assert.equal(update('a', 30, 10), 30);
  assert.equal(update('b', 82, 11), null);
  assert.equal(update('b', null, 12), null);
  assert.equal(update('b', 85, 13), null);
});

test('a stable accepted-token counter can report measured zero throughput', () => {
  const window = new RateWindow();
  assert.equal(window.update('idle-decode', 12, 1), null);
  assert.equal(window.update('idle-decode', 12, 1.5), 0);
});

test('terminal sizes preserve both model rows and never wrap at the edge', () => {
  for (const [width, height] of [[79, 24], [43, 28], [43, 12], [32, 12]]) {
    const frame = render(null, {}, width, height);
    assert.match(frame, /Flash-Next/);
    assert.match(frame, /Qwen4/);
    const lines = frame.split('\n');
    assert.ok(lines.length <= height);
    assert.ok(lines.every((line) => line.length <= width));
  }
});

test('last completed sample ages and five-minute history use the controller clock', () => {
  const history = new History();
  history.add('a', 10, { at: 310769, decode: 50, prefill: 500 });
  history.add('b', 12, { at: 300000, decode: 55, prefill: 600 });
  const recent = history.read(20);
  assert.equal(recent.last.decode.decode, 55);
  assert.equal(recent.last.decode.age, 8);
  assert.equal(recent.five.prefill, 550);
  assert.equal(recent.five.decodeMin, 50);
  assert.equal(recent.five.decodeMax, 55);
  const later = history.read(313);
  assert.equal(later.five.decodeSamples, 0);
  assert.equal(later.last.decode.age, 301);
});

test('MTPLX telemetry uses measured prefill, decode, restoration, and effective context fields', async () => {
  const telemetry = new Telemetry();
  const originalFetch = globalThis.fetch;
  const record = { request_id: 'request-1', completed_at_s: Date.now() / 1000,
    prompt_tokens: 100, completion_tokens: 20, cached_tokens: 80, new_prefill_tokens: 20,
    prefill_tok_s: 500, prompt_eval_time_s: 0.04, decode_tok_s: 25, decode_elapsed_s: 0.8,
    cache_restore_time_s: 0.02, ssd_restore_s: 0.01, cache_source: 'ssd', ssd_cache_hit: true };
  globalThis.fetch = async (input) => String(input).endsWith('/metrics')
    ? new Response(JSON.stringify({ latest: record, recent: [record] }))
    : new Response(JSON.stringify({ ok: true, active_requests: 0, execution_window: { tokens: 262144 } }));
  try {
    const sample = await telemetry.sample({ role: 'flash', started: 1 }, 30144);
    assert.equal(sample.context, 262144);
    assert.equal(sample.phase, 'idle');
    const [saved] = telemetry.history.flash.rows.values();
    assert.equal(saved.prefill, 500);
    assert.equal(saved.decode, 25);
    assert.equal(saved.prefillTokens, 20);
    assert.equal(saved.restoreSeconds, 0.02);
    assert.equal(saved.cacheSource, 'ssd');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const dashboardState = () => ({
  phase: 'flash ready', phaseAge: 12, activeModel: 'flash',
  rows: [
    { role: 'flash', label: 'Flash-Next / MTPLX', quant: 'Optimized Speed', mode: 'native MTP',
      state: 'ready', age: 12, cap: 1, inputBudget: 245760, context: 262144, contextTarget: 262144, modelMax: 262144,
      pid: 123, admitted: 1, queued: 0, decoding: 1,
      work: [{ id: 'abc12345', session: '0123456789abcdef', phase: 'decode', elapsed: 3,
        input: 1000, inputSource: 'engine', output: 0, cached: 200, decode: 0 }],
      engine: { phase: 'decode', livePrefill: null, livePrefillState: 'inactive',
        liveDecode: 0, liveDecodeState: 'measured', resident: 82.1 * 1024 ** 3,
        arena: 81.9 * 1024 ** 3, sequences: [] } },
    { role: 'qwen', label: 'Qwen4 / oMLX', quant: 'oQ4e', mode: 'native MTP',
      state: 'unloaded', age: 90, cap: 2, inputBudget: 253952, context: null, contextTarget: 262144, modelMax: 1048576,
      pid: null, admitted: 0, queued: 0, decoding: 0, work: [], engine: null },
  ],
  summaries: {
    flash: { last: {}, five: { prefill: null, decodeMin: null, decodeMax: null, prefillSamples: 0, decodeSamples: 0 } },
    qwen: { last: { prefill: { prefill: 1234.5, age: 40 }, decode: { decode: 88.4, age: 40 } },
      five: { prefill: 900, decodeMin: 70, decodeMax: 100, prefillSamples: 2, decodeSamples: 3 } },
  },
});

test('dashboard distinguishes zero, idle, unloaded history, and attributed memory', () => {
  const state = dashboardState();
  const system = { webReachable: true, web: 2, pressure: 'normal', swap: '1.0 MiB',
    rss: { flash: 1024 ** 3 } };
  const frame = render(state, system, 120, 40);
  assert.match(frame, /● HEALTHY/);
  assert.match(frame, /1 session · 0 queued/);
  assert.match(frame, /Live decode · tok\/s/);
  assert.match(frame, /0\.0 +│/);
  assert.match(frame, /○ UNLOADED/);
  assert.match(frame, /Last prefill · tok\/s +40s ago/);
  assert.match(frame, /1,234\.5/);
  assert.match(frame, /Backend footprint +82\.10 GiB/);
  assert.match(frame, /Pool estimate +Not resident/);
  const detail = render(state, system, 120, Infinity, false, { detailed: true });
  assert.match(detail, /Running Web chats 2/);
  assert.match(detail, /Metal arena 81\.90 GiB · Process RSS 1\.00 GiB/);
  assert.match(detail, /abc12345 · session 01234567/);
  assert.match(detail, /accepted out 0 · cached 200/);
  assert.match(detail, /Context █░{9} 1,000\/262,144 total/);
});

test('requested sizes fit both complete cards, with display-cell widths and stable edges', () => {
  for (const [w, h] of [[80,24], [100,30], [120,40], [160,48], [43,28], [32,12]]) {
    for (const opts of [{}, { detailed: true }, { help: true }]) {
      const frame = render(dashboardState(), {}, w, h, true, { largeType: true, ...opts });
      const lines = frame.split('\n');
      assert.ok(lines.length <= h && lines.every((s) => visibleWidth(s) <= w), w + 'x' + h);
      if (!opts.detailed && !opts.help) {
        const plain = stripTerminalSequences(frame);
        assert.match(plain, /Flash-Next/);
        assert.match(plain, /Qwen4/);
        if (w >= 72) {
          assert.match(plain, /╭(─+)╮ +╭\1╮/u);
          assert.match(plain, /╰(─+)╯ +╰\1╯/u);
          assert.doesNotMatch(plain, /Scroll/);
        }
      } else {
        const end = layout(dashboardState(), {}, w, h, false, { ...opts, offset: Infinity });
        if (end.offset > 0) assert.match(end.frame, /↑ Scroll/);
      }
    }
  }
});

test('switching, missing telemetry, memory pressure and actual errors stay distinct', () => {
  const s = dashboardState(), r = s.rows[0];
  r.state = 'loading';
  r.engine = null;
  r.queued = null;
  s.phase = 'loading flash';
  let frame = render(s, { pressure: 'warning' }, 80, 24);
  assert.match(frame, /TRANSITION/);
  assert.match(frame, /LOADING/);
  assert.match(frame, /Unavailable/);
  assert.doesNotMatch(frame, /RESIDENT/);
  assert.match(frame, /— queued/);
  assert.match(frame, /Memory pressure warning/);
  s.errorRole = 'flash'; r.state = 'error';
  assert.match(render(s, {}, 80, 24), /● ERROR/);
  frame = render(null, {}, 80, 24);
  assert.match(frame, /CONTROLLER OFFLINE/);
  assert.match(frame, /Requests +— \/ 1/);
  assert.match(frame, /Context capacity +—/);
  assert.doesNotMatch(frame, /Not resident/);
  s.errorRole = null; r.state = 'ready';
  assert.match(render(s, {webReachable: false}, 80, 24), /WEB OFFLINE/);
});

test('Flash-Next generating shows engine rate and missing telemetry is distinct from idle', () => {
  const s = dashboardState(), r = s.rows[0];
  r.state = 'generating'; r.engine.liveDecode = 23.4;
  assert.match(render(s, {}, 80, 24), /GENERATING · RESIDENT/);
  assert.match(render(s, {}, 80, 24), /23\.4/);
  r.engine = null;
  assert.match(render(s, {}, 80, 24), /Unavailable/);
  r.engine = {phase: 'idle'}; r.state = 'ready';
  assert.match(render(s, {}, 80, 24), /Idle/);
});

test('concurrent Qwen prefill rates stay separate and decode uses accepted aggregate', () => {
  const s = dashboardState(), q = s.rows[1];
  s.rows[0].state = 'unloaded'; s.rows[0].engine = null; s.rows[0].pid = null;
  Object.assign(q, { state: 'generating', admitted: 2, queued: 3, pid: 567,
    engine: { phase: 'decode', liveDecode: 67.5, sequences: [
      { id: 'one', phase: 'prefill', prefill: 111 }, { id: 'two', phase: 'prefill', prefill: 222 }],
      allocation: 8 * 1024 ** 3 } });
  let frame = render(s, {}, 100, 30);
  assert.match(frame, /3 queued/);
  assert.match(frame, /Live prefill \/ req/);
  assert.match(frame, /111\.0 \/ 222\.0/);
  assert.match(frame, /Live decode total/);
  assert.match(frame, /67\.5/);
  assert.match(frame, /Pool estimate +8\.00 GiB/);
  q.engine = {phase: 'decode', liveDecodeState: 'warming'};
  frame = render(s, {}, 100, 30);
  assert.match(frame, /Warming/);
  assert.doesNotMatch(frame, /88\.4/);
});

test('freshness, hyperlinks, colour and wide glyphs survive rendering', () => {
  const s = dashboardState(), r = s.rows[0];
  r.quant = '界'.repeat(30) + 'e\u0301';
  r.engine.liveDecode = null; r.engine.liveDecodeState = 'stale';
  const plain = render(s, {}, 80, 24);
  assert.match(plain, /Stale/);
  assert.doesNotMatch(plain, /\x1b/);
  const colour = render(s, {}, 80, 24, true, { hyperlinks: true });
  assert.match(colour, /38;2;112;217;237/);
  assert.match(colour, /38;2;195;176;244/);
  assert.match(colour, /\x1b\]8;;http:\/\/127\.0\.0\.1:30142\//);
  assert.ok(colour.split('\n').every((l) => visibleWidth(l) <= 80));
});

test('unchanged frames emit no bytes and a change touches only its row', () => {
  assert.equal(changedLines('a\nb', ['a','b']), '');
  assert.equal(changedLines('a\nc', ['a','b']), '\x1b[2;1H\x1b[2Kc');
});

test('keyboard shortcuts dispatch browser, view, help, and quit actions', () => {
  const called = [];
  const actions = Object.fromEntries(['open', 'details', 'models', 'help', 'closeHelp', 'quit', 'cooling', 'toggleCooling']
    .map((name) => [name, () => called.push(name)]));
  dispatchKey({ name: 'o' }, actions);
  dispatchKey({ name: 'd' }, actions);
  dispatchKey({ name: 'l', shift: true }, actions);
  dispatchKey({ sequence: '?' }, actions);
  dispatchKey({ name: 'escape' }, actions);
  dispatchKey({ name: 'c' }, actions);
  dispatchKey({ name: 'f' }, actions);
  dispatchKey({ name: 'q' }, actions);
  dispatchKey({ name: 'c', ctrl: true }, actions);
  assert.deepEqual(called, ['open', 'details', 'models', 'help', 'closeHelp', 'cooling', 'toggleCooling', 'quit', 'quit']);
});

test('model overlay shows suspended requests and swap confirmation in a narrow terminal', () => {
  const snapshot = { phase: 'qwen ready', resident: 'qwen:10', rows: [
    { role: 'flash', state: 'suspended', queued: 2 },
    { role: 'qwen', state: 'ready', pid: 10 },
  ] };
  const frame = render(snapshot, {}, 42, 12, false, { modelMenu: {
    selected: 0, confirm: { text: 'Unload Qwen4 to load Flash-Next?' },
  } });
  for (const text of ['Flash-Next', 'Suspended · 2 held', 'Ready · Resident',
    'Unload Qwen4 to load Flash-Next?', 'Enter Confirm · Esc Cancel']) {
    assert.ok(frame.includes(text), text);
  }
  assert.ok(frame.split('\n').every((line) => visibleWidth(line) <= 42));
});

test('dashboard reports selected and effective adaptive cooling', () => {
  const s = dashboardState();
  s.cooling = { mode: 'adaptive', effectiveMode: 'default', lowPowerMode: true, fans: [] };
  assert.match(render(s, {}, 120, 40), /Adaptive → Apple Auto \(Low Power\)/);
  s.cooling.lowPowerMode = false;
  s.cooling.effectiveMode = 'smart';
  assert.match(render(s, {}, 120, Infinity, false, { detailed: true }), /Adaptive → Smart Max \(Normal\/High\)/);
});
