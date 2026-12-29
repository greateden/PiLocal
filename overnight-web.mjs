#!/usr/bin/env node
/* Pi Web loopback integration: same overnight.py execution path as the CLI. */
import http from 'node:http';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createChat } from './chat.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const publicPort = Number(process.env.PI_WEB_PORT || 30142);
const internalPort = Number(process.env.PI_WEB_INTERNAL_PORT || 30146);
const python = process.env.PYTHON || 'python3';
const controller = path.join(root, 'overnight.py');
const client = readFileSync(path.join(root, 'overnight.js'));
const chat = createChat();
const profileUI = readFileSync(path.join(root, 'profile.js'));
async function profile(req, res) {
  const host = '127.0.0.1:' + publicPort;
  if (req.headers.host !== host || req.headers.origin && req.headers.origin !== 'http://' + host ||
      req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, {error:'Use the local Pi Web address.'});
  let route = '/status';
  try {
    if (req.method === 'POST' && req.headers['content-type'] === 'application/json') {
      const {mode} = await body(req);
      if (typeof mode !== 'string' || !['standard','max','day','night','battery'].includes(mode))
        return json(res,400,{error:'Invalid profile.'});
      route = '/profile?mode=' + mode;
    } else if (req.method !== 'GET') return json(res,405,{error:'Expected GET or a JSON POST.'});
    const upstream = await fetch('http://127.0.0.1:30143' + route,
      {method:req.method,redirect:'error',signal:AbortSignal.timeout(15000)});
    const data = await upstream.json();
    if (!upstream.ok) return json(res,upstream.status,{error:data.error?.message || data.error || 'Profile unavailable.'});
    const {mode,error,energyMode,plugged} = data.power ?? data;
    return json(res,200,{mode,error,energyMode,plugged});
  } catch { return json(res,503,{error:'Cannot reach the local controller.'}); }
}
const child = spawn(process.execPath, ['/opt/homebrew/bin/pi-web', '--hostname', '127.0.0.1',
  '--port', String(internalPort), '--no-open'], { cwd: root, env: process.env, stdio: ['ignore', 'inherit', 'inherit'] });
