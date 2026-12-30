import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { Telemetry } from './telemetry.mjs';
import { relayStream } from './stream.mjs';
import { Cooling } from './cooling.mjs';
import { Power, pairable, profiles, dayCooling, thinkingBudget } from './power.mjs';

import { homedir } from 'node:os';

const root = import.meta.dirname;
const roles = JSON.parse(readFileSync(join(root, 'roles.json')));
for (const config of Object.values(roles)) {
  for (const [key, value] of Object.entries(config)) {
    if (key.endsWith('Path') && value.startsWith('~/')) config[key] = join(homedir(), value.slice(2));
  }
}
const queues = { flash: [], qwen: [] };
let backend, phase = 'starting', running = false, shuttingDown = false, loop;
let active = 0;
let lastError = null;
const now = () => performance.now() / 1000;
const jobs = new Map();
const telemetry = new Telemetry();
const models = {
  flash: { label: 'Qwen3.8 Flash-Next / Splash', quant: 'GSQ-RCO IQ3_S', mode: 'DFlash2', modelMax: 262144 },
  qwen: { label: 'Qwen4 / oMLX', quant: 'oQ4e', mode: 'native MTP', modelMax: 1048576 },
};
const modelStates = Object.fromEntries(Object.keys(roles).map((role) =>
  [role, { state: 'unloaded', since: now() }]));
const suspensionPath = join(root, 'state/model-suspension.json');
let suspension = { paused: false, roles: [] };
try { if (import.meta.main) suspension = JSON.parse(readFileSync(suspensionPath, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
let modelOperation = null;
const suspended = (role) => suspension.paused || suspension.roles.includes(role);
const runnable = (role) => !suspended(role) && queues[role].some((job) => !job.cancelled);
const resident = () => backend?.child.pid && backend.child.exitCode === null &&
  backend.child.signalCode === null ? backend : null;
const residentToken = () => {
  const instance = resident();
  return instance ? instance.role + ':' + instance.child.pid : '';
};
function saveSuspension(paused, roles) {
  const state = { paused, roles: [...new Set(roles)] };
  const temporary = suspensionPath + '.tmp';
  writeFileSync(temporary, JSON.stringify(state) + '\n', { mode: 0o600 });
  renameSync(temporary, suspensionPath);
  suspension = state;
}

if (suspended('flash')) phase = 'suspended';
let phaseSince = now(), handoff = null, errorRole = null;
function setPhase(value) {
  if (phase !== value) { phase = value; phaseSince = now(); }
}
function setState(role, state) {
  if (modelStates[role].state !== state) modelStates[role] = { state, since: now() };
}
function stage(job, value) {
  job.stage = value;
  job.stageSince = now();
}
function sessionReference(raw) {
  return typeof raw === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(raw)
    ? createHash('sha256').update(root).update('\0').update(raw.toLowerCase()).digest('hex').slice(0, 32)
    : null;
}
function scopedSessionReference(raw, projectRoot) {
  if (typeof raw !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(raw)) return null;
  const project = projectRoot === undefined ? root : resolve(projectRoot);
  return createHash('sha256').update(root).update('\0').update(project).update('\0')
    .update(raw.toLowerCase()).digest('hex').slice(0, 32);
}
function cacheIdentity(role, config) {
  // Keep the deployed BF16 namespace warm. Never restore it into a trial
  // with a different KV or recurrent-state representation.
  const precision = config.backend === 'splash' &&
    (config.kvFormat !== 'bf16' || config.stateFormat !== 'fp32' || config.cachedStates !== 'exact')
    ? [config.kvFormat, config.stateFormat, config.cachedStates] : undefined;
  return createHash('sha256').update(JSON.stringify({
    role, repository: config.repository, revision: config.revision,
    artifactFingerprint: config.artifactFingerprint,
    backend: config.backend, backendVersion: config.backendVersion,
    context: context(role), precision,
  })).digest('hex').slice(0, 24);
}

const log = (event, data = {}) => appendFileSync(join(root, 'logs/controller.jsonl'),
  JSON.stringify({ time: new Date().toISOString(), event, ...data }) + '\n');
const url = (role, route) => 'http://127.0.0.1:' + roles[role].port + route;
const jsonHeaders = { 'content-type': 'application/json' };
const context = (role) => roles[role].context ?? roles[role].input + roles[role].output;

const exec = promisify(execFile);
const makePower = () => new Power(window => log('power_window', window));
let power = makePower();
let changingProfile = false;
const coolingMode = name => name === 'battery' || name === 'night' ? 'default' : 'smart';

const cooling = new Cooling((error) => {
  console.error(error);
  log('cooling_error', { error });
}, { optional: process.env.PI_LOCAL_COOLING_OPTIONAL === '1' });
function updateCooling() {
  // Short conversations on the standard profile leave the fans under macOS
  // control. Keep any ongoing research hold and explicit maximum mode intact.
  const watchDay = power.mode === 'day' && active > 0;
  const busy = power.mode === 'day' ? dayCooling(active, power.sample?.temp, cooling.held) :
    [...jobs.values()].some(job => (!job.chat || power.mode === 'max') &&
      (job.admitted || (!job.cancelled && !suspended(job.role))));
  cooling.update(busy);
  // Keep the watchdog heartbeat through any pending ramp and the full cooldown.
  if (shuttingDown || coolingTimer || cooling.status.optional) return;
  if (watchDay || busy || cooling.held || cooling.updating || cooling.status.mode === 'max' || cooling.status.error)
    coolingTimer = setTimeout(() => { coolingTimer = null; updateCooling(); }, watchDay && !busy ? 350 : 1000);
}

async function assertHeadroom(role) {
  const { stdout: stats } = await exec('/usr/bin/vm_stat', { encoding: 'utf8', timeout: 3000 });
  const page = Number(stats.match(/page size of (\d+)/)?.[1]);
  const pages = ['free', 'inactive', 'speculative'].reduce((sum, field) =>
    sum + Number(stats.match(new RegExp('Pages ' + field + ':\\s+(\\d+)'))?.[1] || 0), 0);
  const gib = page * pages / 1024 ** 3;
  const minimum = role === 'flash' ? (roles.flash.backend === 'splash' ? 70 : 90) : 40;
  if (!Number.isFinite(gib) || gib < minimum) {
    throw new Error(role + ' 可回收内存约 ' + gib.toFixed(1) + ' GiB，启动需要 ' + minimum + ' GiB');
  }
}

const sampleBackend = (instance) => telemetry.read(instance, roles[instance.role].port);

async function unload() {
  if (!backend) return;
  const { child, role, exited } = backend;
  const started = now();
  setPhase('unloading ' + role);
  setState(role, 'unloading');
  log('unloading', { role, pid: child.pid });
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), role === 'flash' ? 20000 : 8000);
    try { await exited; } finally { clearTimeout(timer); }
  }
  backend = undefined;
  setState(role, 'unloaded');
  log('unloaded', { role, pid: child.pid, code: child.exitCode, signal: child.signalCode,
    elapsedSeconds: now() - started });
}

