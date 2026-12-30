'use strict';
const $ = id => document.getElementById(id);
const make = (tag,text,cls) => {
  const el=document.createElement(tag);
  if (text) el.textContent=text;
  if (cls) el.className=cls;
  return el;
};
let doc, request, reuse, busy=false;
const end = () => { $('scroll').scrollTop=$('scroll').scrollHeight; };
const post = data => ({method:'POST',headers:{'content-type':'application/json'},
  body:JSON.stringify({id:doc.id,revision:doc.revision,...data})});
async function api(url='/api/chat',options) {
  const r=await fetch(url,options);
  if (!r.ok) throw Error((await r.json()).error || 'Request failed.');
  return r;
}
function status(text,error=false) {
  $('status').textContent=text;
  $('status').classList.toggle('warning',error);
}
function lock(on) {
  busy=on;
  for (const el of document.querySelectorAll('button:not(#stop),input,textarea,select:not([data-local-profile])')) el.disabled=on;
  $('send').hidden=on;
  $('stop').hidden=!on || !request;
}
function link(source,text) {
  if (source?.local) {
    const button=make('button',text,'citation');
    button.title=source.title;
    button.onclick=()=>{
      const panel=button.closest('.answer').querySelector('details');
      panel.open=true;
      const index=Number(text.match(/\d+/)[0])-1;
      const excerpt=panel.querySelectorAll('blockquote')[index];
      excerpt.tabIndex=-1;
      excerpt.focus();
      excerpt.scrollIntoView({block:'center'});
    };
    return button;
  }
  if (!source?.url?.startsWith('https://')) return make('span',text+' (unverified)','warning');
  const a=make('a',text);
  a.href=source.url;
  a.title=source.title;
  a.target='_blank';
  a.rel='noopener noreferrer';
  return a;
}
function showChecks(el,turn) {
  if (turn.arithmetic) {
    const details=make('details');
    details.append(make('summary','CPU arithmetic · check assumptions'),make('pre',JSON.stringify(turn.arithmetic,null,2)));
    el.append(details);
  }
  if (turn.audit) {
    const details=make('details');
    details.append(make('summary','Whole table · CPU check · all rows'),make('pre',JSON.stringify(turn.audit,null,2)));
    el.append(details);
  }
}
function format(el,turn) {
  // No model-controlled HTML, auto-links, network images or speculative citations.
  el.replaceChildren();
  const blocks=turn.answer.split(/\x60{3}/);
  let cited=false;
  function inline(target,block) {
    for (const part of block.split(/(\[\d+\]|\*\*[^*\n\[]+\*\*|\x60[^\x60\n]+\x60)/)) {
      if (/^\[\d+\]$/.test(part)) {
        if (!turn.sources.length) { target.append(part);continue; }
        const s=turn.sources[Number(part.slice(1,-1))-1];
        if (s) cited=true;
        target.append(link(s,part));
      } else if (part.startsWith('**') && part.endsWith('**')) target.append(make('strong',part.slice(2,-2)));
      else if (part.startsWith('\x60') && part.endsWith('\x60')) target.append(make('code',part.slice(1,-1)));
      else target.append(part);
    }
  }
  const cells=line=>line.trim().slice(1,-1).split('|').map(cell=>cell.trim());
  const row=line=>/^\s*\|.*\|\s*$/.test(line);
  for (const [i,block] of blocks.entries()) {
    if (i%2) { el.append(make('pre',block));continue; }
    const lines=block.split('\n');
    for (let n=0;n<lines.length;n++) {
      if (row(lines[n]) && row(lines[n+1]) && cells(lines[n+1]).every(c=>/^:?-{2,}:?$/.test(c))
          && row(lines[n+2])) {
        const table=make('table');
        const add=(tag,line)=>{
          const tr=table.insertRow();
          for (const value of cells(line)) {
            const cell=make(tag);
            inline(cell,value);
            tr.append(cell);
          }
        };
        add('th',lines[n]);
        n++;
        while (row(lines[n+1])) add('td',lines[++n]);
        el.append(table);
      } else inline(el,lines[n]+(n+1<lines.length?'\n':''));
    }
  }
  showChecks(el,turn);
  if (turn.notice) el.append(make('p',turn.notice,'warning'));
  if (turn.searches?.length) el.append(make('small','Searched · '+turn.searches.join(' → '),'trace'));
  if (turn.sources.length) {
    if (turn.citationWarning || !cited)
      el.append(make('p',turn.citationWarning || 'No inline references matched the retrieved pages.','warning'));
    const panel=make('details');
    panel.append(make('summary',turn.provider+' · '+turn.sources.length+(turn.sources.length===1?' source':' sources')+' · Check excerpts'));
    turn.sources.forEach((s,i)=>{
      panel.append(link(s,'['+(i+1)+'] '+s.title));
      if (s.indexed) panel.append(make('small',' · Index copy · fetched'));
      if (s.retrieved) panel.append(make('small',' · '+new Date(s.retrieved).toLocaleString()));
      panel.append(make('blockquote',s.passage));
    });
    el.append(panel);
  }
}
function append(turn,i,streaming=false) {
  $('empty').hidden=true;
  const answer=make('div',null,'answer');
  $('messages').append(make('div',turn.question,'question'),answer);
  if (streaming) { showChecks(answer,turn); return answer; }
  format(answer,turn);
  const meta=[turn.model,turn.level==='none'?'instant':turn.level];
  if (turn.strategy && turn.strategy!=='standard') meta.push(turn.strategy+' · '+turn.steps.join(' → '));
  if (turn.calls) meta.push(turn.calls+(turn.calls===1?' call':' calls'));
  if (turn.elapsedMs) meta.push((turn.elapsedMs/1000).toFixed(1)+'s');
  if (turn.omitted) meta.push(turn.omitted+' earlier turns outside context');
  const row=make('footer');
  row.append(make('span',meta.join(' · ')));
  if (turn.finish==='stop') {
    const pin=make('button',turn.pinned?'Unpin':'Pin');
    pin.title='Keep this exchange in the active context';
    pin.onclick=async()=>{
      lock(true);
      try {
        doc=await (await api('/api/chat',post({pin:i}))).json();
        pin.textContent=doc.turns[i].pinned?'Unpin':'Pin';
      } catch(e) {status(e.message,true);} finally {lock(false);}
    };
    row.append(pin);
    if (turn.sources.length) {
      const saved=make('button','Use sources offline');
      saved.onclick=()=>{ web('off',i); $('question').focus(); };
      row.append(saved);
    }
  } else {
    row.append(make('span',turn.error || (turn.finish==='length'?'Answer limit reached.':'Interrupted. Excluded from context.'),'warning'));
    const retry=make('button','Edit and retry');
    retry.onclick=()=>{ $('question').value=turn.question; web(turn.search || (turn.query?'force':'off'),turn.reuse); $('query').value=turn.query; $('question').focus(); };
    row.append(retry);
    if (turn.strategy==='persistent' && i===doc.turns.length-1) {
      const resume=make('button','Resume offline');
      resume.onclick=()=>send(true);
      row.append(resume);
    }
  }
  $('messages').append(row);
}
function render() {
  $('messages').replaceChildren();
  $('empty').hidden=doc.turns.length>0;
  doc.turns.forEach((t,i)=>append(t,i));
  end();
}
async function menu() {
  const {cpu,items}=await (await api()).json();
  $('research').hidden=cpu;
  const profile = document.querySelector('[data-local-profile]');
  if (!cpu && profile.hidden) {
    profile.hidden=false;
    const script=make('script');
    script.src='/local-profile.js';
    document.head.append(script);
  }
  $('model').textContent=cpu?'Qwen3.5-4B · CPU fallback':'Flash-Next · Local';
  if (cpu) $('hint').textContent='CPU fallback · Auto and Instant answer directly. Manual reasoning can take several minutes.';
  $('threads').replaceChildren();
  $('history').replaceChildren(new Option('New chat',''));
  for (const {id,title} of items) {
    const b=make('button',title,id===doc.id?'selected':'');
    b.title=title;
    b.onclick=()=>select(id);
    $('threads').append(b);
    $('history').add(new Option(title,id));
  }
  $('history').value=doc.id || '';
}
function web(mode,index,files=false) {
  reuse=index;
  $('web').value=mode;
  $('reuse').hidden=index==null;
  if (index!=null) $('reuse').textContent='× Saved sources from answer '+(index+1)+' · offline';
  if (!files) $('files').value='';
  $('attached').hidden=!files;
  if (files) $('attached').textContent='× '+[...$('files').files].map(f=>f.name).join(', ');
  $('online').hidden=mode!=='force';
  if (mode!=='force') $('query').value='';
  $('disclosure').hidden=mode==='off' && !files;
  $('disclosure').textContent=files ? 'Offline · This turn only. Excerpts are saved with your answer.' :
    'Public keywords may go to Exa, Bing or other search sites. Choose Web off for private questions.';
}
function remember(id) {
  history.replaceState(null,'',id?'/chat?id='+id:'/chat');
  try { sessionStorage.setItem('pi:chat',id||''); } catch {}
}
async function select(id) {
  if (busy) return;
  lock(true);
  try {
    doc=id ? await (await api('/api/chat?id='+encodeURIComponent(id))).json() : {revision:0,turns:[]};
    $('question').value='';
    $('strategy').value=doc.turns.at(-1)?.strategy || 'standard';
    web(doc.turns.at(-1)?.search==='off'?'off':'auto');
    remember(id);
    render();
    await menu();
    status('');
  } catch(e) {status(e.message,true);}
  finally {lock(false); $('question').focus();}
}
$('new').onclick=()=>select('');
$('reuse').onclick=()=>web('off');
$('history').onchange=()=>select($('history').value);
$('web').onchange=()=>web($('web').value);
$('attach').onclick=()=>$('files').click();
$('attached').onclick=()=>web('off');
$('files').onchange=()=>{
  const files=[...$('files').files];
  if (files.length>4 || files.reduce((n,f)=>n+f.size,0)>64000) {
    web('off');
    return status('Choose up to four text files totalling at most 64 KB.',true);
  }
  web('off',null,!!files.length);
  status('');
  $('question').focus();
};
$('stop').onclick=()=>request?.abort();
$('question').onkeydown=e=>{
  if (e.key==='Enter' && !e.shiftKey && !e.isComposing) {e.preventDefault();e.target.form.requestSubmit();}
};
document.querySelector('form').onsubmit=async e=>{
  e.preventDefault();
  return send(false);
};
async function send(resume) {
  if (busy || (!resume && !$('question').value.trim())) return;
  request=new AbortController();
  lock(true);
  const question=$('question').value;
  const query=$('query').value;
  const search=resume?'off':$('web').value;
  const files=resume?[]:[...$('files').files];
  status(files.length?'Reading on this Mac…':query?'Reading public pages…':search==='off'?'Waiting for the local model…':'Checking sources with the local model…');
  try {
    const documents=files.length ? await Promise.all(files.map(async f=>({
      name:f.name,text:new TextDecoder('utf-8',{fatal:true}).decode(await f.arrayBuffer())
    }))) : undefined;
    const r=await api('/api/chat',{...post(resume?{resume:true,progress:true}:{question,query,reuse,search,documents,progress:true,strategy:$('strategy').value,effort:$('level').value}),signal:request.signal});
    let pending='',answer,done;
    for await (const chunk of r.body.pipeThrough(new TextDecoderStream())) {
      const lines=(pending+chunk).split('\n');
      pending=lines.pop();
      for (const line of lines) {
        const event=JSON.parse(line);
        if (event.error) throw Error(event.error);
        if (event.status) status(event.status);
        if (event.turn) {
          remember(event.id);
          doc.id=event.id;
          doc.revision=event.revision;
          doc.turns.push(event.turn);
          $('question').value='';
          web(search==='off'?'off':'auto');
          answer=append(event.turn,doc.turns.length-1,true);
          end();
          status(event.turn.level==='none'?'Answering…':'Thinking · '+event.turn.level);
        }
        if (event.delta) {
          const s=$('scroll'), follow=s.scrollTop+s.clientHeight>=s.scrollHeight-80;
          answer.append(event.delta);
          status('');
          if (follow) end();
        }
        if (event.done) {
          done=true;
          doc.turns[doc.turns.length-1]=event.done;
          doc.revision=event.revision;
          render();
          status('');
        }
      }
    }
    if (!done) throw Error('Incomplete stream. Reload to recover the saved exchange.');
    await menu();
  } catch(e) {
    if (request.signal.aborted && doc.id) {
      try { doc=await (await api('/api/chat?id='+doc.id)).json();render();await menu(); } catch {}
    }
    status(request.signal.aborted?'Stopped.':e.message,true);
  } finally {request=null;lock(false);$('question').focus();}
};
let id=new URL(location.href).searchParams.get('id');
try {
  id??=sessionStorage.getItem('pi:chat');
  const back=sessionStorage.getItem('pi:research');
  if (back && new URL(back,location.href).origin===location.origin && back.startsWith('/')) $('research').href=back;
} catch {}
doc={revision:0,turns:[]};
select(id);
