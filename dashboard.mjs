import { readFileSync } from 'node:fs';
import { stripTerminalSequences, replaceControlCharacters, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui/dist/utils.js';

export const webURL = 'http://127.0.0.1:30142/';
const config = JSON.parse(readFileSync(new URL('roles.json', import.meta.url)));
const roles = ['flash', 'qwen'];
export const names = { flash: 'Flash-Next', qwen: 'Qwen4' };
const dash = '—';
const clean = (value) => replaceControlCharacters(String(value ?? dash));
const known = (value) => Number.isFinite(value) && value >= 0;
const count = (n) => known(n) ? Math.round(n).toLocaleString('en-US') : dash;
const speed = (n) => known(n) ? n.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : dash;
const gib = (n) => known(n) ? (n / 1024 ** 3).toFixed(2) + ' GiB' : dash;
const age = (s) => !known(s) ? dash : s < 60 ? Math.floor(s) + 's' : s < 3600 ? Math.floor(s / 60) + 'm' :
  s < 86400 ? Math.floor(s / 3600) + 'h' : Math.floor(s / 86400) + 'd';
const title = (s) => s[0].toUpperCase() + s.slice(1);
const pad = (s, n) => s + ' '.repeat(Math.max(0, n - visibleWidth(s)));
const between = (a, b, n) => pad(a, n - visibleWidth(b)) + b;
const rule = (n) => '─'.repeat(Math.max(0, n));

// Dark RGB, light RGB, ANSI-256 and ANSI-16. Leave the terminal background and primary ink alone.
const palette = {
  muted: ['9ba8b6', '536171', 247, 90], edge: ['495769', '8090a0', 240, 90],
  activeEdge: ['45695d', '628775', 65, 32], green: ['6ad6a0', '14683d', 78, 32],
  cyan: ['70d9ed', '006578', 81, 36], lilac: ['c3b0f4', '64439a', 183, 35],
  blue: ['8dbbfa', '205dad', 111, 34], amber: ['ebc076', '885409', 222, 33],
  red: ['f49494', 'a52630', 210, 31],
};
function styles(enabled, depth, light) {
  const codes = {};
  for (const [name, [dark, pale, indexed, ansi]] of Object.entries(palette)) {
    const rgb = (light ? pale : dark).match(/../g).map((x) => parseInt(x, 16));
    codes[name] = depth >= 24 ? '38;2;' + rgb.join(';') : depth >= 8 && !light ? '38;5;' + indexed : ansi;
  }
  return (text, ink, attr) => {
    if (!enabled || !text) return text;
    const code = [attr, codes[ink]].filter(Boolean).join(';');
    return code ? '\x1b[' + code + 'm' + text + '\x1b[0m' : text;
  };
}

function health(state, system, rows) {
  if (!state) return ['Controller offline', 'muted', '○'];
  if (state.errorRole || state.phase === 'error' || rows.some((r) => r.state === 'error')) return ['Error', 'red', '●'];
  if (system.webReachable === false) return ['Web offline', 'amber', '◐'];
  if (state.handoff || /starting|loading|draining/.test(state.phase)) return ['Transition', 'amber', '◐'];
  if (state.phase === 'suspended') return ['Suspended', 'amber', '◐'];
  if (!state.phase || rows.some((r) => r.state === 'unknown')) return ['Unknown', 'muted', '○'];
  return ['Healthy', 'green', '●'];
}

function modelStatus(r) {
  const s = r.state;
  if (s === 'suspended') return ['Suspended', 'amber', '◐'];
  if (s === 'error') return ['Error', 'red', '●'];
  if (['ready', 'generating', 'prefilling', 'working'].includes(s)) {
    return [title(s) + (r.pid ? ' · Resident' : ''), 'green', '●'];
  }
  if (['loading', 'unloading', 'draining', 'waiting'].includes(s)) return [title(s), 'amber', '◐'];
  return [title(s || 'unknown'), 'muted', '○'];
}

function metrics(r, history, key) {
  const e = r.engine ?? {};
  const prefill = key === 'prefill';
  const kind = title(key);
  const qwen = r.role === 'qwen';
  const live = 'live' + kind;
  const sequences = qwen && prefill ? (e.sequences ?? r.work ?? []).filter((j) => j.phase === 'prefill') : [];
  const values = sequences.map((j) => j.prefill);
  const scope = qwen ? (prefill ? ' / req' : ' total') : '';
  if (values.some(known)) return { label: 'Live ' + key + scope, value: values.map(speed).join(' / ') };
  if (known(e[live])) return { label: 'Live ' + key + scope, value: speed(e[live]) };
  const condition = sequences.length ? 'warming' : e[live + 'State'];
  const last = history?.last?.[key];
  if (r.state === 'unloaded' || condition === 'idle' || condition === 'inactive') {
    if (known(last?.[key])) return { label: 'Last ' + key, value: speed(last[key]), ago: age(last.age) };
    if (r.state === 'unloaded') return { label: 'Last ' + key, value: dash };
  }
  return { label: kind + (condition === 'warming' ? scope : ''), value: title(condition === 'measured' ?
    'unavailable' : clean(condition ?? (e.phase === 'idle' ? 'idle' : 'unavailable'))) };
}

// Each quadrant is one pixel. Pack a five-row face into three terminal rows.
const glyph = {
  '0': '01110 10001 10001 10001 01110', '1': '00100 01100 00100 00100 01110',
  '2': '01110 10001 00010 00100 11111', '3': '11110 00001 01110 00001 11110',
  '4': '10010 10010 11111 00010 00010', '5': '11111 10000 11110 00001 11110',
  '6': '01110 10000 11110 10001 01110', '7': '11111 00010 00100 01000 01000',
  '8': '01110 10001 01110 10001 01110', '9': '01110 10001 01111 00001 01110',
  '.': '00 00 00 00 10', ',': '00 00 00 01 10', ' ': '000 000 000 000 000',
  I: '111 010 010 010 111', d: '00001 00001 01111 10001 01111',
  l: '110 010 010 010 011', e: '00000 01110 11111 10000 01111',
  P: '11110 10001 11110 10000 10000', L: '10000 10000 10000 10000 11111',
  O: '01110 10001 10001 10001 01110', C: '01111 10000 10000 10000 01111',
  A: '01110 10001 11111 10001 10001',
};
const quadrants = ' ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█';
function figure(value, width) {
  const chars = [...value].map((c) => glyph[c]?.split(' '));
  if (!chars.every(Boolean)) return ['', value, ''];
  const pixels = [0, 1, 2, 3, 4].map((y) => chars.map((rows) => rows[y]).join('0'));
  if (pixels[0].length > width * 2) return ['', value, ''];
  return [0, 2, 4].map((y) => {
    let line = '';
    for (let x = 0; x < pixels[y].length; x += 2) {
      const m = (Number(pixels[y][x]) || 0) + 2 * (Number(pixels[y][x + 1]) || 0) +
        4 * (Number(pixels[y + 1]?.[x]) || 0) + 8 * (Number(pixels[y + 1]?.[x + 1]) || 0);
      line += quadrants[m];
    }
    return line;
  });
}

function card(r, hist, width, room, paint, largeType, stacked) {
  const [status, ink, dot] = modelStatus(r);
  const edge = (s) => paint(s, ink === 'green' ? 'activeEdge' : 'edge');
  const inset = width >= 44 ? 3 : 2;
  const inner = width - 2 - inset * 2;
  const blank = ' '.repeat(inset);
  const lines = [];
  const line = (s = '') => lines.push(edge('│') + blank + pad(truncateToWidth(s, inner), inner) + blank + edge('│'));
  const divider = () => line(paint(rule(inner), 'edge'));
  const spacious = room >= 26;
  const large = largeType && spacious;
  const requests = count(r.admitted) + ' / ' + count(r.cap);
  const mem = r.role === 'flash' ? r.engine?.resident : r.engine?.allocation;
  const info = [
    ['Requests', requests],
    ['Context capacity', known(r.context) ? count(r.context) + ' effective' :
      known(r.contextTarget) ? count(r.contextTarget) + ' target · unverified' : dash],
    [r.role === 'flash' ? 'Backend footprint' : 'Pool estimate', known(mem) ? gib(mem) : r.state === 'unloaded' ? 'Not resident' : dash],
  ];
  lines.push(edge('╭' + rule(width - 2) + '╮'));
  const mode = r.mode?.toLowerCase() === 'native mtp' ? 'Native MTP' : clean(r.mode);
  const descriptor = [r.quant, r.role === 'qwen' && r.mode ? mode : ''].filter(Boolean).map(clean).join(' · ') || dash;
  if (stacked && room < 16) {
    line(between(paint(names[r.role], null, 1), paint(dot + ' ' + status, ink), inner));
    line(paint(descriptor, 'muted'));
    for (const [key, tone] of [['prefill', 'cyan'], ['decode', 'lilac']]) {
      const m = metrics(r, hist, key);
      const label = m.label + ' · tok/s';
      const value = paint(m.value, tone, 1);
      if (visibleWidth(label + value) < inner) line(between(paint(label, 'muted'), value, inner));
      else { line(paint(label, 'muted')); line(value); }
    }
    for (const [label, value] of info) line(between(paint(label, 'muted'), value, inner));
    lines.push(edge('╰' + rule(width - 2) + '╯'));
    return lines;
  }
  if (spacious) line();
  line(paint(names[r.role], null, 1));
  if (room >= 35) line();
  line(paint(dot + ' ' + status.toUpperCase(), ink));
  if (room >= 36) line();
  line(paint(descriptor, 'muted'));
  if (room >= 18) line();
  divider();
  for (const [key, tone] of [['prefill', 'cyan'], ['decode', 'lilac']]) {
    if (room >= 18) line();
    const m = metrics(r, hist, key);
    const caption = m.label + ' · tok/s';
    const when = m.ago && m.ago !== dash ? m.ago + ' ago' : '';
    line(paint(when && visibleWidth(caption + when) < inner ? between(caption, when, inner) : caption, 'muted'));
    if (room >= 37) line();
    for (const part of large ? figure(m.value, inner) : [m.value]) line(paint(part, tone, 1));
  }
  if (room >= 21) line();
  divider();
  for (const [label, value] of info) {
    if (room >= 31) { line(); line(paint(label, 'muted')); line(paint(value, null, 1)); }
    else {
      if (room >= 23) line();
      line(between(paint(label, 'muted'), paint(value, null, 1), inner));
    }
  }
  if (room >= 18) line();
  lines.push(edge('╰' + rule(width - 2) + '╯'));
  return lines;
}

function guide() {
  return [
    'Keyboard',
    'O opens ' + webURL + ' in Pi Web. F toggles Apple Auto/Smart Max. C cycles Adaptive/Apple Auto/Smart Max/Max. D toggles diagnostics. L Models opens model management. H or ? opens this guide. Esc returns. Q or Ctrl-C quits.',
    '↑ and ↓ scroll. PgUp and PgDn move a page. Home and End jump to either end.',
    'In Models, use ↑ or ↓ and Enter. Unloading holds affected requests until you load a model. Esc cancels or closes.',
    '', 'Throughput',
    'Flash-Next rates come from completed Splash request measurements. Qwen prefill is per request. Qwen decode is the combined accepted-token rate. Diagnostics show each request separately.',
    'Last prefill and last decode are independent completed-request measurements. Their ages are measured by the controller. The five-minute summary uses completed samples.',
    'Idle means the engine reports no work. Inactive means the other phase is active. Warming means the rate window is filling. Stale means the sample expired. A dash means unavailable. A measured zero is shown as 0.0.',
    '', 'Capacity and memory',
    'Requests counts HTTP admissions against configured slots. Sessions counts distinct known Pi sessions with pending or admitted work. A + ? marks work with unknown session identity. Running Web chats are listed separately in diagnostics.',
    'Context capacity shows the backend-reported effective limit when loaded; otherwise it shows the configured target as unverified. Request details show input and accepted output. An asterisk marks a token-check input estimate.',
    'The oMLX model pool is an estimate. Process RSS and backend allocation use separate accounting. Memory pressure and swap come from macOS.',
  ];
}
function coolingLabel(cooling) {
  const names = { default: 'Apple Auto', smart: 'Smart Max', max: 'Max', adaptive: 'Adaptive' };
  const selected = names[cooling.mode] ?? 'Unknown';
  if (cooling.mode !== 'adaptive') return selected;
  const active = names[cooling.effectiveMode] ?? 'Unknown';
  const power = cooling.lowPowerMode === true ? 'Low Power' :
    cooling.lowPowerMode === false ? 'Normal/High' : 'Power unknown';
  return selected + ' → ' + active + ' (' + power + ')';
}

function diagnostics(state, system, rows) {
  const result = ['Controller', clean(state?.phase ?? 'Unreachable') + ' · ' + age(state?.phaseAge) +
    (state?.handoff ? ' · ' + clean(state.handoff) : '') + '   /   Running Web chats ' + count(system.web)];
  const cooling = state?.cooling;
  if (cooling) {
    const temperature = known(cooling.temperatureC) ? cooling.temperatureC.toFixed(1) + ' C' : dash;
    result.push('Cooling ' + coolingLabel(cooling) + ' · ' + temperature);
    for (const fan of cooling.fans ?? []) {
      result.push('Fan ' + fan.index + ' · ' + fan.mode + ' · Target ' + fan.target_rpm +
        ' RPM · Measured ' + fan.actual_rpm + ' RPM');
    }
  }
  for (const r of rows) {
    const hist = state?.summaries?.[r.role] ?? {};
    const five = hist.five ?? {};
    const backend = r.backend === 'splash' ? 'Splash' : 'oMLX';
    result.push('', names[r.role] + ' / ' + backend,
      modelStatus(r)[0] + ' · ' + age(r.age) + '   /   Admitted ' + count(r.admitted) + '/' + count(r.cap) +
      ' · Queued ' + count(r.queued) + ' · Decoding ' + count(r.decoding),
      'Input budget ' + count(r.inputBudget) + ' · Effective context ' + count(r.context) +
      ' · Configured target ' + count(r.contextTarget) + ' · Model maximum ' + count(r.modelMax),
      (r.role === 'flash' ? 'Footprint ' + gib(r.engine?.resident) + ' · Metal arena ' + gib(r.engine?.arena) :
        'Pool estimate ' + gib(r.engine?.allocation)) + ' · Process RSS ' + gib(system.rss?.[r.role]) + ' · PID ' + (r.pid ?? dash));
    for (const key of ['prefill', 'decode']) {
      const last = hist.last?.[key];
      const m = metrics(r, {}, key);
      result.push(m.label + ' ' + m.value + '   /   Last completed ' + key + ' ' +
        (known(last?.[key]) ? speed(last[key]) + ' tok/s · ' + age(last.age) + ' ago' : dash));
    }
    result.push('5m prefill mean ' + speed(five.prefill) + ' (' + count(five.prefillSamples) + ') · Decode min/max ' +
      speed(five.decodeMin) + '/' + speed(five.decodeMax) + ' (' + count(five.decodeSamples) + ') tok/s');
    const jobs = [...(r.work ?? []), ...(r.engine?.sequences ?? []).filter((j) => !j.matched && !r.work?.some((w) => w.id === j.id))];
    for (const j of jobs) {
      const used = known(j.input) ? j.input + (known(j.output) ? j.output : 0) : null;
      const filled = known(used) && r.context > 0 ? Math.min(10, Math.max(used > 0 ? 1 : 0, Math.round(10 * used / r.context))) : null;
      result.push(clean(j.id) + ' · session ' + clean(j.session).slice(0, 8) + ' · ' + clean(j.phase) + ' ' + age(j.elapsed),
        '  Input ' + count(j.input) + (j.inputSource === 'token check' ? '*' : '') +
        ' · accepted out ' + count(j.output) + ' · cached ' + count(j.cached),
        '  Per-request prefill ' + speed(j.phase === 'prefill' ? j.prefill : null) + ' · decode ' + speed(j.decode) + ' tok/s');
      if (filled !== null) result.push('  Context ' + '█'.repeat(filled) + '░'.repeat(10 - filled) + ' ' +
        count(used) + '/' + count(r.context) + (known(j.output) ? ' total' : ' input'));
    }
  }
  return result;
}

export function layout(state, system = {}, width = 80, height = Infinity, colour = false, opts = {}) {
  width = Math.max(1, width);
  const heightBudget = Number.isFinite(height) ? height : 36;
  const paint = styles(colour, opts.depth ?? 24, opts.light);
  const margin = Math.max(width >= 90 ? 3 : width >= 55 ? 1 : 0, Math.floor((width - 144) / 2));
  const w = width - margin * 2;
  const rows = roles.map((role) => state?.rows?.find((r) => r.role === role) ??
    { role, state: 'unknown', cap: config[role].cap, inputBudget: config[role].input });
  const [healthText, ink, dot] = health(state, system, rows);
  const heading = paint('PI LOCAL', null, 1);
  const status = paint(dot + ' ' + healthText.toUpperCase(), ink, 1);
  const top = [];
  if (heightBudget >= 28) top.push('');
  if (opts.largeType && heightBudget >= 34 && w >= 72 && !opts.detailed && !opts.help) {
    const masthead = figure('PI LOCAL', w);
    top.push(masthead[0], between(masthead[1], status, w), masthead[2]);
  } else top.push(between(heading, status, w));
  const jobsKnown = rows.every((r) => Array.isArray(r.work));
  const jobs = rows.flatMap((r) => r.work ?? []);
  const sessionCount = jobsKnown ? new Set(jobs.map((j) => j.session).filter(Boolean)).size : null;
  const sessions = count(sessionCount) + (jobs.some((j) => !j.session) ? ' + ?' : '') + (sessionCount === 1 ? ' session' : ' sessions');
  const queued = rows.every((r) => known(r.queued)) ? rows.reduce((n, r) => n + r.queued, 0) : null;
  const counts = paint(sessions + ' · ' + count(queued) + ' queued', 'muted');
  const webLabel = w >= 72 ? 'Open Pi Web ↗' : 'Pi Web ↗';
  const link = paint(webLabel, 'blue', 4);
  const web = opts.hyperlinks ? '\x1b]8;;' + webURL + '\x1b\\' + link + '\x1b]8;;\x1b\\' :
    link + (w >= 72 ? '  ' + paint(webURL, 'muted') : '');
  if (heightBudget >= 34 && !opts.largeType) top.push('');
  if (visibleWidth(web + counts) + 2 <= w) top.push(between(web, counts, w));
  else top.push(web, counts);
  if (heightBudget >= 33) top.push('');
  if (heightBudget >= 17) top.push(paint(rule(w), 'edge'));
  if (heightBudget >= 26) top.push('');
  if (state?.cooling) top.push(paint('F Toggle / C Cycle · ' + coolingLabel(state.cooling), 'muted'));
  const coolingError = opts.coolingError ?? state?.cooling?.error;
  if (coolingError) top.push(...wrapTextWithAnsi(paint(clean(coolingError), 'red'), w));
  if (opts.openError) top.push(...wrapTextWithAnsi(paint('Open Pi Web failed · ' + clean(opts.openError), 'red'), w));
  const pressure = system.pressure;
  const pressureInk = { normal: 'green', warning: 'amber', critical: 'red' }[pressure] ?? 'muted';
  const memory = paint((pressure ? '● ' : '○ ') + (w < 48 ? 'Pressure ' : 'Memory pressure ') + clean(pressure), pressureInk);
  const swap = paint('Swap ' + clean(system.swap), 'muted');
  const bottom = visibleWidth(memory + swap) + 1 <= w ? [between(memory, swap, w)] : [memory, swap];
  if (heightBudget >= 20) bottom.push(paint(rule(w), 'edge'));
  const keys = w >= 72 ? [['O','Open Web'], ['D',opts.detailed ? 'Overview' : 'Details'], ['L','Models'], ['H/?',opts.help ? 'Back' : 'Help'], ['Q / Ctrl-C','Quit']] :
    [['O','Web'], ['D','Detail'], ['L','Models'], ['?','Help'], ['Q','Quit']];
  const shortcuts = keys.map(([key, label]) => paint(key, null, 1) + ' ' + paint(label, 'muted')).join(w >= 72 ? '    ' : '  ');
  const room = Math.max(1, heightBudget - top.length - bottom.length - 1);
  const wide = w >= 72;
  let body;
  if (opts.help || opts.detailed) {
    const content = opts.help ? guide() : diagnostics(state, system, rows);
    const highlight = (s, i) => i === 0 || content[i - 1] === '' ? paint(s, null, 1) : s;
    body = [paint(opts.help ? 'Metric guide' : 'Diagnostics', 'blue', 1), '',
      ...content.flatMap((s, i) => wrapTextWithAnsi(highlight(s, i), w))];
  } else if (!wide && heightBudget <= 14) {
    body = rows.flatMap((r) => {
      const [label, tone, mark] = modelStatus(r);
      return [paint(names[r.role], null, 1) + '  ' + paint(mark + ' ' + label, tone),
        'Requests ' + count(r.admitted) + '/' + count(r.cap) + ' · Queue ' + count(r.queued)];
    });
  } else {
    const gap = w >= 96 ? 3 : 2;
    const cardWidth = wide ? Math.floor((w - gap) / 2) : w;
    const cards = rows.map((r) => card(r, state?.summaries?.[r.role], cardWidth, wide ? room : Math.floor((room - 1) / 2),
      paint, opts.largeType ?? false, !wide));
    body = wide ? cards[0].map((line, i) => line + ' '.repeat(gap) + cards[1][i]) : [...cards[0],
      ...(cards[0].length + cards[1].length < room ? [''] : []), ...cards[1]];
  }
  const available = Math.max(1, height - top.length - bottom.length - 1);
  const maxScroll = Math.max(0, body.length - available);
  const offset = Math.max(0, Math.min(opts.offset ?? 0, maxScroll));
  if (maxScroll) {
    const scroll = (offset ? '↑' : '') + (offset < maxScroll ? '↓' : '') + ' Scroll';
    bottom.push(visibleWidth(shortcuts + scroll) + 1 <= w ? between(shortcuts, paint(scroll, 'muted'), w) :
      scroll + ' · ' + (opts.help ? '? Back' : opts.detailed ? 'D Back' : 'D Details') + ' · L Models · Q Quit');
  } else bottom.push(shortcuts);
  const middle = body.slice(offset, offset + available);
  if (Number.isFinite(height) && height >= 17 && available > middle.length) {
    middle.push(...Array(available - middle.length).fill(''));
  }
  const lines = [...top, ...middle, ...bottom].slice(0, height)
    .map((line) => line ? ' '.repeat(margin) + truncateToWidth(line, w) : '');
  if (opts.modelMenu) {
    const { selected, confirm, message, tone } = opts.modelMenu;
    const boxWidth = Math.min(width, 60);
    const inset = Math.floor((width - boxWidth) / 2);
    const inner = Math.max(1, boxWidth - 4);
    const edge = (text) => paint(text, 'edge');
    const boxLine = (text) => edge('│ ') + pad(truncateToWidth(text, inner), inner) + edge(' │');
    const contents = [paint('Models', 'blue', 1), ...rows.map((row, i) => {
      const [label, ink, mark] = modelStatus(row);
      const held = row.state === 'suspended' && row.queued ? ' · ' + row.queued + ' held' : '';
      return (i === selected ? paint('› ', 'blue', 1) : '  ') + names[row.role] +
        '  ' + paint(mark + ' ' + label + held, ink);
    })];
    const current = state?.modelOperation;
    const notice = confirm?.text || message || (current &&
      (current.action === 'load' ? 'Loading ' : 'Unloading ') + names[current.role] + '…') ||
      (state?.resident === undefined && 'Model controls unavailable');
    const keys = confirm ? 'Enter Confirm · Esc Cancel' : '↑↓ Select · Enter Act · Esc Close';
    const panelHeight = Math.min(heightBudget, Math.max(lines.length, 8));
    const notices = notice ? wrapTextWithAnsi(paint(clean(notice), confirm ? 'amber' : tone ?? 'muted'), inner) : [];
    contents.push(...notices.slice(0, Math.max(0, panelHeight - 6)), paint(keys, 'muted'));
    const panel = [edge('╭' + rule(boxWidth - 2) + '╮'), ...contents.map(boxLine),
      edge('╰' + rule(boxWidth - 2) + '╯')].slice(0, panelHeight);
    const y = Math.max(0, Math.floor((Math.max(lines.length, panel.length) - panel.length) / 2));
    panel.forEach((line, index) => { lines[y + index] = ' '.repeat(inset) + truncateToWidth(line, boxWidth); });
  }
  const frame = lines.join('\n');
  return { frame: !colour && !opts.hyperlinks ? stripTerminalSequences(frame) : frame, offset, pageSize: available };
}

export const render = (...args) => layout(...args).frame;