async function load(role, manual = false) {
  if (!manual && suspended(role)) throw new Error(role + ' is suspended');
  if (backend?.role === role && backend.child.exitCode === null && backend.child.signalCode === null) return;
  if (power.mode !== 'standard') await power.checkSource();
  await unload();
  setPhase('loading ' + role);
  setState(role, 'loading');
  if (shuttingDown) throw new Error('服务正在停止');
  // Give macOS a moment to reclaim device allocations after the previous process exits.
  for (let attempt = 0; ; attempt++) {
    try { await assertHeadroom(role); break; }
    catch (error) { if (attempt >= 6) { errorRole = role; setState(role, 'error'); throw error; } await sleep(500); }
  }
  if (shuttingDown) throw new Error('服务正在停止');
  const config = roles[role];
  // Never mistake a leftover backend for the child we are about to start.
  const probe = createServer();
  probe.listen(config.port, '127.0.0.1');
  try { await once(probe, 'listening'); }
  catch (error) { errorRole = role; setState(role, 'error'); throw error; }
  probe.close();
  if (shuttingDown) throw new Error('服务正在停止');
  const base = join(root, 'state', role);
  const cacheBase = join(base, 'cache', cacheIdentity(role, config));
  const modelCache = join(homedir(), 'Models', '.cache', 'pi-local', role);
  const sessionBank = join(base, 'session-bank', cacheIdentity(role, config));
  mkdirSync(modelCache, { recursive: true, mode: 0o700 });
  const host = ['--host', '127.0.0.1', '--port', String(config.port)];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(HF_|OMLX_|QW_|QWG_|HUGGINGFACE_|MLX_|PYTHON)/.test(key)));
  Object.assign(env, {
    HOME: base, CFFIXED_USER_HOME: base, XDG_CACHE_HOME: join(modelCache, 'xdg'),
    HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1',
    HF_HOME: modelCache, NO_PROXY: '127.0.0.1,localhost', PYTHONUNBUFFERED: '1'
  });
  let argv;
  if (config.backend === 'splash') {
    mkdirSync(sessionBank, { recursive: true, mode: 0o700 });
    const sampling = Object.entries(config.sampling)
      .flatMap(([name, value]) => ['--sampling-default', name + '=' + value]);
    argv = [config.binaryPath, 'serve',
      '--model', config.repository, '--model-dir', config.modelPath,
      '--mmproj', config.mmprojPath, '--draft-model', config.draftModelPath,
      '--max-context', String(context(role)), '--kv-format', config.kvFormat,
      '--state-format', config.stateFormat, '--cached-states', config.cachedStates,
      '--persistent-cache', '--cache-dir', sessionBank,
      '--max-cache-disk', config.ssdCacheLimit,
      '--cache-history-spacing', config.cacheHistorySpacing,
      // Splash's --reasoning-effort overrides even explicit Pi requests.
      '--default-reasoning-effort', config.reasoningEffort, ...sampling,
      '--served-model-name', role, '--announce-served-name',
      '--no-webui', '--offline', ...host];
  } else if (config.backend === 'omlx') {
    env.PYTHONPATH = join(root, 'overlay');
    writeFileSync(join(base, 'model_settings.json'), JSON.stringify({ version: 3, models: { qwen: {
      enable_thinking: config.thinking, max_context_window: context(role), max_tokens: config.output,
      temperature: config.sampling.temperature, top_p: config.sampling.top_p, top_k: config.sampling.top_k,
      repetition_penalty: config.sampling.repetition_penalty, presence_penalty: config.sampling.presence_penalty,
      is_pinned: true, dflash_enabled: false, mtp_enabled: true, mtp_adaptive_max_depth: 3,
      vlm_mtp_enabled: false, specprefill_enabled: false, trust_remote_code: true, qwen4_ple_ssd_offload: false
    } } }, null, 2) + '\n', { mode: 0o600 });
    argv = [join(root, 'venv/bin/python'), join(root, 'omlx-monitor.py'), 'serve',
      '--base-path', base, '--model-dir', join(base, 'models'), ...host,
      '--paged-ssd-cache-dir', join(cacheBase, 'paged'),
      '--paged-ssd-cache-max-size', '24GB', '--hot-cache-max-size', '4GB',
      '--hot-cache-write-through',
      '--max-concurrent-requests', String(config.cap), '--memory-guard', 'safe', '--log-level', 'debug', '--headless'];
  } else {
    throw new Error('Unsupported backend for ' + role + ': ' + config.backend);
  }
  const logfile = join(root, 'logs', role + '-' + Date.now() + '.log');
  const fd = openSync(logfile, 'a', 0o600);
  const child = spawn(argv[0], argv.slice(1), { cwd: root, env, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  const exited = new Promise((resolve) => {
    child.once('exit', resolve);
    child.once('error', (error) => { log('spawn_error', { role, error: error.message }); resolve(); });
  });
  const instance = { role, backend: config.backend, child, exited, logfile, started: now() };
  backend = instance;
  void exited.then(() => {
    if (backend === instance && modelStates[role].state !== 'unloading') {
      errorRole = role;
      setState(role, 'error');
      setPhase('error');
    }
  });
  log('loading', { role, pid: child.pid, logfile, context: context(role), cap: config.cap });
  const loadStarted = now();
  const deadline = Date.now() + (role === 'flash' ? 240000 : 120000);
  try {
    while (Date.now() < deadline && !shuttingDown && child.pid &&
      child.exitCode === null && child.signalCode === null) {
      try {
        const response = await fetch(url(role, '/v1/models'), { signal: AbortSignal.timeout(900) });
        if (response.ok && (await response.json()).data.some((entry) => entry.id === role)) {
          setPhase(role + ' ready');
          setState(role, 'ready');
          errorRole = null;
          lastError = null;
          log('ready', { role, pid: child.pid, loadSeconds: now() - loadStarted });
          return;
        }
      } catch {}
      await sleep(300);
    }
    throw new Error(role + ' 加载失败。日志 ' + logfile);
  } catch (error) {
    await unload();
    errorRole = role;
    setState(role, 'error');
    throw error;
  }
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function post(role, route, body, id, signal) {
  const timeout = AbortSignal.timeout(900000);
  return fetch(url(role, route), {
    method: 'POST', headers: { ...jsonHeaders, 'x-request-id': id,
      ...(typeof body.session_id === 'string' ? { 'x-session-affinity': body.session_id } : {}) },
    body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  });
}

async function postRecoverable(role, route, body, id, signal) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await post(role, route, body, id, signal);
      if (response.ok || response.status < 500) return response;
      lastError = new HttpError(response.status, (await response.text()).slice(0, 700));
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
    }
    if (attempt === 0) await sleep(300);
  }
  throw lastError;
}

