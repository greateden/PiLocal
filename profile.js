// Shared between Pi Web and Chat. Read only when displayed or the user changes the profile.
(() => {
  const menu = document.querySelector('[data-local-profile]');
  if (!menu) return;
  const note = document.querySelector('[data-profile-note]');
  const names = { standard:'Standard', max:'Max · AC', day:'Day · AC', night:'Night · AC', battery:'Battery' };
  const hints = {
    standard:'Original behaviour. Automatic fans for Chat and Smart Max for research.',
    max:'Full throughput and Smart Max during requests.',
    day:'80% duty target. Smart Max can engage during hot requests. Waits for cooling before new work.',
    night:'Quiet AC target. A long request can still raise fan speed.',
    battery:'25% duty target. New work pauses at 30% charge on battery.'
  };
  let current;
  async function update(mode) {
    menu.disabled = true;
    try {
      const res = await fetch('/api/local-profile', mode ? {method:'POST',
        headers:{'content-type':'application/json'},body:JSON.stringify({mode})} : {cache:'no-store'});
      const data = await res.json();
      if (!res.ok || !Object.hasOwn(names,data.mode)) throw Error(data.error || 'Controller unavailable');
      if (!current) menu.replaceChildren(...Object.entries(names).map(([key,name])=>new Option(name,key)));
      current = data.mode;
      const source = data.plugged === true ? 'AC' : data.plugged === false ? 'Battery' : 'Unknown source';
      const energy = {automatic:'Automatic',low:'Low Power Mode',high:'High Power Mode'}[data.energyMode];
      const reading = 'Last check · ' + source + ' · ' + (energy || 'Unknown energy mode');
      menu.title = reading + '\n' + hints[current];
      note.textContent = [reading, data.error || (mode ? hints[current] : '')].filter(Boolean).join('. ');
    } catch (e) { note.textContent = e.message; }
    finally {
      if (current) menu.value = current;
      menu.disabled = !current;
    }
  }
  menu.addEventListener('change',()=>update(menu.value));
  document.addEventListener('visibilitychange',()=>{ if (!document.hidden && !menu.disabled) update(); });
  update();
})();
