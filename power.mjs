// Admission only. Never write hardware limits, cut an experiment short or suppress Apple cooling.
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// Source and operating mode are independent. Missing readings remain unknown.
export function energyMode(text) {
  const value = text.match(/^\s*(?:low)?powermode\s+([012])\s*$/m)?.[1];
  return ['automatic','low','high'][value] ?? 'unknown';
}

export function powerSource(text) {
  const source = text.match(/^Now drawing from '(AC|Battery) Power'/m)?.[1];
  return source ? source === 'AC' : undefined;
}

// Pair only short sketches, never long generations or unrelated sessions.
export function pairable(a, b, cap) {
  return cap >= 2 && !!a.session && a.session === b?.session &&
    [a,b].every(j => j.role === 'flash' && j.chat && !j.cancelled && j.body.branch === true &&
      j.body.reasoning_effort === 'none' && j.maxTokens <= 192 &&
      Buffer.byteLength(JSON.stringify(j.body.messages)) <= 16000);
}

export const profiles = {
  standard: { duty: 1 },
  max: { duty: 1 },
  // A single measured decode took the GPU from about 72 to 94 C.
  // Leave headroom before admission. These are not in-flight temperature caps.
  day: { duty: 0.8, rpm: 4200, temperature: 68 },
  night: { duty: 0.5, rpm: 2700, temperature: 65 },
  battery: { duty: 0.25, rpm: 2700, temperature: 63 },
};

// Splash closes thinking at this many tokens. Never shorten the answer or
// tool-call allowance. Explicit Chat levels retain their original budgets.
export function thinkingBudget(mode, { chat, body, maxTokens }) {
  const available = maxTokens - Math.min(2048, Math.ceil(maxTokens / 4));
  const effort = body.reasoning_effort;
  if (chat && body.auto === true && mode === 'battery' && ['low', 'medium'].includes(effort))
    return Math.min(available, 768);
  // Longer Night test calls reached 94 C during decode despite a cool
  // start. Preserve xhigh as an explicit override and keep Day/Max intact.
  if (!chat && ['night', 'battery'].includes(mode) && ['low', 'medium', 'high'].includes(effort) &&
      Array.isArray(body.tools) && body.tools.some(t => t?.function?.name === 'research_record'))
    return Math.min(available, effort === 'high' ? 1024 : 768);
  return available;
}

// Balanced runs can heat faster than the automatic fans respond, even after a rest.
// Request the existing supervised cooling only during hot, active work. Never hold
// the fans up while waiting for them to fall below the next admission threshold.
export function dayCooling(active, temp, held) {
  return active > 0 && (held || Math.max(temp?.cpu_temp_avg, temp?.gpu_temp_avg) >= 74);
}

export function gate(mode, sample) {
  if (mode === 'standard') return {};
  const limits = profiles[mode];
  const { temp, fans, memory, battery_plugged, battery_percent } = sample ?? {};
  if (typeof battery_plugged !== 'boolean' || !Number.isFinite(memory?.pressure_level) ||
      ![temp?.gpu_temp_avg, temp?.cpu_temp_avg].every(v => Number.isFinite(v) && v > 0) ||
      !Array.isArray(fans) || !fans.length || !fans.every(f => Number.isFinite(f?.rpm) && f.rpm >= 0))
    return { error: 'Incomplete macmon telemetry' };
  if (!battery_plugged && mode !== 'battery') return { error: 'AC disconnected. Reconnect or select battery.' };
  if (!battery_plugged && (!Number.isFinite(battery_percent) || battery_percent <= 30))
    return { error: 'Battery reserve reached or unavailable' };
  if (memory.pressure_level > 0) return { wait: 'memory pressure' };
  if (Math.max(temp.cpu_temp_avg, temp.gpu_temp_avg) >= (limits.temperature ?? 93))
    return { wait: 'cooling' };
  if (limits.rpm && fans.some(f => f.rpm > limits.rpm)) return { wait: 'fan speed' };
  return {};
}

export class Power extends EventEmitter {
  constructor(report) { super(); this.report = report; }
  mode = 'standard';
  due = 0;
  samples = 0;
  joules = 0;
  seconds = 0;

  // Query on demand, including when macmon is parked. A stale AC reading
  // must not grant a second lane after unplugging or changing energy mode.
  async refreshEnergy(force = false) {
    if (!force && Date.now() - this.energyAt < 2000) return;
    if (this.reading) return this.reading;
    const read = (...args) => exec('/usr/bin/pmset', ['-g', ...args], { timeout: 450 })
      .then(r => r.stdout, () => '');
    this.reading = Promise.all([read(), read('batt')]).then(([settings, battery]) => {
      this.energyMode = energyMode(settings);
      this.plugged = powerSource(battery);
      this.energyAt = Date.now();
      this.reading = null;
    });
    return this.reading;
  }

  get status() {
    const { duty, rpm, temperature } = profiles[this.mode];
    const fresh = Date.now() - this.energyAt < 2500;
    const energyMode = fresh ? this.energyMode : 'unknown';
    const plugged = this.child ? this.sample?.battery_plugged : fresh ? this.plugged : undefined;
    const health = this.child ? gate(this.mode, this.sample) : {};
    const pairing = ['day', 'max'].includes(this.mode) && ['automatic', 'high'].includes(energyMode) &&
      plugged === true && this.plugged === true && !this.wait && !this.error && !health.wait && !health.error &&
      (!this.child || Date.now() - this.sampledAt < 6500);
    return { mode: this.mode, energyMode, plugged, pairing, sampling: !!this.child, duty, rpmLimit: rpm, temperatureLimit: temperature, wait: this.wait, error: this.error,
      sampledAt: this.sampledAt, systemWh: this.samples ? this.joules / 3600 : null,
      measuredSeconds: this.seconds, systemW: this.sample?.sys_power, temperature: this.sample?.temp,
      rpm: Array.isArray(this.sample?.fans) ? this.sample.fans.map(f => f?.rpm) : undefined,
      pressure: this.sample?.memory?.pressure_level, cooldown: Math.max(0, this.due - Date.now()) / 1000 };
  }