// Reject invalid budgets before queue admission or an expensive model swap.
function outputBudget(role, body) {
  const maxTokens = body.max_tokens ?? body.max_completion_tokens ?? roles[role].output;
  if (!Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new HttpError(400, 'max_tokens 必须为正整数');
  }
  if (maxTokens > roles[role].output) {
    throw new HttpError(400, 'max_tokens exceeds the configured ' + role + ' output budget of ' + roles[role].output);
  }
  return maxTokens;
}

// Validate before queue admission. A malformed request must never swap or restart a model.
export async function readRequest(req) {
  let payload = '', bytes = 0;
  req.setEncoding('utf8');
  for await (const part of req) {
    bytes += Buffer.byteLength(part);
    if (bytes > 4_000_000) throw new HttpError(413, 'Request exceeds 4 MB');
    payload += part;
  }
  const body = JSON.parse(payload);
  const role = body?.model;
  if (typeof role !== 'string' || !Object.hasOwn(roles, role) ||
      !Array.isArray(body.messages) || !body.messages.length ||
      body.messages.some(message => typeof message?.role !== 'string')) {
    throw new HttpError(400, 'Provide flash or qwen and a non-empty list of messages with roles');
  }
  if (body.tools != null && (!Array.isArray(body.tools) ||
      body.tools.some(tool => typeof tool?.function?.name !== 'string'))) {
    throw new HttpError(400, 'Expected an array of named function tools');
  }
  let project = req.headers['x-pi-project'];
  if (project?.startsWith('utf8:')) {
    try { project = decodeURIComponent(project.slice(5)); }
    catch { throw new HttpError(400, 'Invalid project path encoding'); }
  }
  if (project !== undefined && (!isAbsolute(project) || project.includes('\0') || Buffer.byteLength(project) > 4096))
    throw new HttpError(400, 'x-pi-project must be an absolute project path of at most 4 KiB');
  const chat = req.headers['x-pi-chat'] === '1';
  if (chat && (role !== 'flash' || project !== undefined || body.tools || body.tool_choice))
    throw new HttpError(400, 'Chat accepts plain Flash messages only');
  const effort = body.reasoning_effort ?? roles[role].reasoningEffort;
  if (role === 'flash' && !['low', 'medium', 'high', 'xhigh'].includes(effort) && !(chat && effort === 'none'))
    throw new HttpError(400, 'Invalid Flash reasoning effort');
  const raw = req.headers['x-session-affinity'];
  return { role, body, chat, maxTokens: outputBudget(role, body),
    session: scopedSessionReference(raw, project), webSession: sessionReference(raw) };
}

