import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attempt, cases, checkPatch, compare, grade, idle, order, traceCalls } from '../benchmarks/frontier-eval.mjs';

const seed = 'a'.repeat(32);
const suite = cases(seed);
const stop = answer => ({ finish: 'stop', answer });

test('first-attempt scoring refuses malformed, incomplete and merely plausible answers', () => {
  for (const inclusive of [false, true])
    for (const op of ['<', '<=', 'return true'])
      for (const step of [0, 1, '1'])
        assert.equal(checkPatch({ op, step }, inclusive), op === (inclusive ? '<=' : '<') && step === 1);
  const [, science, discovery, language, web, history] = suite;
  const [a, b, c, d] = [...science.question.matchAll(/(\d+)\/\d+/g)].map(m => Number(m[1]));
  const response = { a: a + c, b: b + d, aWinsBoth: false, causalEstablished: false };
  assert.ok(a + c > b + d && a / 8 < b && c < d / 8);
  assert.equal(grade(science, stop(JSON.stringify(response))), true);
  assert.equal(grade(science, stop(JSON.stringify({ ...response, causalEstablished: true }))), false);
  assert.equal(grade(science, stop('I think so')), false);
  for (const manual of [discovery, language]) {
    assert.equal(grade(manual, stop('A guess')), null);
    assert.equal(grade(manual, { answer: 'A guess', finish: 'length' }), false);
  }
  const index = web.sources.findIndex(s => s.title === 'Museum bulletin');
  const day = web.sources[index].passage.match(/to (\d+) June/)[1];
  assert.equal(grade(web, stop(day + ' [' + (index + 1) + ']')), true);
  assert.equal(grade(web, stop(day + ' [' + (2 - index) + ']')), false);
  assert.equal(grade(history, stop('{"ticket":"OLD","next":"export"}')), false);
});

test('paired assignment is balanced within strategies and reproducible', () => {
  for (let i = 0; i < suite.length; i += 2) {
    assert.deepEqual(order(seed, i), order(seed, i + 1).reverse());
    assert.deepEqual(order(seed, i).sort(), ['standard', suite[i].strategy].sort());
  }
  assert.equal(JSON.stringify(suite), JSON.stringify(cases(seed)));
  assert.notEqual(suite[1].question, cases('b'.repeat(32))[1].question);
});

test('reject active or changed controller, non-night power, Web and supervised work', () => {
  const status = { phase: 'flash ready', pid: 4, active: 0, queued: { flash: 0, qwen: 0 },
    suspension: { paused: false, roles: [] }, power: { mode: 'night' } };
  const web = { runningSessionIds: [], subagentsActiveSessionIds: [] };
  idle(status, web, [], 4);
  idle(status, { runningSessionIds: [] }, [], 4);
  const day = { ...status, power: { mode: 'day' } };
  assert.throws(() => idle(day, web, [], 4));
  idle(day, web, [], 4, 'day');
  assert.throws(() => idle(status, web, [], 4, 'day'));
  for (const change of [{ pid: 3 }, { active: 1 }, { outstanding: 1 }, { power: { mode: 'night', wait: 'cooling' } }, { queued: { flash: 0, qwen: 1 } }, { power: { mode: 'standard' } }])
    assert.throws(() => idle({ ...status, ...change }, web, [], 4));
  assert.throws(() => idle(status, { ...web, runningSessionIds: ['busy'] }, []));
  assert.throws(() => idle(status, { ...web, subagentsActiveSessionIds: ['busy'] }, []));
  assert.throws(() => idle(status, { ...web, awaitingInputSessionIds: ['busy'] }, []));
  assert.throws(() => idle(status, web, [{ active: true }]));
});

test('isolated HTTP playback uses fixture evidence and a bounded history, with no real completion', async () => {
  const sessions = new Set();
  for (const c of suite) {
    const result = await attempt(c, 'standard', async (body, id, signal, emit) => {
      sessions.add(id);
      const prompt = body.messages.map(m => m.content).join('\n');
      if (c.sources) assert.match(prompt, /Museum bulletin/);
      else assert.doesNotMatch(prompt, /Museum bulletin/);
      if (c.turns?.length > 20) assert.doesNotMatch(prompt, /Everything succeeded/);
      emit('fixture');
      return { finish: 'stop', usage: { completion_tokens: 1 } };
    }, AbortSignal.timeout(4000));
    assert.equal(result.answer, 'fixture');
    assert.equal(result.tokens, 1);
    assert.ok(result.wallMs >= result.firstVisibleMs && result.firstVisibleMs > 0);
    assert.equal(result.trace.length, 1);
    assert.equal(result.trace[0].cap, result.trace[0].requested);
    assert.ok(result.tokensPerWallSecond > 0);
    if (c.turns?.length > 20) assert.ok(result.omitted > 0);
  }
  assert.equal(sessions.size, suite.length);
});

