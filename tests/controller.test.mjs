import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { readRequest } from '../src/controller.mjs';

function request(fields, headers = {}) {
  const data = Buffer.from(JSON.stringify({
    model: 'flash', messages: [{ role: 'user', content: '試驗' }], ...fields,
  }));
  const split = data.indexOf('試') + 1;
  const req = Readable.from([data.subarray(0, split), data.subarray(split)], { objectMode: false });
  req.headers = headers;
  return readRequest(req);
}

test('reject invalid jobs before model selection, including array-coerced roles and malformed tools', async () => {
  for (const fields of [{ model: ['flash'] }, { messages: [null] }, { tools: {} },
    { model: 'qwen', tools: [null] }, { max_tokens: 0 }, { model: 'qwen', max_tokens: 8193 },
    { reasoning_effort: 'none' }, { reasoning_effort: 'invalid' }])
    await assert.rejects(request(fields), { status: 400 });
  const chat = { 'x-pi-chat': '1' };
  await assert.rejects(request({ model: 'qwen' }, chat), { status: 400 });
  const job = await request({ reasoning_effort: 'none' }, chat);
  assert.equal(job.body.messages[0].content, '試驗');
  await assert.rejects(request({ messages: [{ role: 'user', content: '界'.repeat(1_340_000) }] }), { status: 413 });
});

test('decode project headers once and scope a shared session to the exact project', async () => {
  const project = path => request({}, {
    'x-pi-project': path, 'x-session-affinity': '01234567-89ab-cdef-0123-456789abcdef',
  });
  const encode = path => 'utf8:' + encodeURIComponent(path);
  const ascii = '/tmp/100%';
  assert.equal((await project(ascii)).session, (await project(encode(ascii))).session);
  const a = await project(encode('/tmp/試驗'));
  const b = await project(encode('/tmp/試驗 '));
  assert.notEqual(a.session, b.session);
  assert.equal(a.webSession, b.webSession);
  for (const path of ['relative', 'utf8:%', encode('/a\0b'), encode('/' + '界'.repeat(1400))])
    await assert.rejects(project(path), { status: 400 });
});