function buildPayload(job) {
  const { role, body } = job;
  const config = roles[role];
  const payload = { model: role, messages: body.messages, stream: body.stream === true,
    max_tokens: job.maxTokens, ...config.sampling };
  if (job.session) payload.session_id = job.session;
  if (config.backend === 'splash' && job.session) {
    payload.user = job.session;
    // Splash 1.8 partitions reusable prefixes by salt, not by user/session_id.
    payload.cache_salt = job.session;
  }
  if (role === 'flash') {
    const effort = body.reasoning_effort ?? config.reasoningEffort;
    payload.enable_thinking = effort !== 'none';
    payload.reasoning_effort = effort;
    // Leave room for the visible answer or a tool call even on hard tasks.
    if (config.backend === 'splash' && payload.enable_thinking && job.maxTokens >= 128) {
      payload.thinking_token_budget = thinkingBudget(power.mode, job);
    }
  } else {
    // Delegated code/data tasks need the output budget for the answer, not hidden
    // reasoning. Other Qwen clients retain the configured thinking default.
    payload.chat_template_kwargs = { enable_thinking: body.enable_thinking === false ? false : config.thinking };
  }
  for (const field of ['tools', 'tool_choice', 'parallel_tool_calls', 'stop']) {
    if (body[field] !== undefined) payload[field] = body[field];
  }
  if (typeof payload.stop === 'string') payload.stop = [payload.stop];
  if (body.smoke === true || (job.chat && body.precise === true)) {
    Object.assign(payload, { temperature: 0, top_p: 1, top_k: 1 });
    if (role === 'flash') payload.seed = 42;
  }
  if (payload.stream) payload.stream_options = { include_usage: true };
  return payload;
}

function reply(res, status, data) {
  if (!res.destroyed && !res.writableEnded) {
    res.writeHead(status, jsonHeaders);
    res.end(JSON.stringify(data));
  }
}

async function admit(job, checkPair = false) {
  const { role, id } = job;
  const waitsMs = {};
  if (power.mode !== 'standard') {
    stage(job, 'waiting for power profile');
    try { await power.admit(() => shuttingDown || job.cancelled, waitsMs, checkPair); }
    catch (error) {
      log('admission_error', { id, role, waitsMs, error: error.message });
      job.error = new HttpError(503, error.message); return;
    }
    if (job.cancelled) log('admission_cancelled', { id, role, waitsMs });
  }
  if (shuttingDown) { job.error = new HttpError(503, 'Controller stopping'); return; }
  if (!job.cancelled) return waitsMs;
}

