import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const controller = 'http://127.0.0.1:30143';
const web = 'http://127.0.0.1:30142';

async function getJSON(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(2500) });
  assert.ok(response.ok, `${url} returned HTTP ${response.status}`);
  return response.json();
}

function assertIdle(status) {
  assert.equal(status.outstanding ?? 0, 0, 'controller has pending work');
  assert.equal(status.active, 0, 'controller has active inference requests');
  for (const [role, queued] of Object.entries(status.queued)) {
    assert.equal(queued, 0, `${role} has queued inference requests`);
  }
}

const before = await getJSON(controller + '/status');
assertIdle(before);
assert.match(before.phase, /ready$/, 'controller must be at a stable ready phase');

const [snapshot, webRoot, webState] = await Promise.all([
  getJSON(controller + '/monitor'),
  fetch(web + '/', { signal: AbortSignal.timeout(2500) }),
  getJSON(web + '/api/agent/running'),
]);
assert.ok(webRoot.ok, `Pi Web root returned HTTP ${webRoot.status}`);
assert.deepEqual(snapshot.rows.map((row) => row.role).sort(), ['flash', 'qwen']);

const child = spawn(resolve(root, 'service'), ['monitor'], {
  cwd: root,
  env: { ...process.env, NO_COLOR: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
let errors = '';
child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
child.stderr.setEncoding('utf8').on('data', (chunk) => { errors += chunk; });
const result = await new Promise((resolveExit, reject) => {
  const timeout = setTimeout(() => {
    child.kill('SIGTERM');
    reject(new Error('non-TTY monitor did not exit after one snapshot'));
  }, 6000);
  child.once('error', (error) => { clearTimeout(timeout); reject(error); });
  child.once('exit', (code, signal) => {
    clearTimeout(timeout);
    resolveExit({ code, signal });
  });
});
assert.equal(result.code, 0, `monitor exited ${result.signal ?? result.code}: ${errors}`);
for (const text of ['PI LOCAL', 'Flash-Next', 'Qwen4', 'Open Pi Web', web + '/', 'D Details', 'Context capacity', 'Pool estimate']) {
  assert.ok(output.includes(text), `monitor snapshot missing: ${text}`);
}

const after = await getJSON(controller + '/status');
assertIdle(after);
for (const key of ['phase', 'activeModel', 'pid', 'active', 'queued']) {
  assert.deepEqual(after[key], before[key], `monitor changed controller ${key}`);
}
assert.ok(Array.isArray(webState.runningSessionIds), 'Pi Web running-session API shape changed');
console.log('PASS: passive one-frame monitor, model panels, Pi Web endpoints, and unchanged idle controller');
