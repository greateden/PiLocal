import { execFile } from 'node:child_process';
import { emitKeypressEvents } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { getJSON } from './telemetry.mjs';
import { nextCoolingMode, toggleCoolingMode } from './cooling.mjs';

import { layout, names, webURL } from './dashboard.mjs';
export { render } from './dashboard.mjs';

const exec = promisify(execFile);
const ctl = 'http://127.0.0.1:30143';
const run = async (file, args) => {
  try { return (await exec(file, args, { timeout: 500 })).stdout.trim(); }
  catch { return ''; }
};

export function dispatchKey(key, actions) {
  const name = String(key?.name ?? '').toLowerCase();
  if ((key?.ctrl && name === 'c') || key?.sequence === '\u0003' || name === 'q') return actions.quit();
  if (actions.modelKey?.(name)) return;
  if (name === 'l') return actions.models?.();
  if (name === 'o') return actions.open();
  if (name === 'd') return actions.details();
  if (name === 'c') return actions.cooling();
  if (name === 'f') return actions.toggleCooling?.();
  if (name === 'h' || key?.sequence === '?') return actions.help();
  if (name === 'escape') return actions.closeHelp();
  if (['up', 'down', 'pageup', 'pagedown', 'home', 'end'].includes(name)) return actions.scroll(name);
  return undefined;
}

async function macSystem(rows) {
  const pids = rows.filter((row) => Number.isFinite(row.pid));
  const [pressure, swap, ...rssValues] = await Promise.all([
    run('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']),
    run('/usr/sbin/sysctl', ['-n', 'vm.swapusage']),
    ...pids.map((row) => run('/bin/ps', ['-p', String(row.pid), '-o', 'rss='])),
  ]);
  const swapValue = /used = ([\d.]+)([MG])/.exec(swap);
  return { pressure: { 1: 'normal', 2: 'warning', 4: 'critical' }[pressure],
    swap: swapValue ? (Number(swapValue[1]) * (swapValue[2] === 'G' ? 1024 : 1)).toFixed(1) + ' MiB' : null,
    rss: Object.fromEntries(pids.map((row, index) => [row.role,
      rssValues[index] ? Number(rssValues[index]) * 1024 : null])),
  };
}

async function openPiWeb() {
  try {
    await exec('/usr/bin/open', [webURL], { timeout: 3000 });
    return '';
  } catch (error) {
    return error.message;
  }
}

// Absolute cursor addressing avoids wrapping the last cell or scrolling the last row.
// On resize, erase each new row once to repair any soft-wrapped contents.
export function changedLines(frame, previous = []) {
  const lines = frame.split('\n');
  let output = '';
  for (let i = 0; i < Math.max(lines.length, previous.length); i++) {
    if (lines[i] !== previous[i]) output += '\x1b[' + (i + 1) + ';1H\x1b[2K' + (lines[i] ?? '');
  }
  return output;
}