async function runJob(job, waitsMs) {
  if (!waitsMs || job.cancelled) return;
  const { role, id, res } = job;
  const started = now();
  active++;
  job.admitted = true;
  try {
    updateCooling();
    stage(job, role === 'qwen' ? 'token check' : 'backend wait');
    log('admitted', { id, role, active, waiting: queues[role].length, pid: backend.child.pid,
      admissionMs: Math.round((started - job.created) * 1000), waitsMs });
    const payload = buildPayload(job);
    if (role === 'qwen') {
      const countBody = { model: role, messages: payload.messages, tools: payload.tools,
        chat_template_kwargs: payload.chat_template_kwargs };
      const counted = await postRecoverable(role, '/tokenize', countBody, id, job.abortController.signal);
      if (!counted.ok) throw new HttpError(counted.status, '分词检查失败 ' + (await counted.text()).slice(0, 500));
      const counts = await counted.json();
      const tokens = counts.input_tokens ?? counts.count;
      if (!Number.isInteger(tokens)) throw new Error('后端未返回有效输入 token 数');
      if (tokens > roles[role].input) {
        throw new HttpError(400, role + ' 输入为 ' + tokens + ' tokens，上限 ' + roles[role].input + '。请缩短消息或对话历史。');
      }
      job.input = tokens;
    }
    if (job.cancelled) return;
    stage(job, 'backend wait');
    const { messages, tools, ...settings } = payload;
    log('backend_request', { id, role, tokens: job.input ?? null, messages: messages.length,
      tools: tools?.map((tool) => tool.function.name) ?? [], settings,
      ...(tools?.some((tool) => tool.function.name === 'delegate_qwen') ?
        { delegationSchema: tools.find((tool) => tool.function.name === 'delegate_qwen').function.parameters } : {}),
      overridden: Object.keys(roles[role].sampling).filter((key) => job.body[key] !== undefined &&
        job.body[key] !== settings[key]) });
    const response = await postRecoverable(role, '/v1/chat/completions', payload, id, job.abortController.signal);
    if (!response.ok) throw new HttpError(response.status, (await response.text()).slice(0, 700));
    if (!payload.stream) {
      job.result = await response.json();
      if (job.result.error || !job.result.choices?.length) {
        throw new Error(job.result.error?.message || '后端未返回模型回复');
      }
      job.usage = job.result.usage;
      log('backend_complete', { id, role, backendId: job.result.id,
        finish: job.result.choices[0].finish_reason, usage: job.result.usage });
      return;
    }
    if (role === 'flash' && !job.cancelled) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-local-turn-id': id });
    }
    const chunks = [];
    const { backendId, finish, usage, terminal } = await relayStream(response.body, async text => {
      if (job.cancelled) return;
      if (role === 'qwen') chunks.push(text);
      else if (!res.write(text)) {
        await once(res, 'drain', { signal: AbortSignal.any([
          job.abortController.signal, AbortSignal.timeout(15000)
        ]) });
      }
    }, () => {
      job.firstOutput = now();
      stage(job, 'output received');
    });
    chunks.push(terminal);
    log('backend_complete', { id, role, backendId, finish, usage });
    job.usage = usage;
    job.chunks = chunks;
  } catch (error) {
    // Both Pi and Chat can close a Flash stream deliberately. A local
    // AbortError is not a transport failure. Keep genuine backend errors
    // on the normal recovery path, even when a client has disconnected.
    if (role === 'flash' && job.cancelled && job.abortController.signal.aborted &&
        error.name === 'AbortError' && resident()?.role === role) {
      log('client_abort', { id, role, pid: backend.child.pid });
      return;
    }
    job.error = error;
    log('job_error', { id, role, error: error.message });
  } finally {
    active--;
    power.finish((now() - started) * 1000);
    job.admitted = false;
    updateCooling();
    stage(job, 'draining');
    if (role === 'flash' && backend?.role === role && job.usage) void sampleBackend(backend).catch(() => {});
    stage(job, role === 'qwen' ? 'awaiting Flash-Next' : 'replying');
    log('drained', { id, role, active, cancelled: job.cancelled });
  }
}

function finishJob(job, phaseError) {
  jobs.delete(job.id);
  if (job.cancelled || job.res.destroyed) return;
  const { res, id } = job;
  const error = job.error ?? phaseError;
  if (error) {
    if (res.headersSent) {
      res.end('data: ' + JSON.stringify({ error: { message: error.message } }) + '\n\ndata: [DONE]\n\n');
    } else reply(res, error.status || 503, { error: { message: error.message }, turn_id: id });
  } else if (job.chunks) {
    if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream', 'x-local-turn-id': id });
    res.end(job.chunks.join(''));
  } else {
    reply(res, 200, { ...job.result, local_turn_id: id });
  }
}

async function changeModel(action, role, expected) {
  if (residentToken() !== expected) throw new HttpError(409, 'Residency changed. Select the model again.');
  const previous = resident()?.role;
  if (action === 'unload' ? previous !== role : previous === role) {
    throw new HttpError(409, 'Residency changed. Select the model again.');
  }
  if (previous) {
    // Include Pi Web turns between model calls, when the inference queue can be idle.
    let web;
    try {
      const response = await fetch('http://127.0.0.1:30142/api/agent/running', { signal: AbortSignal.timeout(1100) });
      if (response.ok) web = await response.json();
    } catch {}
    if (!Array.isArray(web?.runningSessionIds)) throw new HttpError(503, 'Could not verify that Pi Web is idle.');
    const heldSessions = new Set(action === 'load' && suspended(role) ?
      queues[role].filter((job) => !job.cancelled && job.webSession).map((job) => job.webSession) : []);
    if (web.runningSessionIds.some((id) => !heldSessions.has(sessionReference(id))) ||
      web.subagentsActiveSessionIds?.length || Object.keys(roles).some(runnable)) {
      throw new HttpError(409, 'Pi has active or queued requests. Try again when idle.');
    }
    if (shuttingDown || residentToken() !== expected) throw new HttpError(409, 'Controller state changed. Try again.');
  }
  saveSuspension(true, previous ? [...suspension.roles, previous] : suspension.roles);
  if (action === 'unload') {
    await unload();
    errorRole = null;
    lastError = null;
    setPhase('suspended');
  } else {
    await load(role, true);
    try { saveSuspension(false, suspension.roles.filter((item) => item !== role)); }
    catch (error) { await unload(); throw error; }
  }
}

