import { createConnection } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const socketPath = '/var/run/thermalforge.sock';

// ThermalForge v0.2's versioned socket API. A supervised hold lets its
// watchdog restore Apple Auto when this controller stops sending heartbeats.
function request(verb) {
  const body = Buffer.from(JSON.stringify({ v: 1, verb, oneshot: false }));
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32BE(body.length);
  body.copy(frame, 4);
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let received = Buffer.alloc(0);
    const timeout = setTimeout(() => socket.destroy(new Error('daemon response timed out')), 3000);
    socket.once('connect', () => socket.write(frame));
    socket.on('data', (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (received.length < 4) return;
      const size = received.readUInt32BE();
      if (size === 0 || size > 65536) {
        socket.destroy(new Error('invalid daemon response length'));
        return;
      }
      if (received.length < 4 + size) return;
      try {
        const response = JSON.parse(received.subarray(4, 4 + size));
        if (response.v !== 1 || !response.ok) {
          throw new Error(response.message ?? response.error ?? 'unsupported daemon response');
        }
        resolve(response);
        socket.destroy();
      } catch (error) {
        socket.destroy(error);
      }
    });
    socket.once('error', (error) => reject(Object.assign(
      new Error('ThermalForge ' + verb + ': ' + error.message), { code: error.code })));
    socket.once('close', () => {
      clearTimeout(timeout);
      reject(new Error('ThermalForge ' + verb + ': daemon closed the connection'));
    });
  });
}

const isMax = (fans) => fans.length > 0 && fans.every((fan) =>
  fan.mode === 'manual' && Math.abs(fan.target_rpm - fan.max_rpm) <= 5);
const isAuto = (fans) => fans.length > 0 && fans.every((fan) => fan.mode === 'auto');

export class Cooling {
  status = { mode: 'smart', fans: [], fanRPM: [], temperatureC: null, rampVerified: false, error: null, ready: false };
  idleSince = Date.now();
  pending = Promise.resolve();
  held = false;

  constructor(report, { optional = false } = {}) {
    this.report = report;
    this.optional = optional;
  }

  serial(operation) {
    const result = this.pending.then(operation).catch((error) => {
      if (this.status.error !== error.message) this.report(error.message);
      this.status = { ...this.status, error: error.message };
      throw error;
    });
    this.pending = result.catch(() => {});
    return result;
  }

  async sample() {
    const { fans, temperatures } = JSON.parse((await request('status')).statusJSON);
    if (!Array.isArray(fans) || !fans.length || fans.some((fan) =>
      !['auto', 'manual'].includes(fan.mode) ||
      ![fan.actual_rpm, fan.target_rpm, fan.max_rpm].every(Number.isFinite))) {
      throw new Error('ThermalForge status: incomplete fan telemetry');
    }
    const readings = Object.entries(temperatures ?? {}).filter(([, value]) => value >= 1 && value <= 130);
    const cpu = readings.filter(([key]) => key.startsWith('TC'));
    const relevant = cpu.length ? cpu : readings;
    this.status = { ...this.status, fans, fanRPM: fans.map((fan) => fan.actual_rpm), rampVerified: isMax(fans) &&
      fans.every((fan) => fan.actual_rpm >= 0.85 * fan.max_rpm),
      temperatureC: relevant.length ? Math.max(...relevant.map(([, value]) => value)) : null,
      sampledAt: new Date().toISOString() };
  }

  async command(verb, verified) {
    await request(verb);
    const deadline = Date.now() + 2200;
    do {
      await this.sample();
      if (verified(this.status.fans)) return;
      await sleep(150);
    } while (Date.now() < deadline);
    const readings = this.status.fans.map((fan) => 'fan ' + fan.index + ' ' + fan.mode +
      ' target ' + fan.target_rpm + ' RPM').join(', ');
    throw new Error('ThermalForge ' + verb + ': fan state did not change as requested (' + readings + ')');
  }

  start(mode = 'smart') {
    if (this.optional) {
      this.status = { ...this.status, mode: 'system-auto', optional: true, ready: false, error: null };
      return Promise.resolve();
    }
    return this.serial(async () => {
      if (mode === 'default') {
        await this.sample();
        if (!isAuto(this.status.fans)) throw Error('Restore automatic cooling before starting this profile.');
        this.status = { ...this.status, mode, ready: true };
        return;
      }
      let rampError;
      try { await this.command('max', isMax); }
      catch (error) { rampError = error; }
      // Also restore after partial writes or a failed verification.
      try { await this.command('auto', isAuto); }
      catch (error) {
        if (rampError) throw new Error(rampError.message + '; restore failed: ' + error.message);
        throw error;
      }
      if (rampError) throw rampError;
      this.status = { ...this.status, ready: true, error: null };
    });
  }

  async reconcile() {
    const { mode, fans, temperatureC } = this.status;
    const idle = Date.now() - this.idleSince;
    const hold = mode === 'max' || (mode === 'smart' && (this.busy ||
      (this.held && (idle < 2000 || (temperatureC > 75 && idle < 180000)))));
    if (hold) {
      if (!this.held || !isMax(fans)) await this.command('max', isMax);
      else {
        await request('heartbeat');
        await this.sample();
        if (!isMax(this.status.fans)) throw new Error('ThermalForge: fans lost their verified maximum target');
      }
      this.held = true;
    } else if (this.held || !isAuto(fans)) {
      await this.command('auto', isAuto);
      this.held = false;
    } else {
      await this.sample();
    }
    this.status = { ...this.status, error: null };
    return this.status;
  }

  update(busy) {
    if (this.optional) return;
    if (this.busy && !busy) this.idleSince = Date.now();
    this.busy = busy;
    if (!this.status.ready || this.closing || this.updating) return;
    if (!busy && !this.held && !this.status.error && this.status.mode !== 'max' && isAuto(this.status.fans)) return;
    this.updating = true;
    void this.serial(() => this.reconcile()).catch(() => {}).finally(() => { this.updating = false; });
  }

  select(mode) {
    return this.serial(async () => {
      this.status = { ...this.status, mode };
      return this.reconcile();
    });
  }

  stop() {
    this.closing = true;
    if (this.optional) return Promise.resolve();
    return this.serial(() => this.command('auto', isAuto));
  }
}

if (process.argv[1] === import.meta.filename) {
  try {
    if (process.argv[2] === 'probe') await request('version');
    else if (process.argv[2] === 'check-auto') {
      const cooling = new Cooling();
      // The daemon checks its 15-second heartbeat deadline every five seconds.
      const deadline = Date.now() + 25000;
      do {
        await cooling.sample();
        if (isAuto(cooling.status.fans)) break;
        if (Date.now() >= deadline) throw new Error('ThermalForge: Apple Auto was not restored');
        await sleep(500);
      } while (true);
      console.log(JSON.stringify(cooling.status.fans));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = ['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM'].includes(error.code) ? 2 : 1;
  }
}