  select(mode) {
    if (!Object.hasOwn(profiles, mode)) throw Error('Unknown profile');
    if (mode === this.mode) return;
    this.stop();
    this.mode = mode;
    this.sample = this.error = this.wait = this.sampledAt = null;
    this.due = this.samples = this.joules = this.seconds = 0;
    this.wake();
  }

  wake() {
    clearTimeout(this.idleTimer);
    if (this.mode === 'standard' || this.child) return;
    this.sample = this.error = this.sampledAt = null;
    const child = this.child = spawn('/opt/homebrew/bin/macmon', ['pipe', '-i', '350', '-s', '0'],
      { stdio: ['ignore', 'pipe', 'ignore'] });
    void this.refreshEnergy();
    const failed = () => { if (this.child === child) this.error = 'macmon unavailable'; };
    child.on('error', failed);
    child.on('exit', failed);
    createInterface({ input: child.stdout }).on('line', line => {
      if (this.child !== child) return;
      try { this.observe(JSON.parse(line), Date.now()); } catch { this.error = 'Invalid macmon sample'; }
    });
  }

  idle(delay = 2500) {
    clearTimeout(this.idleTimer);
    if (!this.child) return;
    // Keep pacing debt, never integrate unobserved idle time into Wh.
    this.idleTimer = setTimeout(() => this.stop(), delay);
    this.idleTimer.unref();
  }

  observe(sample, now) {
    const dt = (now - this.sampledAt) / 1000;
    const measured = this.sample && dt > 0 && dt < 6 && Number.isFinite(sample?.sys_power) && sample.sys_power > 0;
    if (measured) {
      this.seconds += dt;
      this.samples++;
      this.joules += dt * sample.sys_power;
    }
    this.sampledAt = now;
    this.sample = sample;
    this.error = gate(this.mode, sample).error ?? null;
    this.emit('sample');
    if (!this.report) return;
    // Keep aggregates from the existing sampler. Never infer watts across a gap
    // or keep the sampler running to collect statistics.
    const w = this.window ??= { mode: this.mode, start: measured ? now - dt * 1000 : now,
      samples: 0, seconds: 0, systemWh: null, offAC: 0, errors: 0 };
    w.samples++;
    w.end = now;
    if (measured) {
      w.seconds += dt;
      w.systemWh = (w.systemWh ?? 0) + dt * sample.sys_power / 3600;
    }
    if (sample?.battery_plugged === false) w.offAC++;
    if (this.error) w.errors++;
    const peaks = { cpuC: sample?.temp?.cpu_temp_avg, gpuC: sample?.temp?.gpu_temp_avg,
      pressure: sample?.memory?.pressure_level,
      rpm: Array.isArray(sample?.fans) ? Math.max(...sample.fans.map(f => f?.rpm)) : undefined };
    for (const [key, value] of Object.entries(peaks))
      if (Number.isFinite(value)) w[key] = Math.max(w[key] ?? value, value);
    if (now - w.start >= 60000) this.flush();
  }

  flush() {
    if (!this.window) return;
    const w = this.window;
    this.window = null;
    try { this.report(w); } catch (error) { console.error('Power log unavailable:', error.message); }
  }

  finish(elapsedMs) {
    this.due = Math.max(this.due, Date.now() + elapsedMs * (1 / profiles[this.mode].duty - 1));
  }

  // Resume as soon as a reading arrives, retaining a bounded cancellation
  // and stale-sampler check if the stream stops.
  nextSample() {
    return new Promise(resolve => {
      const resume = () => {
        clearTimeout(timer);
        this.off('sample', resume);
        resolve();
      };
      const timer = setTimeout(resume, 250);
      this.once('sample', resume);
    });
  }

  async checkSource() {
    if (this.mode === 'standard') return;
    this.wake();
    const until = Date.now() + 6500;
    while (!this.sample && !this.error && this.child && Date.now() < until) await this.nextSample();
    if (this.error) throw Error(this.error);
    if (!this.sample || Date.now() - this.sampledAt > 6500) throw Error('No recent macmon readings');
  }

  async admit(cancelled, waits = {}, checkPair = false) {
    const start = Date.now();
    // A deliberate rest after a long generation is not a telemetry failure.
    const deadline = Math.max(this.due, start) + 180000;
    try {
      while (this.mode !== 'standard' && !cancelled()) {
        const now = Date.now();
        if (this.error) throw Error(this.error);
        if (now - (this.sampledAt ?? start) > 6500) throw Error('No recent macmon readings');
        const health = this.sample ? gate(this.mode, this.sample) : { wait: 'sampling' };
        this.wait = health.wait || (now < this.due ? 'duty cycle' : null);
        if (!this.wait && checkPair) {
          // Check again after long cooling waits. Re-evaluate telemetry
          // after the asynchronous probe before releasing either lane.
          checkPair = false;
          await this.refreshEnergy(true);
          continue;
        }
        if (!this.wait) return;
        if (now > deadline) throw Error('Still waiting for ' + this.wait + '. Check profile status.');
        const reason = this.wait;
        if (reason === 'duty cycle') await sleep(Math.min(250, this.due - now));
        else await this.nextSample();
        waits[reason] = (waits[reason] || 0) + Date.now() - now;
      }
    } finally { this.wait = null; }
  }

  stop() {
    clearTimeout(this.idleTimer);
    this.child?.kill('SIGTERM');
    this.child = null;
    this.flush();
  }
}