function next(role) {
  while (queues[role].length) {
    const job = queues[role].shift();
    if (!job.cancelled) return job;
  }
}

async function runQueue() {
  try {
    if (modelOperation) {
      const { action, role, expected, res } = modelOperation;
      try {
        await changeModel(action, role, expected);
        const { rows, resident, phase, phaseAge, activeModel } = monitorSnapshot(null);
        reply(res, 200, { rows, resident, phase, phaseAge, activeModel });
      } catch (error) {
        if (!error.status) {
          lastError = error.message;
          setPhase('error');
        }
        reply(res, error.status ?? 500, { error: { message: error.message } });
      } finally {
        modelOperation = null;
      }
    }
    while (!shuttingDown) {
      if (runnable('qwen')) {
        handoff = 'Flash-Next -> Qwen4';
        const completed = [];
        let failure;
        try {
          await load('qwen');
          handoff = null;
          const inFlight = new Set();
          let admitted = 0;
          while (!shuttingDown) {
            const cap = profiles[power.mode].duty < 1 ? 1 : roles.qwen.cap;
            while (inFlight.size < cap && admitted < 8) {
              const job = next('qwen');
              if (!job) break;
              completed.push(job);
              admitted++;
              setPhase('qwen running');
              setState('qwen', 'working');
              const work = admit(job).then(waits => runJob(job, waits)).then(() => inFlight.delete(work));
              inFlight.add(work);
            }
            if (!inFlight.size) break;
            // Admit a second task even when it arrives after the first has
            // started decoding; do not wait for a whole batch to finish.
            await Promise.race([...inFlight, sleep(100)]);
            if (completed.some((job) => job.error && !job.error.status)) {
              await Promise.all(inFlight);
              // If the transport dropped, process exit is the drain boundary.
              await unload();
              break;
            }
          }
          await Promise.all(inFlight);
        } catch (error) {
          failure = error;
          completed.push(...queues.qwen.splice(0));
          log('phase_error', { role: 'qwen', error: error.message });
        }
        handoff = suspended('flash') ? null : 'Qwen4 -> Flash-Next';
        if (handoff && backend?.role === 'qwen') {
          setPhase('draining qwen');
          setState('qwen', 'draining');
          await sampleBackend(backend).catch(() => {});
        }
        if (handoff) {
          try { await load('flash'); }
          catch (error) { failure ||= error; lastError = error.message; setPhase('error'); }
        } else if (backend?.role === 'qwen') {
          setState('qwen', 'ready');
          setPhase('qwen ready');
        } else {
          setPhase('suspended');
        }
        handoff = null;
        for (const job of completed) finishJob(job, failure);
      }
      const job = suspended('flash') ? null : next('flash');
      if (job) {
        const batch = [job];
        try {
          stage(job, 'waiting for model');
          await load('flash');
          const sketch = job.body.branch === true && job.chat;
          if (sketch && !queues.flash.length) await sleep(8);
          // The queue and power state can change during admission. Skip
          // optional sketches instead of paying for two serial generations.
          const sibling = () => pairable(job, queues.flash[0], roles.flash.cap);
          const waits = sketch && !sibling() ? null : await admit(job, sketch);
          if (sketch && !job.cancelled && !job.error) {
            if (waits && power.status.pairing && sibling()) batch.push(queues.flash.shift());
            else job.error = new HttpError(409, 'No parallel sketch available');
          }
          if (waits && !job.error) {
            setPhase('flash running');
            setState('flash', 'working');
            // Both lanes must drain before a failed transport can trigger a reload.
            await Promise.all(batch.map(item => runJob(item, waits).catch(error => { item.error = error; })));
          }
        } catch (error) { job.error = error; lastError = error.message; setPhase('error'); }
        if (batch.some(j => j.error && !j.error.status)) {
          await unload();
          try { await load('flash'); } catch (error) { lastError = error.message; setPhase('error'); }
        } else if (backend?.role === 'flash') {
          setPhase('flash ready');
          setState('flash', 'ready');
        }
        for (const item of batch) finishJob(item);
        continue;
      }
      if (runnable('qwen')) continue;
      if (!backend && !suspended('flash')) {
        try { await load('flash'); }
        catch (error) { lastError = error.message; setPhase('error'); log('startup_error', { error: error.message }); }
        if (runnable('flash') || runnable('qwen')) continue;
      }
      break;
    }
  } finally {
    running = false;
    power.idle();
  }
}

function schedule() {
  if (!running && !shuttingDown) {
    power.wake();
    running = true;
    loop = runQueue().catch((error) => { lastError = error.message; setPhase('error'); log('controller_error', { error: error.message }); });
  }
}

