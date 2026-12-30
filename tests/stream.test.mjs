import assert from 'node:assert/strict';
import { test } from 'node:test';
import { relayStream } from '../src/stream.mjs';

const frame = value => 'data: ' + JSON.stringify(value) + '\n\n';
const token = frame({id:'a',choices:[{delta:{content:'Rumantsch grischun · 語'}}]});
const finish = frame({id:'a',choices:[{finish_reason:'tool_calls'}]});
const usage = frame({choices:[],usage:{completion_tokens:37}});
const done = 'data: [DONE]\n\n';
test('hold the completion sentinel until backend EOF while streaming content and counters', async () => {
  const body = token + finish + usage + done;
  for (const step of [1, 13, body.length*2]) {
    let output = '', first = 0;
    async function* backend() {
      const bytes = Buffer.from(body);
      for (let i=0; i<bytes.length; i+=step) yield bytes.subarray(i,i+step);
      // At this point a client seeing [DONE] can already disconnect.
      assert.equal(output, token + finish + usage);
    }
    const r = await relayStream(backend(), text => { output+=text; }, () => first++);
    assert.equal(r.terminal,done);
    assert.equal(first,1);
    assert.equal(r.finish,'tool_calls');
    assert.equal(r.usage.completion_tokens,37);
    assert.equal(r.backendId,'a');
  }
});
test('reject incomplete streams, errors and failed clients before returning success', async () => {
  for (const body of [token+finish,token+done,token+finish+frame({error:{message:'error'}})+done]) {
    await assert.rejects(relayStream([Buffer.from(body)],()=>{},()=>{}));
  }
  const cancel = new Error('cancelled');
  await assert.rejects(relayStream([Buffer.from(token+finish+done)],()=>{throw cancel;},()=>{}), cancel);
});

test('a backend disconnect after the sentinel is still a failure', async () => {
  async function* disconnect() {
    yield Buffer.from(token + finish + done);
    throw new Error('transport closed');
  }
  let sent = '';
  await assert.rejects(relayStream(disconnect(), text => { sent+=text; }, () => {}), /transport closed/);
  assert.equal(sent, token + finish);
});

test('reasoning and tool deltas start output once and a literal sentinel is harmless', async () => {
  const deltas = [{reasoning_content:'check'}, {tool_calls:[{index:0}]}, {content:'[DONE]'}];
  const wire = (deltas.map(delta => frame({choices:[{delta}]})).join('') +
    frame({choices:[{finish_reason:'length'}]}) + usage).replaceAll('\n','\r\n');
  let sent = '', count = 0;
  const result = await relayStream([Buffer.from(wire + 'data:[DONE]\r\n\r\n' + done)],
    text => { sent+=text; }, () => count++);
  assert.equal(count,1);
  assert.equal(sent,wire);
  assert.equal(result.finish,'length');
  assert.equal(result.usage.completion_tokens,37);
  assert.equal(result.terminal,done);
});