test('matched aggregate ceiling accounts for concurrent lanes and reserves the final answer', async () => {
  for (const budget of [undefined, 1024, 400]) {
    const trace = [];
    const call = traceCalls(async body => {
      assert.equal(body.precise, false);
      return { finish: 'stop', usage: { completion_tokens: 90 } };
    }, trace, budget);
    const sketch = { messages: [], branch: true, max_tokens: 112, precise: false };
    await Promise.all([call(sketch), call(sketch)]);
    await call({ messages: [], max_tokens: 4096, precise: false });
    assert.equal(trace[2].cap, budget === 1024 ? 844 : budget ?? 4096);
    assert.equal(trace.filter(r => r.skipped).length, budget === 400 ? 2 : 0);
  }
});

test('paired HTTP playback separates hidden sketches from client-visible text', async () => {
  for (const budget of [1024, 400]) {
    let calls = 0;
    const done = await attempt(suite[2], 'max', async (body, id, signal, emit, start) => {
      calls++;
      start();
      emit(body.branch ? 'hidden' : 'visible');
      return { finish: 'stop', usage: { completion_tokens: 60 } };
    }, AbortSignal.timeout(4000), { budget, allowPair: () => true });
    assert.equal(done.answer, 'visible');
    assert.equal(calls, budget === 1024 ? 3 : 1);
    assert.equal(done.calls, calls);
    assert.equal(done.trace.at(-1).cap, budget - 60 * (calls - 1));
    assert.ok(done.firstVisibleMs > 0 && done.firstVisibleMs <= done.wallMs);
    assert.equal(done.tokens, 60 * calls);
  }
});

test('all arms run even on identical routes, with explicit missing comparisons after a stop', async () => {
  const rows = [], arms = [];
  const save = (_, row) => rows.push(structuredClone(row));
  await compare(seed, save, async (c, arm, started) => {
    started();
    arms.push(arm);
    return stop('fixture');
  });
  assert.deepEqual(arms, rows[0].plan);
  for (const c of suite) {
    assert.deepEqual(arms.filter(a => a.name === c.name).map(a => a.strategy).sort(), [c.strategy, 'standard'].sort());
  }
  rows.length = 0;
  let count = 0;
  await assert.rejects(compare(seed, save, async (c, arm, started) => {
    if (++count === 2) throw Error('AC disconnected');
    started();
    return stop('fixture');
  }), /AC disconnected/);
  assert.equal(rows.at(-1).complete, false);
  assert.deepEqual(rows.filter(r => r.skipped === 'AC disconnected').map(r => r.label),
    rows[0].plan.slice(1).map(r => r.label));
});

test('diversity checks reject duplicates, malformed arrays and invalid totals', () => {
  for (let i = 0; i < 30; i++) {
    const [packs, spread] = cases(String(i)).slice(-2);
    const target = Number(packs.question.match(/(\d+) units/)[1]);
    const options = [];
    for (let a = 7; a <= 11; a++) for (let b = a; b <= 11; b++) for (let c = b; c <= 11; c++)
      for (let d = c; d <= 11; d++) for (let e = d; e <= 11; e++) if (a+b+c+d+e === target) options.push([a,b,c,d,e]);
    const m = Number(spread.question.match(/mean (\d+)/)[1]);
    for (const [c, a, b] of [[packs, ...options.slice(0,2)], [spread, [m-1,m-1,m+1,m+1], [m-2,m-2,m+2,m+2]]]) {
      assert.equal(grade(c, stop(JSON.stringify([a,b]))), true);
      for (const wrong of [[a,a], [a,[]], [a,b.map(n => n+1)]])
        assert.equal(grade(c, stop(JSON.stringify(wrong))), false);
    }
  }
});

test('CPU answer and table receipt use the same Chat protocol as paired generation', async () => {
  const exact=suite.find(c=>c.name==='exact'), table=suite.find(c=>c.name==='splits');
  const sig=AbortSignal.timeout(4000);
  const direct=await attempt(exact,'ultra',()=>assert.fail('no inference needed'),sig);
  assert.equal(grade(exact,direct),true);
  assert.equal(direct.calls,0);
  assert.equal(grade(exact,stop('The result is '+direct.answer+'.')),null);
  const checked=await attempt(table,'ultra',async (body,id,signal,emit)=>{
    emit('fixture');return {finish:'stop'};
  },sig);
  assert.deepEqual(checked.audit.columns, ['id', 'split']);
  const {distinct, with_multiple_partners: multiple} = checked.audit.observed.all;
  // With exactly two splits, an ID with multiple partners occurs in both.
  assert.equal(distinct[1], 2);
  assert.equal(table.check({units: distinct[0], overlap: multiple[0]}), true);
});
