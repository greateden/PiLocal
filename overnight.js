(() => {
  'use strict';
  const chat = document.createElement('a');
  chat.href = '/chat';
  chat.textContent = 'Chat';
  chat.title = 'Local Chat without project tools';
  chat.style.cssText = 'position:fixed;z-index:10001;right:8px;bottom:80px;padding:7px 10px;border:1px solid var(--border,#666);border-radius:10px;color:var(--text,#eee);background:var(--bg-panel,#181818);font:600 13px system-ui;text-decoration:none';
  chat.addEventListener('click', () => {
    try { sessionStorage.setItem('pi:research', location.pathname+location.search+location.hash); } catch {}
  });
  document.body.appendChild(chat);
  const panel = document.createElement('section');
  panel.id = 'overnight-control';
  panel.setAttribute('aria-label', 'Overnight Run');
  panel.innerHTML = `<style>
    #overnight-control{--on-w:min(320px,calc(100vw - 44px));position:fixed;inset:0;z-index:10000;pointer-events:none;font:13px/1.35 system-ui,sans-serif;color:var(--text,#eee)}
    #overnight-control[hidden]{display:none}
    #overnight-control .on-body,#overnight-control .on-handle{pointer-events:auto;border:1px solid var(--border,#555);background:var(--bg-panel,#181818);box-shadow:-4px 6px 24px #0006}
    #overnight-control .on-body{position:fixed;right:0;top:12px;width:var(--on-w);max-height:calc(100vh - 240px);padding:12px;border-right:none;border-radius:10px 0 0 10px;overflow:auto;visibility:hidden;transform:translateX(100%);transition:transform .18s ease,visibility 0s linear .18s}
    #overnight-control.on-open .on-body{visibility:visible;transform:translateX(0);transition:transform .18s ease,visibility 0s}
    #overnight-control .on-handle{position:fixed;right:0;top:44px;width:30px;height:112px;display:flex;flex-direction:column;align-items:center;gap:6px;margin:0;padding:8px 0;border-right:none;border-radius:8px 0 0 8px;color:inherit;cursor:pointer;writing-mode:vertical-rl;transition:transform .18s ease}
    #overnight-control.on-open .on-handle{transform:translateX(calc(-1*var(--on-w)))}
    #overnight-control .on-dot{width:9px;height:9px;flex:none;border-radius:50%;background:#8a8a8a}
    #overnight-control .on-handle.on-active .on-dot{background:#70d68b}
    #overnight-control .on-handle.on-pending .on-dot{background:#ffad66}
    #overnight-control .on-handle.on-error .on-dot{background:#ff7b72}
    @media (prefers-color-scheme:light){#overnight-control{color:var(--text,#222)}#overnight-control .on-body,#overnight-control .on-handle{border-color:var(--border,#bbb);background:var(--bg-panel,#f5f5f7);box-shadow:-4px 6px 24px #0003}}
    @media (prefers-reduced-motion:reduce){#overnight-control .on-body,#overnight-control .on-handle{transition:none}}
    @media (max-width:600px){#overnight-control .on-body{top:8px;max-height:calc(100vh - 200px)}#overnight-control .on-handle{top:24px;height:96px}}
    #overnight-control .on-row{display:flex;gap:7px;align-items:center;margin-top:8px}#overnight-control button,#overnight-control select,#overnight-control input{font:inherit;padding:6px;border-radius:5px;border:1px solid var(--border,#666);background:var(--bg,#111);color:inherit}#overnight-control button{cursor:pointer;background:var(--accent-bg,#274c77)}#overnight-control button:disabled{opacity:.5;cursor:default}#overnight-control select{flex:1}#overnight-control input{width:85px}#overnight-control .on-project{overflow-wrap:anywhere;color:var(--text-dim,#aaa);margin-top:7px;font-size:12px}#overnight-control .on-status{margin-top:8px;white-space:pre-wrap}#overnight-control .on-green{color:#70d68b}#overnight-control .on-orange{color:#ffad66}#overnight-control .on-red{color:#ff7b72}#overnight-control .on-blue{color:#79b8ff}#overnight-control .on-stop{background:#633333}#overnight-control strong{font-size:14px}
  </style>
  <button id="on-handle" class="on-handle" type="button" aria-expanded="false" aria-controls="on-body" title="Overnight Run"><span class="on-dot" aria-hidden="true"></span><span>Overnight</span></button>
  <div class="on-body" id="on-body"><strong>Overnight Run</strong><span id="on-pending"></span><div class="on-project" id="on-project">Verifying selected session…</div>
  <p>Before the brief, send <code>/strategy persistent</code> for adaptive pacing. Use <code>/research on</code> for plans and records.</p>
  <div class="on-row"><label for="on-profile">Power</label><select data-local-profile id="on-profile" disabled><option>Checking…</option></select></div>
  <div class="on-project" data-profile-note role="status"></div>
  <div class="on-row"><select id="on-hours" aria-label="Duration"><option value="1">1 hour</option><option value="3">3 hours</option><option value="6">6 hours</option><option value="10" selected>10 hours (default)</option><option value="custom">Custom…</option></select><input id="on-custom" type="number" min="0.000001" step="any" value="10" aria-label="Custom hours" hidden><button id="on-start">Start</button><button id="on-pause" hidden>Pause</button><button id="on-resume" hidden>Resume</button><button id="on-stop" class="on-stop" hidden>Safe stop</button></div><div class="on-status" id="on-status" role="status"></div></div>`;
  document.body.appendChild(panel);
  const $ = id => panel.querySelector('#' + id);
  let session = '', request = 0, busy = false, timer;
  const openKey = 'pi-local:overnight-open';
  let open = false, lastState = null;
  try { open = localStorage.getItem(openKey) === '1'; } catch { open = false; }
  function handleLabel(state) {
    const active = !!state?.active;
    const pending = active && ['starting','waiting_for_pi_web_session'].includes(state.phase);
    return `${open ? 'Close' : 'Open'} Overnight Run \u00b7 ${active ? (pending ? 'pending takeover' : 'running') : 'idle'}`;
  }
  function applyOpen() {
    panel.classList.toggle('on-open', open);
    $('on-handle').setAttribute('aria-expanded', String(open));
    $('on-handle').setAttribute('aria-label', handleLabel(lastState));
  }
  applyOpen();
  const current = () => new URL(location.href).searchParams.get('session') || '';
  function hours() { const value = $('on-hours').value === 'custom' ? Number($('on-custom').value) : Number($('on-hours').value); if (!Number.isFinite(value) || value <= 0) throw new Error('Duration must be a positive finite number.'); return value; }
  function remaining(state) {
    const minutes = Math.ceil(Math.max(0, Number(state.remaining_seconds ?? (state.deadline - Date.now()/1000)) || 0)/60);
    return `${Math.floor(minutes/60)}h ${minutes%60}m remaining`;
  }
  async function api(options) { const response = await fetch('/api/overnight' + (options ? '' : `?sessionId=${encodeURIComponent(session)}`), options ? { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({...options, sessionId:session}) } : {cache:'no-store'}); const data = await response.json(); if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`); return data; }
  function render(state) {
    const active = !!state.active, stopping = active && state.phase === 'stopping_after_turn';
    const pausing = active && state.phase === 'pausing_after_turn';
    const pending = active && ['starting','waiting_for_pi_web_session'].includes(state.phase);
    // The handle is the collapsed-state affordance: it reports activity while the drawer is shut.
    const handle = $('on-handle');
    handle.classList.toggle('on-active', active && !pending);
    handle.classList.toggle('on-pending', pending);
    handle.classList.toggle('on-error', !active && (!!state.stale || !!state.error));
    handle.title = active ? `Overnight Run \u00b7 ${remaining(state)}` : 'Overnight Run';
    lastState = state;
    handle.setAttribute('aria-label', handleLabel(state));
    $('on-project').textContent = state.project || state.target?.project ? `Verified project: ${state.project || state.target.project}` : 'No verified project';
    const interrupted = !active && (state.phase === 'paused' || state.stale) && state.deadline > Date.now()/1000;
    $('on-start').hidden = active || interrupted;
    $('on-stop').hidden = !active && !interrupted;
    $('on-stop').disabled = stopping;
    $('on-hours').disabled = $('on-custom').disabled = active || interrupted;
    $('on-status').className = 'on-status ' + (state.stale ? 'on-red' : pending ? 'on-orange' : active ? 'on-green' : state.error ? 'on-red' : 'on-blue');
    if (pending) $('on-status').textContent = state.phase === 'waiting_for_pi_web_session' ?
      `Waiting for Pi Web · ${remaining(state)}\nThe supervisor has no control over the current turn. The clock is running.` : 'Starting verified controller…';
    else if (stopping) $('on-status').textContent = 'Safe stop requested. Finishing the current turn and preserving saved results.';
    else if (pausing) $('on-status').textContent = 'Pausing after this turn. The clock keeps running.';
    else if (active) $('on-status').textContent = `Running · ${remaining(state)}\nBrowser closure does not stop execution.`;
    else if (state.stale) $('on-status').textContent = 'Stale historical status (process identity not verified). Not running.';
    else if (state.phase && !['none','starting'].includes(state.phase)) $('on-status').textContent = `Last run: ${state.effective_phase || state.phase}${state.result ? ` · ${state.result}` : ''}`;
    else $('on-status').textContent = 'Duration starts when the controller is launched; takeover waiting time is included.';
    $('on-pause').hidden = !active || stopping || pausing;
    $('on-resume').hidden = !interrupted || state.phase === 'stopping_after_turn';
    if (interrupted) $('on-status').textContent = (state.stale ? 'Interrupted' : 'Paused') +
      ' · original deadline ' + new Date(state.deadline*1000).toLocaleString();
    const pace=state.persistent;
    if (pace) $('on-status').textContent+='\nPersistent · '+(pace.observation||'starting')+' · '+pace.reserve_seconds+'s reserved';
    const a = state.turn_activity;
    if (a && !pending) $('on-status').textContent +=
      `\nLatest turn · ${a.tool_results} tool results (${a.tool_errors} errors) · ${a.compactions} compactions · ${a.outcomes} recorded outcomes${a.open_plan ? ' · plan open' : ''}`;
  }
  function poll() {
    clearTimeout(timer);
    if (!session || document.hidden) return;
    if (lastState?.active || open) timer = setTimeout(refresh, 5000);
    else timer = setTimeout(refresh, 60000);
  }
  async function refresh() { clearTimeout(timer); if (!session || busy || document.hidden) return; const ticket = ++request; try { const state = await api(); if (ticket === request) render(state); } catch (error) { if (ticket === request) { $('on-status').className='on-status on-red'; $('on-status').textContent=error.message; } } finally { if (ticket === request) poll(); } }
  function select() {
    const id = current();
    if (id === session) return;
    session = id;
    request++;
    panel.hidden = !id;
    $('on-status').textContent = '';
    $('on-project').textContent = 'Verifying selected session…';
    lastState = null;
    for (const button of ['start','pause','resume','stop']) $('on-'+button).hidden = true;
    clearTimeout(timer);
    if (id) refresh();
  }
  $('on-handle').addEventListener('click', () => { open = !open; applyOpen(); if (open) refresh(); else poll(); try { localStorage.setItem(openKey, open ? '1' : '0'); } catch { /* private mode: keep the in-memory choice */ } });
  $('on-hours').addEventListener('change', () => { $('on-custom').hidden = $('on-hours').value !== 'custom'; });
  for (const action of ['start','pause','resume','stop']) $('on-'+action).onclick = async () => {
    if (busy || (lastState?.session_id ?? lastState?.target?.session_id) !== session || current() !== session) return;
    busy = true;
    const ticket = ++request;
    clearTimeout(timer);
    try {
      const result = await api(action === 'start' ? {action,hours:hours()} : {action});
      if (ticket === request) $('on-status').textContent = result.message || 'Updating status…';
    } catch (error) {
      if (ticket === request) {
        $('on-status').className = 'on-status on-red';
        $('on-status').textContent = error.message;
      }
    } finally {
      busy = false;
      timer = setTimeout(refresh, ticket === request ? 2500 : 0);
    }
  };
  document.addEventListener('visibilitychange',()=>{ if (document.hidden) clearTimeout(timer); else refresh(); });
  new MutationObserver(select).observe(document.documentElement,{subtree:true,childList:true}); window.addEventListener('popstate',select); select();
})();