let closing = false;
function close() { if (!closing) { closing = true; child.kill('SIGTERM'); server.close(); } }
process.on('SIGTERM', close); process.on('SIGINT', close);
child.on('exit', code => { if (!closing) { console.error(`Pi Web exited (${code})`); process.exit(code || 1); } });

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function call(args) {
  return new Promise((resolve, reject) => execFile(python, [controller, ...args, '--json'],
    { cwd: root, env: { ...process.env, PI_CODING_AGENT_DIR: path.join(root, 'pi-agent') }, timeout: 20000, maxBuffer: 1024 * 1024 },
    (error, stdout, stderr) => {
      if (error) return reject(new Error((stderr || stdout || error.message).trim()));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`Invalid controller response: ${stdout}`)); }
    }));
}
function body(req) {
  return new Promise((resolve, reject) => { let data = ''; req.setEncoding('utf8'); req.on('data', chunk => {
    data += chunk; if (data.length > 16384) { reject(new Error('Request too large')); req.destroy(); }
  }); req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { reject(new Error('Invalid JSON')); } }); req.on('error', reject); });
}
async function overnight(req, res) {
  try {
    if (req.method === 'GET') {
      const id = new URL(req.url, 'http://localhost').searchParams.get('sessionId');
      if (!id) return json(res, 400, { error: 'sessionId is required' });
      return json(res, 200, await call(['status', '--session-id', id]));
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
    const input = await body(req);
    if (!input.sessionId || typeof input.sessionId !== 'string') return json(res, 400, { error: 'sessionId is required' });
    if (input.action === 'start') return json(res, 200, await call(['start', '--session-id', input.sessionId, '--hours', String(input.hours)]));
    if (['stop','pause','resume'].includes(input.action)) return json(res, 200, await call([input.action, '--session-id', input.sessionId]));
    return json(res, 400, { error: 'Unknown action' });
  } catch (error) { return json(res, 409, { error: error.message }); }
}
function proxy(req, res) {
  const upstream = http.request({ hostname: '127.0.0.1', port: internalPort, path: req.url,
    method: req.method, headers: { ...req.headers, 'accept-encoding': 'identity' } }, response => {
    const type = String(response.headers['content-type'] || '');
    if (!type.includes('text/html')) { res.writeHead(response.statusCode || 502, response.headers); response.pipe(res); return; }
    const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => {
      let html = Buffer.concat(chunks).toString('utf8');
      html = html.includes('</body>') ? html.replace('</body>', '<script src="/overnight.js" defer></script><script src="/local-profile.js" defer></script></body>') : html + '<script src="/overnight.js" defer></script><script src="/local-profile.js" defer></script>';
      const headers = { ...response.headers, 'content-length': Buffer.byteLength(html) }; delete headers['content-encoding']; delete headers['etag'];
      res.writeHead(response.statusCode || 200, headers); res.end(html);
    });
  });
  upstream.on('error', error => { if (!res.headersSent) json(res, 502, { error: `Pi Web unavailable: ${error.message}` }); else res.destroy(); });
  req.pipe(upstream);
}
const server = http.createServer(async (req, res) => {
  if (req.url === '/api/local-profile') return profile(req,res);
  if (req.url === '/local-profile.js') {
    res.writeHead(200, {'Content-Type':'text/javascript','Cache-Control':'no-store'});
    return res.end(profileUI);
  }
  if (req.url?.startsWith('/chat') || req.url?.startsWith('/api/chat')) {
    try { if (await chat(req, res)) return; }
    catch { return json(res, 400, { error: 'Invalid Chat URL.' }); }
  }
  if (req.url === '/overnight.js') { res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }); return res.end(client); }
  if (req.url?.startsWith('/api/overnight')) {
    const host = '127.0.0.1:' + publicPort;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host) ||
        req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.method === 'POST' && req.headers['content-type']?.split(';')[0] !== 'application/json'))
      return json(res,403,{error:'Use the local Pi Web address.'});
    return overnight(req, res);
  }
  // Leave an existing interactive turn untouched while takeover is pending.
  const match = req.url?.match(/^\/api\/agent\/([^/?]+)\/?(?:\?.*)?$/);
  if (req.method === 'POST' && match && !['new','debug'].includes(match[1])) {
    try {
      const id = decodeURIComponent(match[1]);
      if (!/^[\w-]+$/.test(id)) return json(res, 400, { error: 'Invalid session ID.' });
      // A new Web session has no transcript until its first turn.
      if (existsSync(path.join(root, 'state', 'overnight', 'runs', id, 'status.json'))) {
        const state = await call(['status', '--session-id', id]);
        if (state.agent_pid_exists || state.active && state.phase !== 'waiting_for_pi_web_session')
          return json(res, 409, { error: 'Overnight Run owns this session. Stop it before submitting interactive work.' });
      }
    } catch { return json(res, 409, { error: 'Cannot verify Overnight ownership. Refresh before submitting work.' }); }
  }
  proxy(req, res);
});
server.on('upgrade', (req, socket, head) => {
  const upstream = http.request({ hostname: '127.0.0.1', port: internalPort, path: req.url, method: req.method, headers: req.headers });
  upstream.on('upgrade', (response, remote, remoteHead) => {
    const lines = Object.entries(response.headers).map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value}`).join('\r\n');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines}\r\n\r\n`);
    if (remoteHead.length) socket.write(remoteHead); if (head.length) remote.write(head);
    remote.pipe(socket).pipe(remote);
  });
  upstream.on('error', () => socket.destroy()); upstream.end();
});
server.listen(publicPort, '127.0.0.1', () => console.log(`Pi Web + Overnight Run: http://127.0.0.1:${publicPort}/`));