function monitorSnapshot(engine) {
  const at = now();
  const instance = resident();
  const phases = { decode: 'generating', prefill: 'prefilling' };
  const rows = Object.entries(roles).map(([role, config]) => {
    const live = backend?.role === role ? engine : null;
    const state = modelStates[role];
    const working = state.state === 'working' ? phases[live?.phase] ?? 'working' :
      backend?.role !== role && suspended(role) && state.state !== 'loading' ? 'suspended' : state.state;
    if (state.observed !== working) {
      state.observed = working;
      state.observedSince = working === state.state ? state.since : at;
    }
    const work = [];
    for (const job of jobs.values()) {
      if (job.role !== role) continue;
      const sequence = live?.sequences?.find((row) => row.ref === job.id);
      const soloPhase = role === 'flash' && active === 1 && job.admitted && live?.phase !== 'idle' ? live?.phase : null;
      const tokenUsage = job.usage;
      work.push({ id: job.id.slice(0, 8), session: job.session,
        phase: job.cancelled ? 'cancelled/draining' : sequence?.phase ?? soloPhase ?? (job.stage === 'queued' && suspended(role) ? 'waiting for resume' : job.stage),
        elapsed: at - job.created, phaseAge: at - job.stageSince,
        input: sequence?.input ?? tokenUsage?.prompt_tokens ?? (soloPhase ? live.promptTokens : null) ?? job.input,
        inputSource: sequence || tokenUsage || (soloPhase && live.promptTokens != null) ? 'engine' : job.input == null ? null : 'token check',
        output: sequence?.output ?? tokenUsage?.completion_tokens ?? (soloPhase === 'prefill' ? 0 : null),
        cached: sequence?.cached ?? tokenUsage?.prompt_tokens_details?.cached_tokens ??
          (role === 'flash' && job.input != null ? 0 : null),
        prefill: sequence?.phase === 'prefill' ? sequence.prefill : null,
        decode: sequence?.decode,
      });
    }
    return { role, ...models[role], backend: config.backend, backendVersion: config.backendVersion,
      state: working, age: at - state.observedSince,
      cap: config.cap, inputBudget: config.input, context: live?.context ?? null, contextTarget: context(role),
      pid: instance?.role === role ? instance.child.pid : null,
      admitted: [...jobs.values()].filter((job) => job.role === role && job.admitted).length,
      queued: queues[role].filter((job) => !job.cancelled).length,
      decoding: live?.decoding ?? (['suspended', 'unloaded', 'loading', 'error'].includes(working) ? 0 : null),
      work, engine: live ? {
        ...live, sequences: live.sequences?.map(({ id, phase, elapsed, input, output, cached, decode, prefill, ref }) =>
          ({ id: id.slice(0, 8), phase, elapsed, input, output, cached, decode, prefill, matched: Boolean(ref) })),
      } : null,
    };
  });
  return { phase, phaseAge: at - phaseSince, activeModel: instance?.role ?? null,
    handoff, errorRole, cooling: cooling.status, rows, resident: residentToken(), modelOperation: modelOperation &&
      { action: modelOperation.action, role: modelOperation.role }, summaries: telemetry.summaries() };
}