async function main() {
  const output = process.stdout, input = process.stdin;
  const tty = Boolean(output.isTTY);
  const colour = tty && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb';
  const terminal = process.env.TERM_PROGRAM;
  const depth = output.getColorDepth?.() ?? 1;
  const bg = Number(process.env.COLORFGBG?.split(';').at(-1));
  const light = bg === 7 || bg === 15;
  const hyperlinks = tty && process.env.TERM !== 'dumb' && (process.env.FORCE_HYPERLINK === '1' ||
    ['iTerm.app', 'WezTerm', 'vscode', 'Hyper'].includes(terminal) ||
    Boolean(process.env.VTE_VERSION) || Boolean(process.env.WT_SESSION));
  let detailed = false, help = false, snapshot, system = {}, openError = '', coolingError;
  let modelMenu, modelPending = false, snapshotRevision = 0, coolingPending = false;
  let modelMessage = '', modelTone;
  let offset = 0, pageSize = 1, previous = [], alternate = false, rawModeSet = false;
  const wasRaw = Boolean(input.isRaw), wasFlowing = input.readableFlowing === true;
  const stop = new AbortController();
  const quit = () => stop.abort();
  const reset = () => {
    if (alternate) {
      alternate = false;
      if (!output.destroyed) output.write('\x1b[0m\x1b[?1049l\x1b[?25h');
    }
    if (rawModeSet) { input.setRawMode(wasRaw); rawModeSet = false; }
    if (!wasFlowing && tty) input.pause();
  };
  const stdoutError = (error) => { if (error.code === 'EPIPE') quit(); else throw error; };
  function draw() {
    if (stop.signal.aborted) return;
    const view = layout(snapshot, system, output.columns ?? 80, output.rows ?? Infinity, colour,
      { detailed, help, hyperlinks, openError, coolingError, offset, depth, light, largeType: tty && colour, modelMenu: modelMenu &&
        { ...modelMenu, message: modelMessage, tone: modelTone } });
    offset = view.offset;
    pageSize = view.pageSize;
    const patch = tty ? changedLines(view.frame, previous) : view.frame + '\n';
    if (patch) output.write(patch);
    previous = view.frame.split('\n');
  }
  const resize = () => { previous = []; draw(); };
  const changeView = () => { offset = 0; draw(); };
  async function operateModel({ action, role, expected }) {
    modelPending = true;
    modelMenu.confirm = null;
    modelMessage = (action === 'load' ? 'Loading ' : 'Unloading ') + names[role] + '…';
    modelTone = 'amber';
    draw();
    try {
      const query = new URLSearchParams({ action, role, expected });
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(145000)]);
      const response = await fetch(ctl + '/model-residency?' + query, { method: 'POST', signal });
      if (response.status === 404) throw new Error('Controller update required.');
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message ?? 'Model operation failed.');
      snapshotRevision++;
      snapshot = { ...snapshot, ...result, modelOperation: null };
      modelMessage = names[role] + (action === 'load' ? ' loaded.' : ' unloaded. Requests held until reload.');
      modelTone = 'green';
    } catch (error) {
      modelMessage = 'Failed · ' + error.message;
      modelTone = 'red';
    } finally {
      modelPending = false;
      draw();
    }
  }
  function modelKey(name) {
    if (!modelMenu) return false;
    if (name === 'escape') {
      if (modelMenu.confirm) modelMenu.confirm = null;
      else modelMenu = null;
    } else if (!modelPending && name === 'return') {
      if (modelMenu.confirm) {
        void operateModel(modelMenu.confirm);
        return true;
      }
      if (typeof snapshot?.resident !== 'string') return true;
      const role = modelMenu.selected === 0 ? 'flash' : 'qwen';
      const expected = snapshot.resident;
      const previous = expected.split(':')[0];
      const action = previous === role ? 'unload' : 'load';
      if (previous) {
        const text = action === 'unload' ? 'Unload ' + names[role] + ' and suspend requests?' :
          'Unload ' + names[previous] + ' to load ' + names[role] + '?';
        modelMenu.confirm = { action, role, expected, text };
        modelMessage = '';
      } else {
        void operateModel({ action, role, expected });
        return true;
      }
    } else if (!modelMenu.confirm && ['up', 'down'].includes(name)) {
      modelMenu.selected = 1 - modelMenu.selected;
    }
    draw();
    return true;
  }
  async function changeCooling(mode) {
    if (coolingPending || !snapshot?.cooling) return;
    coolingPending = true;
    try {
      const response = await fetch(ctl + '/cooling?' + new URLSearchParams({ mode }), {
        method: 'POST', signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15000)]),
      });
      const cooling = await response.json();
      if (!response.ok) throw new Error(cooling.error?.message ?? 'Could not change cooling mode.');
      snapshotRevision++;
      coolingError = undefined;
      snapshot = { ...snapshot, cooling };
    } catch (error) {
      coolingError = error.message;
    } finally {
      coolingPending = false;
      draw();
    }
  }
  const actions = {
    quit, modelKey,
    models: () => {
      if (!modelPending) modelMessage = '';
      modelMenu = { selected: 0, confirm: null };
      draw();
    },
    open: () => { void openPiWeb().then((error) => { openError = error; draw(); }); },
    details: () => { detailed = !detailed; help = false; changeView(); },
    cooling: () => { void changeCooling(nextCoolingMode(snapshot?.cooling?.mode)); },
    toggleCooling: () => { void changeCooling(toggleCoolingMode(snapshot?.cooling)); },
    help: () => { help = !help; changeView(); },
    closeHelp: () => { if (help || detailed) { help = false; detailed = false; changeView(); } },
    scroll: (name) => {
      offset = { up: offset - 1, down: offset + 1, pageup: offset - pageSize,
        pagedown: offset + pageSize, home: 0, end: Infinity }[name];
      draw();
    },
  };
  const keypress = (sequence, key) => dispatchKey(key ?? { sequence }, actions);
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, quit);
  output.on('error', stdoutError);
  process.once('exit', reset);
  try {
    if (tty) {
      if (input.isTTY) {
        emitKeypressEvents(input);
        input.setRawMode(true);
        rawModeSet = true;
        input.on('keypress', keypress);
        input.resume();
      }
      output.on('resize', resize);
      output.write('\x1b[?1049h\x1b[?25l');
      alternate = true;
    }
    let nextSystem = 0, lastPid;
    while (!stop.signal.aborted) {
      const started = performance.now();
      const revision = snapshotRevision;
      const [state, web] = await Promise.all([
        getJSON(ctl + '/monitor', 1100), getJSON(webURL + 'api/agent/running'),
      ]);
      const pidKey = JSON.stringify((state?.rows ?? []).map((row) => [row.role, row.pid]));
      if (pidKey !== lastPid || started >= nextSystem) {
        system = await macSystem(state?.rows ?? []);
        lastPid = pidKey;
        nextSystem = started + 5000;
      }
      if (revision === snapshotRevision) snapshot = state;
      system.webReachable = web !== null;
      system.web = Array.isArray(web?.runningSessionIds) ? web.runningSessionIds.length : null;
      draw();
      if (!tty || stop.signal.aborted) break;
      try { await sleep(Math.max(0, 1000 - (performance.now() - started)), undefined, { signal: stop.signal }); }
      catch (error) { if (!stop.signal.aborted) throw error; }
    }
  } finally {
    reset();
    for (const signal of signals) process.off(signal, quit);
    output.off('error', stdoutError);
    output.off('resize', resize);
    input.off('keypress', keypress);
    process.off('exit', reset);
  }
}

if (process.argv[1] === import.meta.filename) await main();
