import { performance } from 'node:perf_hooks';

const rate = (value) => Number.isFinite(value) && value > 0 ? value : null;
const measuredRate = (value) => Number.isFinite(value) && value >= 0 ? value : null;
const clock = () => performance.now() / 1000;
const retained = 300;

export async function getJSON(url, timeout = 650) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    if (response.ok) return await response.json();
  } catch {}
  return null;
}

async function getText(url, timeout = 650) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    if (response.ok) return await response.text();
  } catch {}
  return null;
}

function metricValue(lines, name) {
  const prefix = name + ' ';
  const raw = lines.find(row => row.startsWith(prefix))?.slice(prefix.length).trim();
  return raw && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

// Accepted-count deltas on the same process and request. Reset on a new
// generation, missing sample, idle, counter rollback or a long polling gap.
export class RateWindow {
  points = [];
  update(key, count, now) {
    const previous = this.points.at(-1);
    if (!Number.isFinite(count) || (previous && (key !== previous.key ||
      count < previous.count || now <= previous.now || now - previous.now > 3))) {
      this.points = [];
    }
    if (!Number.isFinite(count)) return null;
    this.points.push({ key, count, now });
    this.points = this.points.filter((point) => now - point.now <= 3);
    const first = this.points[0];
    const elapsed = now - first.now;
    return elapsed >= 0.5 ? measuredRate((count - first.count) / elapsed) : null;
  }
}

export class History {
  rows = new Map();
  last = {};
  nextSweep = 0;
  add(key, at, values) {
    // Completions arrive even when nobody opens the monitor.
    if (at >= this.nextSweep) {
      for (const [id, row] of this.rows) if (at - row.at > retained) this.rows.delete(id);
      this.nextSweep = at + 60;
    }
    if (this.rows.has(key)) return;
    // Always use the controller's monotonic timeline for retention.
    const sample = { ...values, at };
    this.rows.set(key, sample);
    for (const metric of ['prefill', 'decode']) {
      if (rate(sample[metric]) && at >= (this.last[metric]?.at ?? -Infinity)) {
        this.last[metric] = sample;
      }
    }
  }
  read(now) {
    const prefill = [], decode = [];
    for (const [key, sample] of this.rows) {
      if (now - sample.at > retained) {
        this.rows.delete(key);
        continue;
      }
      if (rate(sample.prefill)) prefill.push(sample.prefill);
      if (rate(sample.decode)) decode.push(sample.decode);
    }
    const last = Object.fromEntries(Object.entries(this.last).map(([metric, sample]) =>
      [metric, { ...sample, age: Math.max(0, now - sample.at) }]));
    return { last, five: {
      prefill: prefill.length ? prefill.reduce((sum, value) => sum + value, 0) / prefill.length : null,
      decodeMin: decode.length ? Math.min(...decode) : null,
      decodeMax: decode.length ? Math.max(...decode) : null,
      prefillSamples: prefill.length, decodeSamples: decode.length,
    } };
  }
}

export class Telemetry {
  history = { flash: new History(), qwen: new History() };

  async read(backend, port) {
    if (backend.monitorPoll) return backend.monitorPoll;
    backend.monitorPoll = this.sample(backend, port).finally(() => { backend.monitorPoll = null; });
    return backend.monitorPoll;
  }

  async sample(backend, port) {
    const origin = 'http://127.0.0.1:' + port;
    if (backend.role === 'flash') {
      const [text, status] = await Promise.all([
        getText(origin + '/metrics'), getJSON(origin + '/status'),
      ]);
      if (!text || !status?.ready) return null;
      const metrics = text.split('\n').filter(line => line.startsWith('splash_'));
      const completed = metricValue(metrics, 'splash_requests_completed_total');
      const prefill = metricValue(metrics, 'splash_prefill_tokens_per_second');
      const decode = metricValue(metrics, 'splash_decode_tokens_per_second');
      if (completed !== null && completed !== backend.splashCompleted && completed > 0) {
        this.history.flash.add(backend.started + '/splash/' + completed, clock(), {
          id: 'splash-' + completed, prefill: rate(prefill), decode: rate(decode),
        });
      }
      backend.splashCompleted = completed;
      const prefilling = metricValue(metrics, 'splash_scheduler_prefilling');
      const decoding = metricValue(metrics, 'splash_scheduler_decoding');
      const isDecoding = decoding > 0;
      const phase = isDecoding ? 'decode' : prefilling > 0 ? 'prefill' : prefilling === 0 && decoding === 0 ? 'idle' : null;
      const memory = metricValue(metrics, 'splash_memory_current_bytes');
      return {
        phase, decoding,
        livePrefill: prefilling > 0 ? measuredRate(prefill) : null,
        liveDecode: isDecoding ? measuredRate(decode) : null,
        livePrefillState: prefilling === null ? 'unavailable' : prefilling > 0 ? 'measured' : 'idle',
        liveDecodeState: decoding === null ? 'unavailable' : isDecoding ? 'measured' : 'idle',
        context: status.maximum_context_tokens,
        resident: memory, allocation: memory,
      };
    }

    const previous = backend.omlxSample;
    const [sample, status] = await Promise.all([
      getJSON(origin + '/_pi_monitor'),
      !previous || clock() - previous.at >= 5 ? getJSON(origin + '/api/status') : previous.status,
    ]);
    if (!previous || clock() - previous.at >= 5) backend.omlxSample = { at: clock(), status };
    if (!sample) {
      backend.rates?.clear();
      return status ? { allocation: status.model_memory_used,
        livePrefillState: 'unavailable', liveDecodeState: 'unavailable' } : null;
    }
    const now = clock();
    for (const record of sample.completed) {
      const { age, at: backendTime, ...fields } = record;
      if (Number.isFinite(age) && Number.isFinite(backendTime)) {
        this.history.qwen.add(backend.started + '/' + record.id, now - age, fields);
      }
    }
    const rates = backend.rates ??= new Map();
    const decoding = sample.sequences.filter((row) => row.phase === 'decode');
    const liveIds = new Set(decoding.map((row) => row.id));
    if (decoding.length) liveIds.add('combined');
    for (const id of rates.keys()) if (!liveIds.has(id)) rates.delete(id);
    const update = (id, count) => {
      if (!rates.has(id)) rates.set(id, new RateWindow());
      return rates.get(id).update(id, count, now);
    };
    const sequences = sample.sequences.map((row) => ({
      ...row, decode: row.phase === 'decode' ? update(row.id, row.output) : null,
    }));
    const phase = decoding.length ? 'decode' : sequences.some((row) => row.phase === 'prefill') ? 'prefill' : 'idle';
    const liveDecode = decoding.length ? update('combined', sample.accepted) : null;
    return { sequences, decoding: decoding.length, phase, liveDecode,
      livePrefillState: phase === 'prefill' ?
        (sequences.some((row) => Number.isFinite(row.prefill)) ? 'measured' : 'warming') :
        phase === 'idle' ? 'idle' : 'inactive',
      liveDecodeState: phase === 'decode' ? (liveDecode === null ? 'warming' : 'measured') :
        phase === 'idle' ? 'idle' : 'inactive',
      allocation: status?.model_memory_used,
    };
  }

  summaries() {
    const now = clock();
    return Object.fromEntries(Object.entries(this.history).map(([role, history]) => [role, history.read(now)]));
  }
}