const server = createServer(async (req, res) => {
  const { method, url: route } = req;
  if (!/^127\.0\.0\.1:30143$/.test(req.headers.host ?? '') || req.headers.origin) {
    return reply(res, 403, { error: { message: '仅接受本机服务请求' } });
  }
  if (method === 'GET' && route === '/status') {
    await power.refreshEnergy();
    return reply(res, 200, { phase, controllerPid: process.pid, activeModel: backend?.role ?? null, pid: backend?.child.pid ?? null,
      backendLog: backend?.logfile ?? null, active, outstanding: jobs.size, queued: Object.fromEntries(
        Object.entries(queues).map(([role, jobs]) => [role, jobs.filter((job) => !job.cancelled).length])),
      cooling: cooling.status,
      lastError, roles, suspension, power: power.status });
  }
  if (method === 'POST' && changingProfile) return reply(res, 503, { error: { message: 'Profile change in progress' } });
  if (method === 'POST' && route?.startsWith('/profile?')) {
    const mode = new URLSearchParams(route.slice('/profile?'.length)).get('mode');
    if (!Object.hasOwn(profiles, mode)) return reply(res, 400, { error: 'Unknown power profile' });
    if (running || shuttingDown || jobs.size || modelOperation || !cooling.status.ready && !cooling.status.optional)
      return reply(res, 409, { error: 'Select a profile while idle' });
    changingProfile = true;
    const next = mode === power.mode ? power : makePower();
    try {
      next.select(mode);
      await Promise.all([next.checkSource(), next.refreshEnergy()]);
      if (!cooling.status.optional && cooling.status.mode !== coolingMode(mode)) await cooling.select(coolingMode(mode));
      if (next !== power) {
        power.stop();
        power = next;
      }
      log('power_profile', { mode });
      if (!backend && !suspended('flash')) schedule();
      return reply(res, 200, power.status);
    } catch (error) { return reply(res, 503, { error: error.message }); }
    finally {
      if (next !== power) next.stop();
      changingProfile = false;
      if (!running) power.idle();
      updateCooling();
    }
  }
  if (method === 'GET' && route === '/v1/models') {
    return reply(res, 200, { object: 'list', data: Object.keys(roles).map(id =>
      ({ id, object: 'model', created: 0, owned_by: 'local' })) });
  }
  if (method === 'GET' && route === '/cooling/status') {
    return reply(res, cooling.status.error ? 503 : 200, cooling.status);
  }
  if (method === 'POST' && route?.startsWith('/cooling?')) {
    const query = new URLSearchParams(route.slice('/cooling?'.length));
    const mode = query.get('mode');
    if (!['default', 'smart', 'max'].includes(mode)) {
      return reply(res, 400, { error: { message: 'Cooling mode must be default, smart or max.' } });
    }
    if (shuttingDown || !cooling.status.ready) {
      return reply(res, 503, { error: { message: cooling.status.error ?? 'Cooling is unavailable.' } });
    }
    try { reply(res, 200, await cooling.select(mode)); updateCooling(); }
    catch (error) { reply(res, error.status ?? 500, { error: { message: error.message } }); }
    return;
  }
  if (method === 'GET' && route === '/monitor') {
    const instance = backend;
    const observable = instance && !['loading', 'unloading', 'error'].includes(modelStates[instance.role].state);
    const sample = observable ? await sampleBackend(instance).catch(() => null) : null;
    return reply(res, 200, monitorSnapshot(backend === instance ? sample : null));
  }
  if (method === 'POST' && route?.startsWith('/model-residency?')) {
    const query = new URLSearchParams(route.slice('/model-residency?'.length));
    const { action, role, expected } = Object.fromEntries(query);
    if (!['load', 'unload'].includes(action) || !Object.hasOwn(roles, role) || expected === undefined) {
      return reply(res, 400, { error: { message: 'Provide a model, action and expected residency.' } });
    }
    if (running || shuttingDown || Object.keys(roles).some(runnable)) {
      return reply(res, 409, { error: { message: 'Controller is busy. Try again when idle.' } });
    }
    modelOperation = { action, role, expected, res };
    schedule();
    return;
  }
  if (method !== 'POST' || route !== '/v1/chat/completions') return reply(res, 404, {});
  if (power.child && power.error) return reply(res, 503, { error: { message: power.error } });
  if (shuttingDown) return reply(res, 503, { error: { message: '服务正在停止' } });
  if ((!cooling.status.ready && !cooling.status.optional) || cooling.status.error) {
    return reply(res, 503, { error: { message: cooling.status.error ?? 'Cooling is initialising.' } });
  }
  try {
    const { role, body, maxTokens, chat, session, webSession } = await readRequest(req);
    const id = randomUUID();
    if (shuttingDown) throw new HttpError(503, 'Controller stopping');
    if (chat && suspended(role)) throw new HttpError(409, 'Flash is suspended');
    if (changingProfile) throw new HttpError(503, 'Profile change in progress');
    if (res.destroyed) return;
    const job = { body, res, role, id, maxTokens, chat, cancelled: false, abortController: new AbortController(), created: now(),
      session, webSession };
    stage(job, 'queued');
    jobs.set(id, job);
    const reference = req.headers['x-pi-turn'];
    res.once('close', () => {
      if (!res.writableEnded) {
        job.cancelled = true;
        job.abortController.abort();
        if (!job.admitted) {
          jobs.delete(id);
          const index = queues[role].indexOf(job);
          if (index !== -1) queues[role].splice(index, 1);
        }
        log('cancelled', { id, role });
      }
    });
    queues[role].push(job);
    updateCooling();
    log('queued', { id, role, waiting: queues[role].filter((item) => !item.cancelled).length,
      ...(job.session ? { session: job.session } : {}),
      ...(typeof reference === 'string' && /^[a-f0-9-]{36}$/.test(reference) ? { piTurn: reference } : {}) });
    schedule();
  } catch (error) {
    reply(res, error.status ?? 400, { error: { message: error.message } });
  }
});
let coolingTimer;
if (import.meta.main) server.listen(30143, '127.0.0.1', async () => {
  try {
    power.select(process.env.PI_LOCAL_PROFILE || 'standard');
    await cooling.start(coolingMode(power.mode));
    if (!shuttingDown) {
      schedule();
    }
  } catch (error) {
    setPhase('error');
    lastError = error.message;
  }
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  power.stop();
  clearTimeout(coolingTimer);
  const restoration = cooling.stop().catch(() => { process.exitCode = 1; });
  server.close();
  for (const job of [...queues.flash.splice(0), ...queues.qwen.splice(0)]) {
    finishJob(job, new Error('服务正在停止'));
  }
  // Stop the child to interrupt outstanding IO, then wait for the scheduler to finish.
  const child = backend?.child;
  if (child) child.kill('SIGTERM');
  const kill = setTimeout(() => child?.kill('SIGKILL'), 8000);
  try { await loop; await unload(); } finally { clearTimeout(kill); server.closeAllConnections(); }
  await restoration;
  log('stopped', { coolingError: cooling.status.error });
}
if (import.meta.main) {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, shutdown);
}
