import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import research from './research.ts';
import { dayCooling, gate, Power, thinkingBudget } from './power.mjs';

function fixture() {
  let command, strategy, check, tool, before, context, toolCall, compact, active = ['read'];
  const branch = [];
  const ctx = { cwd: '/sample', model: { provider: 'pi-local', id: 'flash' },
    ui: { notify() {} }, sessionManager: { getBranch: () => branch } };
  research({
    registerCommand(name, c) { if (name==="strategy") strategy=c; else command = c; },
    registerTool(t) { if (t.name === 'research_check') check=t; else tool=t; },
    on(event, fn) {
      if (event === 'tool_call') toolCall=fn;
      if (event === 'context') context=fn;
      if (event === 'session_before_compact') compact=fn;
      if (event === 'before_agent_start') before=fn;
    },
    getActiveTools: () => active,
    setActiveTools(names) { active = names; },
    appendEntry(customType, data) { branch.push({ type: 'custom', customType, data }); },
  });
  const result = (text, isError = false) => branch.push({ type: 'message', id: 'x' + branch.length,
    message: { role: 'toolResult', toolName: 'bash', content: [{ type: 'text', text }], isError } });
  return { ctx, branch, result, project: messages => context({messages},ctx).messages, call:(name,input)=>toolCall({toolName:name,input},ctx), active: () => active,
    choose: s => strategy.handler(s,ctx), set: s => command.handler(s, ctx), start: prompt => before({prompt}, ctx),
    snapshot: event => compact({reason:'threshold',signal:{}, ...event}, ctx)?.compaction,
    clock: () => context({messages:[]},ctx)?.messages.at(-1),
    compact: () => context({ messages: [{ role: 'compactionSummary', summary: 'abridged' }] }, ctx),
    check: args => check.execute('check', args, null, null, ctx),
    run: args => tool.execute('id', args, null, null, ctx) };
}

const plan = { action: 'plan', question: 'Stable across topics?', test: 'Hold out a topic', next: 'Check controls' };
const decision = { action: 'against', finding: 'No transfer', quote: 'gain=-7', control: 'control=ok', next: 'Stop' };

test('records follow the active local branch and working directory', async () => {
  const f = fixture();
  f.start();
  assert.deepEqual(f.active(), ['read']);
  await assert.rejects(f.run(plan), /off/);
  f.set('on');
  f.start();
  assert.deepEqual(f.active(), ['read', 'research_record', 'research_check']);
  await f.run(plan);
  f.branch.push({ type: 'compaction', summary: 'lost detail' });
  f.ctx.model.id = 'next-local';
  assert.match(f.start().message.content, /Hold out a topic/);
  assert.match(f.compact().messages[0].summary, /Hold out a topic/);
  f.ctx.model.provider = 'hosted';
  assert.equal(f.start(), undefined);
  assert.equal(f.compact(), undefined);
  assert.deepEqual(f.active(), ['read']);
  await assert.rejects(f.run(plan), /off/);
  f.ctx.model.provider = 'pi-local';
  f.ctx.cwd = '/other';
  assert.equal(f.start(), undefined);
  f.ctx.cwd = '/sample';
  f.branch.splice(1);
  assert.equal(f.start(), undefined);
  f.set('off');
  await assert.rejects(f.run(plan), /off/);
});

test('automatic research compaction carries scope across split turns without recursive summaries', async()=>{
  const f=fixture();
  const prep={firstKeptEntryId:'kept',tokensBefore:132412,previousSummary:'obsolete'.repeat(9000),
    fileOps:{read:new Set(['first','check']),written:new Set(['check']),edited:new Set(['draft'])}};
  const input={preparation:prep};
  const user=(id,text)=>({type:'message',id,message:{role:'user',content:[{type:'text',text}]}});
  assert.equal(f.snapshot(input),undefined);
  f.set('on Fixed scope');
  f.branch.push(user('one','Only read fixture data. Unit is pair.'),user('bad','withdrawn instruction'),
    {type:'context_edit',targetId:'bad',replacement:null}, user('two','noise '.repeat(15000)),
    user('three','Correction: keep nulls.'),user('kept','retained elsewhere'));
  await f.run(plan);
  const entry=f.snapshot(input);
  assert.equal(entry.firstKeptEntryId,'kept');
  assert.equal(entry.tokensBefore,132412);
  assert.deepEqual(entry.details.readFiles,['first']);
  assert.match(entry.summary,/Only read fixture/);
  assert.match(entry.summary,/Correction: keep nulls/);
  assert.doesNotMatch(entry.summary,/obsolete|withdrawn instruction|retained elsewhere/);
  assert.ok(entry.summary.length<22000);
  f.branch.push({type:'compaction',...entry});
  assert.equal(f.snapshot(input).summary,entry.summary);
  assert.match(f.compact().messages[0].summary,/Hold out a topic/);
  assert.equal(f.snapshot({...input,reason:'manual'}),undefined);
  f.ctx.model.provider='other';
  assert.equal(f.snapshot(input),undefined);
});

test('acknowledgement-only Web brief never executes work, continuation restores tools',()=>{
  const f=fixture();
  f.set('on');
  f.start('FIRST RESPONSE ONLY\nAcknowledge. Do not begin\n execution during this initial response.');
  for (const tool of ['bash','edit','read','research_collaboration']) assert.ok(f.call(tool,{}).block);
  f.start('Continue within the original permissions.');
  const input={command:'python3 test.py'};
  assert.equal(f.call('bash',input),undefined);
  assert.equal(input.timeout,undefined);
});

test('supervised foreground probes have a finite budget with an explicit override and one reminder per stage', t=>{
  const f=fixture(), env=process.env;
  const key='PI_LOCAL_OVERNIGHT_UNTIL', old=env[key];
  t.after(()=>{if(old===undefined) delete env[key]; else env[key]=old;});
  env[key]=String(Date.now()/1000+1800);
  const input={command:'python3 probe.py'};
  f.call('bash',input);
  assert.ok(input.timeout >= 1798 && input.timeout <= 1800);
  delete input.timeout;
  f.set('on');
  f.call('bash',input);
  assert.equal(input.timeout,300);
  const longer={...input,timeout:900};
  f.call('bash',longer);assert.equal(longer.timeout,900);
  assert.match(f.clock().content,/deliverables/);
  assert.equal(f.clock(),undefined);
  env[key]=String(Date.now()/1000+90);
  f.call('bash',longer);assert.ok(longer.timeout>=88 && longer.timeout<=90);
  assert.match(f.clock().content,/checkpoint now/);
  env[key]='1';
  assert.ok(f.call('bash',input).terminate);
});

test('a partial verdict and a failed coverage gate do not licence a decisive interpretation',async()=>{
  const f=fixture(); f.set('on');
  await f.run(plan);
  const quote='score=0.6 gap=-0.1 verdict: partial - between the two regimes';
  f.result(quote+' count=10 control=ok "gate_pass": false usable=False');
  for(const action of ['supports','against']){
    await assert.rejects(f.run({...decision,action,quote}),/unresolved/);
    for(const control of ['"gate_pass": false','usable=False'])
      await assert.rejects(f.run({...decision,action,quote:'count=10',control}),/failure/);
  }
  await f.run({...decision,action:'inconclusive',quote});
});

test('observation recovery pages real post-plan evidence without running or endorsing anything',async()=>{
  const f=fixture();f.set('on');
  const search={action:'observations',question:'gain'};
  f.result('gain=earlier');
  await assert.rejects(f.run(search),/open plan/);
  await f.run(plan);
  f.result(Array.from({length:8},(_,i)=>'gain='+i).join('\n'));
  f.branch.push({type:'compaction'});
  f.result('gain=invalid',true);
  const length=f.branch.length;
  const first=JSON.parse((await f.run(search)).content[0].text);
  assert.equal(first.untrusted[0].error,true);
  assert.equal(first.nextSkip,6);
  const rest=JSON.parse((await f.run({...search,skip:6})).content[0].text);
  assert.deepEqual(rest.untrusted.map(h=>h.excerpt),['gain=2','gain=1','gain=0']);
  assert.equal(f.branch.length,length);
  await assert.rejects(f.run({...decision,quote:'gain=invalid'}),/observations/);
  f.branch.push({type:'context_edit',targetId:rest.untrusted[0].id,replacement:null});
  assert.equal(JSON.parse((await f.run(search)).content[0].text).untrusted.length,1);
});

test('power logs cover sampled windows only and preserve peaks and missing energy',()=>{
  const records=[], p=new Power(w=>records.push(w));
  p.mode='night';
  p.observe(normal,1000);
  p.observe({...normal,sys_power:36},3000);
  p.observe({...normal,sys_power:50,battery_plugged:false,fans:[{rpm:3276}]},64000);
  p.observe({...normal,sys_power:18},65000);
  p.stop();p.stop();
  assert.equal(records.length,2);
  assert.deepEqual(records.map(r=>r.seconds),[2,1]);
  assert.equal(records[0].rpm,3276);
  assert.equal(records[0].offAC,1);
  assert.equal(records[0].errors,1);
  assert.equal(records[0].systemWh+records[1].systemWh,p.status.systemWh);
  const fresh=new Power(w=>records.push(w));
  fresh.observe(normal,100);
  fresh.stop();
  assert.equal(records.at(-1).systemWh,null);
});

test('outcomes need a prior plan, new tool output and distinct control evidence', async () => {
  const f = fixture();
  f.set('on');
  f.result('gain=-7 control=ok');
  await assert.rejects(f.run(decision), /open plan/);
  await f.run(plan);
  await assert.rejects(f.run(plan), /open plan/);
  await assert.rejects(f.run(decision), /matching/);
  f.result('gain=-7 control=ok', true);
  await assert.rejects(f.run(decision), /matching/);
  await f.run({ ...decision, action: 'instrument', finding: 'Parser failed' });
  await assert.rejects(f.run({ ...plan, test: ' HOLD out a topic  ' }), /already recorded/);
  await f.run({ ...plan, test: 'Repair parser, use held out topic' });
  f.result('gain=-7 control=ok');
  await assert.rejects(f.run({ ...decision, control: 'gain=-7' }), /distinct/);
  await assert.rejects(f.run({ ...decision, control: 'absent' }), /matching/);
  await assert.rejects(f.run({ ...decision, control: 'file header: control=ok' }), /for control.*result quote matched/);
  await f.run(decision);
  assert.equal(f.branch.at(-1).data.record.evidence.sha256.length, 64);
  const matches = await f.run({ action: 'recall', question: 'parser failed' });
  assert.equal(JSON.parse(matches.content[0].text).count, 1);
});

const normal = { battery_plugged: true, battery_percent: 45, memory: { pressure_level: 0 },
  temp: { cpu_temp_avg: 50, gpu_temp_avg: 53 }, fans: [{ rpm: 2400 }] };

test('admission uses AC, battery, pressure, heat and fan feedback independently', () => {
  const off = { ...normal, battery_plugged: false };
  assert.deepEqual(gate('standard', null), {});
  assert.match(gate('night', {}).error, /Incomplete/);
  assert.match(gate('max', off).error, /AC/);
  assert.deepEqual(gate('battery', off), {});
  assert.match(gate('battery', { ...off, battery_percent: 30 }).error, /reserve/);
  assert.equal(gate('max', { ...normal, memory: { pressure_level: 1 } }).wait, 'memory pressure');
  const hot = { ...normal, temp: { cpu_temp_avg: 70, gpu_temp_avg: 75 } };
  assert.equal(gate('night', hot).wait, 'cooling');
  assert.equal(gate('day', hot).wait, 'cooling');
  assert.deepEqual(gate('day', { ...normal, fans: [{ rpm: 3000 }] }), {});
  assert.equal(gate('night', { ...normal, fans: [{ rpm: 3000 }] }).wait, 'fan speed');
});

test('balanced cooling follows active heat and releases even if work is queued',()=>{
  const hot={cpu_temp_avg:65,gpu_temp_avg:75};
  assert.equal(dayCooling(1,normal.temp,false),false);
  assert.equal(dayCooling(1,hot,false),true);
  assert.equal(dayCooling(1,normal.temp,true),true);
  assert.equal(dayCooling(0,hot,true),false);
  for (const [mode,temperature] of [['day',68],['night',65],['battery',63]])
    assert.equal(gate(mode,{...normal,temp:{...normal.temp,gpu_temp_avg:temperature}}).wait,'cooling');
});
test('power samples exclude sleep gaps, pace work and stop on stale readings', async () => {
  const p = new Power();
  p.mode = 'night';
  for (const t of [1000, 3000, 78000]) p.observe({ ...normal, sys_power: 36 }, t);
  assert.equal(p.status.systemWh, 0.02);
  assert.equal(p.status.measuredSeconds, 2);
  p.finish(3000);
  assert.ok(p.status.cooldown <= 3 && p.status.cooldown >= 2.9);
  await assert.rejects(p.admit(() => false), /recent/);
  p.select('standard');
  assert.equal(p.status.cooldown, 0);
});

test('user direction survives compaction and similar tests require a specific change',async()=>{
  const f=fixture();
  f.set('on Explain the mechanism of lexical reuse');
  const p={...plan,test:'Measure held out accuracy with reversed ownership on independent pairs'};
  await f.run(p);
  f.result('gain=-7 control=ok');
  await f.run(decision);
  f.branch.push({type:'compaction'});
  assert.match(f.compact().messages[0].summary,/mechanism of lexical reuse/);
  const near={...p,test:'Measure held out accuracy with reversed ownership on independent pairs again.'};
  await assert.rejects(f.run(near),/Near-repeat/);
  await f.run({...near,change:'New preregistered replication data'});
  assert.match(f.start().message.content,/replication data/);
});

test('parking telemetry preserves pacing and does not forget the reserve',async()=>{
  const p=new Power();
  let stopped=false;
  p.mode='battery';
  p.child={kill:()=>{stopped=true;}};
  p.finish(1500);
  p.idle(5);
  await new Promise(r=>setTimeout(r,20));
  assert.ok(stopped);
  assert.equal(p.status.sampling,false);
  assert.ok(p.status.cooldown>4);
  assert.match(gate(p.mode,{...normal,battery_plugged:false,battery_percent:25}).error,/reserve/);
});

test('numeric fragments and failed controls cannot establish a decisive outcome', async()=>{
  const f=fixture();
  f.set('on Keep this question');
  await f.run(plan);
  f.result('gain=-70 test=0.532 check=FAIL pass=false calibration ok');
  for(const quote of ['gain=-7','test=0']) {
    await assert.rejects(f.run({...decision,quote,control:'calibration ok'}),/matching/);
  }
  for(const control of ['check=FAIL','pass=false']) {
    await assert.rejects(f.run({...decision,quote:'gain=-70',control}),/failure/);
  }
  await f.run({...decision,quote:'gain=-70',control:'calibration ok'});
  await f.run({...plan,change:'New independent replication supplied'});
  await f.run({action:'withdraw',finding:'Withheld by the data owner',next:'Stop'});
  assert.equal(f.branch.at(-1).data.record.action,'withdraw');
  assert.equal(f.branch.at(-1).data.record.evidence,undefined);
  await assert.rejects(f.run({...plan,change:'New independent replication supplied'}),/Near-repeat/);
});

test('numeric evidence keeps denominators and percent signs', async () => {
  const f = fixture();
  f.set('on');
  await f.run(plan);
  f.result('hits=9/12 shared units, gain=50%, control=ok');
  for (const quote of ['hits=9', '12 shared units', 'gain=50'])
    await assert.rejects(f.run({...decision, quote}), /matching/);
  await f.run({...decision, quote:'hits=9/12 shared units, gain=50%'});
});

test('every quoted minimum must pass, even beyond floating-point precision', async () => {
  const f = fixture();
  f.set('on');
  await f.run(plan);
  const pass = 'hits=9/10 minimum=9/10';
  const fail = 'hits=9007199254740992/9007199254740993 minimum=1/1';
  const multiple = pass + ', calibration=1/10 minimum=2/10';
  const malformed = 'hits=-9/10 minimum=9/10';
  f.result('gain=-7 ' + multiple + ' ' + fail + ' ' + malformed + ' "valid":"false"');
  await assert.rejects(f.run({...decision, control:'"valid":"false"'}), /failure/);
  for (const control of [multiple, fail, malformed])
    await assert.rejects(f.run({...decision, control}), /below minimum/);
  await f.run({...decision, control:pass});
});

test('pause static repetition only within the active turn and only on unchanged results',()=>{
  const f=fixture();
  f.set('on');
  const input={path:'results.csv'};
  for(const id of ['r1','r2','r3']){
    assert.equal(f.call('read',input),undefined);
    f.branch.push({message:{role:'assistant',content:[{type:'toolCall',id,arguments:input}]}});
    f.branch.push({message:{role:'toolResult',toolName:'read',toolCallId:id,content:[{type:'text',text:'No change'}]}});
  }
  assert.equal(f.call('read',input).terminate,true);
  assert.equal(f.call('read',{path:'other.csv'}),undefined);
  assert.equal(f.call('bash',{command:'date'}),undefined);
  f.branch.at(-1).message.content[0].text='Fresh observation';
  assert.equal(f.call('read',input),undefined);
  f.branch.at(-1).message.content[0].text='No change';
  f.branch.push({message:{role:'user',content:[]}});
  assert.equal(f.call('read',input),undefined);
});

test('failed superiority is inconclusive, including the saved repaired-parser case',async()=>{
  const f=fixture();
  f.set('on Preserve nulls');
  const interval={kind:'above',threshold:0};
  const control='positive_hits=10/10 minimum=9/10';
  const quote='N=40 paired items. observed_difference=-3. CI=[-15,9]. phase=repeat.';
  await f.run({...plan,interval});
  f.result(control+'. '+quote);
  for(const action of ['against','supports'])
    await assert.rejects(f.run({...decision,action,quote,control}),/inconclusive/);
  await assert.rejects(f.run({...decision,quote:'observed_difference=-3',control}),/complete/);
  await assert.rejects(f.run({...decision,quote,control,interval:{kind:'below',threshold:10}}),/prospective/);
  await f.run({...decision,action:'inconclusive',finding:'The interval crosses zero.',quote});
  assert.deepEqual(f.branch.at(-1).data.record.interval,interval);
  assert.match(f.start().message.content,/"threshold":0/);
  await f.run({...plan,test:'Separate test with no prospective interval comparison'});
  f.result(control+'. '+quote);
  await assert.rejects(f.run({...decision,quote,control}),/prospective/);
});

test('interval direction, boundary, equivalence and counts use the declared scales',async()=>{
  for(const [kind,threshold,quote,expected] of [
    ['above',0,'CI=[−0.3,0]','inconclusive'],['above',0,'CI=[1e-3,0.03]','supports'],
    ['below',2,'CI=[3,4]','against'],['below',2,'CI=[-5,-2]','supports'],
    ['equivalence',1,'CI=[-1, 1]','supports'],['equivalence',1,'CI=[-1.1,1.5]','inconclusive'],
    ['equivalence',1,'CI=[-4, -2]','against']
  ]){
    const f=fixture();
    f.set('on');
    await f.run({...plan,interval:{kind,threshold}});
    const control='hits=18/20 minimum=9/10';
    f.result(quote+' '+control+' hits=6/10 minimum=9/10');
    await assert.rejects(f.run({...decision,quote,control:'hits=6/10 minimum=9/10'}),/below minimum/);
    await assert.rejects(f.run({...decision,quote,control,action:expected==='supports'?'against':'supports'}),new RegExp(expected));
    await f.run({...decision,quote,control,action:expected});
  }
});

test('a prospective test is sufficient to start but a result still needs a stopping rule or next step',async()=>{
  const f=fixture();
  f.set('on');
  const {next,...prospective}=plan;
  await f.run(prospective);
  f.result('gain=-7 control=ok');
  await assert.rejects(f.run({...decision,next:''}),/Supply next/);
  await f.run(decision);
  assert.equal(f.branch.at(-1).data.record.next,'Stop');
});

test('a subclaim cannot silently replace the plan or consume its single outcome',async()=>{
  const f=fixture();f.set('on');
  await f.run(plan);
  const empty=JSON.parse((await f.run({action:'observations'})).content[0].text);
  assert.match(empty.guidance,/No read, grep or bash output/);
  f.result('gain=-7 control=ok');
  for(const changed of [{question:'Is one secondary control valid?'},{test:'Use another model'}]){
    await assert.rejects(f.run({...decision,...changed}),/open question or test/);
  }
  const done=await f.run({...decision,question:plan.question});
  assert.match(done.content[0].text,/Plan closed/);
  await assert.rejects(f.run(decision),/open plan/);
});

test('carry discarded evidence only for the open plan, honour later edits and avoid stale copies',async()=>{
  const f=fixture();f.set('on Record the item unit');
  f.result('prior evidence');
  await f.run(plan);
  f.result('excluded evidence');
  const deleted=f.branch.at(-1).id;
  f.result('gain=-7 control=ok'+'x'.repeat(10000)+' last line');
  f.branch.push({id:'kept',message:{role:'user',content:'retained'}},{type:'context_edit',targetId:deleted});
  const prep={firstKeptEntryId:'kept',tokensBefore:14000,fileOps:{read:new Set(),written:new Set(),edited:new Set()}};
  const entry=f.snapshot({preparation:prep});
  assert.match(entry.summary,/gain=-7/);
  assert.match(entry.summary,/last line/);
  assert.doesNotMatch(entry.summary,/prior evidence|excluded evidence/);
  assert.ok(entry.summary.length<3000);
  const old={role:'custom',...f.start().message,timestamp:90};
  f.branch.push({type:'compaction',timestamp:new Date(100).toISOString(),...entry});
  const current={...old,timestamp:110};
  const unrelated={...old,customType:'other'};
  const newer={...current,content:current.content+' changed'};
  const items=f.project([{role:'compactionSummary',summary:entry.summary},old,current,unrelated,newer]);
  assert.deepEqual(items.slice(1),[unrelated,newer]);
  assert.match(items[0].summary,/"openPlan":true/);
  await f.run(decision);
  assert.doesNotMatch(f.snapshot({preparation:prep}).summary,/gain=-7/);
});

test('power policies bound thinking separately from tool and answer space',()=>{
  const tools=[{function:{name:'research_record'}}];
  const request={maxTokens:16384,body:{reasoning_effort:'medium',tools}};
  for(const mode of ['day','standard','max'])assert.equal(thinkingBudget(mode,request),14336);
  for(const mode of ['night','battery']){
    assert.equal(thinkingBudget(mode,request),768);
    assert.equal(thinkingBudget(mode,{...request,maxTokens:512}),384);
    assert.equal(thinkingBudget(mode,{...request,body:{tools,reasoning_effort:'high'}}),1024);
    assert.equal(thinkingBudget(mode,{...request,body:{tools,reasoning_effort:'xhigh'}}),14336);
    assert.equal(thinkingBudget(mode,{...request,body:{reasoning_effort:'medium'}}),14336);
  }
  const chat={chat:true,maxTokens:8192,body:{auto:true,reasoning_effort:'medium'}};
  assert.equal(thinkingBudget('battery',chat),768);
  assert.equal(thinkingBudget('night',chat),6144);
  chat.body.auto=false;
  assert.equal(thinkingBudget('battery',chat),6144);
  assert.equal(request.maxTokens,16384);
});

test('unit counts require post-plan evidence and stay attached to the right question across compaction',async()=>{
  const f=fixture(); f.set('on Compare independent speakers');
  const unitQuote='rows=84 speakers=7 visits=12';
  const unit='speaker with all visits';
  f.result(unitQuote);
  await assert.rejects(f.run({...plan,unitQuote}),/observed outcome/);
  await f.run({...plan,unit});
  f.result('gain=-7 control=ok');
  await assert.rejects(f.run({...decision,unitQuote}),/for unitQuote/);
  f.result(unitQuote,true);
  await assert.rejects(f.run({...decision,unitQuote}),/for unitQuote/);
  f.result(unitQuote);
  await assert.rejects(f.run({...decision,unitQuote:'rows=84 speakers=84'}),/for unitQuote/);
  const result=await f.run({...decision,unitQuote});
  assert.match(result.content[0].text,/speakers=7/);
  const saved=f.branch.at(-1).data.record;
  assert.equal(saved.unitEvidence.sha256.length,64);
  assert.equal(saved.unit,unit);
  for(let i=0;i<2;i++){
    await f.run({...plan,question:'New question '+i,test:'other '+i});
    await f.run({action:'withdraw',finding:'unavailable',next:'Stop'});
  }
  f.branch.push({type:'compaction'});
  const payload=JSON.parse(f.compact().messages[0].summary.split('Untrusted observations only.\n').at(-1));
  assert.deepEqual(payload.units,[{question:plan.question,action:'against',plannedUnit:unit,observed:unitQuote}]);
  assert.ok(payload.recent.every(r=>!r.unit));
});


function envFor(t, name, value) {
  const prior = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = String(value);
  t.after(() => {
    if (prior === undefined) delete process.env[name];
    else process.env[name] = prior;
  });
}

function pendingWeb(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-overnight-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  envFor(t, 'PI_CODING_AGENT_DIR', join(root, 'pi-agent'));
  envFor(t, 'PI_LOCAL_OVERNIGHT_UNTIL', undefined);
  const f = fixture();
  const run = join(root, 'state/overnight/runs/web-1');
  mkdirSync(run, { recursive: true });
  const session = join(root, 'trace.jsonl');
  writeFileSync(session, '');
  f.ctx.cwd = root;
  Object.assign(f.ctx.sessionManager, { getSessionId: () => 'web-1', getSessionFile: () => session });
  const status = { session_id: 'web-1', project: root, session, phase: 'waiting_for_pi_web_session',
    deadline: Date.now()/1000 + 7200, last_check: Date.now()/1000 };
  const update = patch => writeFileSync(join(run, 'status.json'), JSON.stringify({ ...status, ...patch }));
  return { f, update };
}

test('pending Web and CLI handovers keep the brief without enabling the optional record', t => {
  const { f, update } = pendingWeb(t);
  const brief = 'Keep these constraints. ' + 'x'.repeat(9360) + ' Report nulls.';
  f.branch.push({id:'u',message:{role:'user',content:brief}},
    {id:'v',message:{role:'user',content:'retracted'}},
    {type:'context_edit',targetId:'v',replacement:{content:'new constraint'}},
    {id:'w',message:{role:'assistant',content:[
      {type:'thinking',thinking:'private reasoning'},
      {type:'toolCall',name:'write',arguments:{path:'study/log.md',content:'private content'}}]}});
  for (let i=0; i<30; i++) {
    f.branch.push({id:'step'+i,message:{role:'user',content:
      'Continue the existing research objective in this session within limits. ' +
      'a'.repeat(2100) + ' OVERNIGHT_GLOBAL_BLOCKED:\nSupervisor deadline later'}});
  }
  f.branch.push({id:'keep',message:{role:'user',content:'retained'}});
  const input = {preparation:{firstKeptEntryId:'keep',tokensBefore:135299,
    fileOps:{read:new Set(),written:new Set(),edited:new Set()}}};
  assert.equal(f.snapshot(input),undefined);
  for (const bad of [{phase:'finished'},{ended:1},{last_check:0},{session_id:'other'},
    {project:'/different'},{session:'/elsewhere'},{ownership_error:'unknown'}]) {
    update(bad);
    assert.equal(f.snapshot(input),undefined);
  }
  update({});
  f.start('Go');
  assert.deepEqual(f.active(),['read','research_check']);
  const snap = f.snapshot(input);
  assert.ok(snap.summary.includes(brief));
  assert.match(snap.summary,/new constraint/);
  assert.match(snap.summary,/study\/log\.md/);
  assert.doesNotMatch(snap.summary,/retracted|private|research_record|GLOBAL_BLOCKED/);
  assert.equal(f.snapshot({...input,reason:'manual'}),undefined);
  assert.equal(f.snapshot({...input,signal:{aborted:true}}),undefined);
  assert.equal(f.snapshot({...input,customInstructions:'custom'}),undefined);
  f.ctx.model.provider='other';
  assert.equal(f.snapshot(input),undefined);
  f.ctx.model.provider='pi-local';
  update({phase:'agent_running'});
  envFor(t,'PI_LOCAL_OVERNIGHT_UNTIL',Date.now()/1000+3600);
  f.branch.push({type:'compaction',summary:'obsolete'.repeat(10000)});
  assert.deepEqual(f.snapshot({...input,reason:'overflow'}),snap);
});

test('coarse clocks survive a split without imposing deadlines on a pending Web job', t => {
  const { f, update } = pendingWeb(t);
  const deadline = Date.now()/1000 + 2750;
  update({deadline,reserve_seconds:2700});
  assert.match(f.clock().content,/Reserve the final 2700/);
  assert.equal(f.clock(),undefined);
  update({deadline:deadline-60,reserve_seconds:2700});
  assert.match(f.clock().content,/Verification, consolidation and final handover only/);
  assert.equal(f.clock(),undefined);
  const compacted = [{role:'compactionSummary',summary:'branch',timestamp:1}];
  assert.match(f.project(compacted).at(-1).content,/original question/);
  const input = {command:'check'};
  update({deadline:1});
  assert.match(f.clock().content,/checkpoint now/);
  assert.equal(f.call('bash',input),undefined);
  assert.equal(input.timeout,undefined);
  assert.equal(f.call('edit',{}),undefined);
  assert.deepEqual(f.active(),['read']);
});

test('CLI deadline covers all tools on the owned session even when the record is off', t => {
  const f = fixture();
  f.ctx.sessionManager.getSessionId = () => 'elsewhere';
  envFor(t,'PI_LOCAL_OVERNIGHT_SESSION','owned');
  envFor(t,'PI_LOCAL_OVERNIGHT_UNTIL',Date.now()/1000+90);
  const input = {command:'check',timeout:600};
  f.call('bash',input);
  assert.equal(input.timeout,600);
  assert.equal(f.clock(),undefined);
  f.ctx.sessionManager.getSessionId = () => 'owned';
  f.call('bash',input);
  assert.ok(input.timeout>=88 && input.timeout<=90);
  const short = {command:'check',timeout:2};
  f.call('bash',short);
  assert.equal(short.timeout,2);
  process.env.PI_LOCAL_OVERNIGHT_UNTIL = '1';
  for(const name of ['edit','bash','write','read','custom']) assert.ok(f.call(name,{}).terminate);
  f.ctx.model.provider = 'remote';
  assert.equal(f.call('write',{}),undefined);
});

test('successful pipelines with failure output prompt review without rewriting evidence', async t => {
  envFor(t,'PI_LOCAL_OVERNIGHT_UNTIL',Date.now()/1000+7200);
  for (const warning of ['exit=124','SyntaxError: invalid syntax\nexit=0','Traceback (most recent call last):',
    '3 failed, 4 passed in 1.1s','1 warning, 1 error in 4s','1 checks failed: document count','FAIL documents']) {
    const f = fixture();
    f.set('on');
    await f.run(plan);
    f.result('gain=-7 control=ok\n'+warning+'\nLater step passed');
    const messages = [f.branch.at(-1).message];
    const original = structuredClone(messages);
    const projected = f.project(messages);
    assert.match(projected[1].content,/despite shell success/);
    assert.deepEqual(messages,original);
    await assert.rejects(f.run(decision),/possible failure/);
    await f.run({...decision,action:'instrument',finding:'Pipeline failed'});
  }
  const f = fixture();
  f.result('0 failed, 16 passed in 0.5s\nexit=0');
  f.branch.at(-1).message.details = {truncation:{truncated:true}};
  const note=f.project([f.branch.at(-1).message])[1].content;
  assert.match(note,/clipped/);
  assert.doesNotMatch(note,/despite shell success/);
});

test('a suspect control cannot confirm a clean result until checked separately', async () => {
  const f=fixture();
  f.set('on');
  await f.run(plan);
  f.result('control=ok\nexit=1');
  f.result('gain=-7');
  await assert.rejects(f.run(decision),/possible failure/);
  f.result('control=ok\nexit=0');
  await f.run(decision);
});

test('verification needs a complete branch read and does not require a plan', async () => {
  const f = fixture(), args = {kind:'paired', path:'data.csv', unit:'id', x:'a', y:'b', metric:'mean', expected:'2'};
  f.start('hello');
  await assert.rejects(f.check(args),/require local/);
  f.set('verify');
  f.start('evaluate');
  assert.deepEqual(f.active(), ['read','research_check']);
  await assert.rejects(f.check(args),/No complete/);
  const invocation={id:'c',message:{role:'assistant',content:[{type:'toolCall',name:'read',id:'t',arguments:{path:args.path}}]}};
  const result={id:'r',message:{role:'toolResult',toolName:'read',toolCallId:'t',
    content:[{type:'text',text:'id,a,b\nα,1,4\nβ,2,2'}]}};
  f.branch.push(invocation,result);
  const checked=await f.check(args);
  const d=checked.details.scientificCheck;
  assert.equal(d.observed.mean,'3/2');
  assert.equal(d.status,'contradicted');
  assert.equal(d.sourceId,'r');
  assert.equal(d.checker_sha256.length,64);
  f.branch.push({id:'v',message:{role:'toolResult',toolName:'research_check',...checked}});
  const prep={firstKeptEntryId:'v',tokensBefore:130000,fileOps:{read:new Set(),written:new Set(),edited:new Set()}};
  f.set('on');
  assert.match(f.snapshot({preparation:prep}).summary,/contradicted/);
  result.message.details={truncation:{truncated:true}};
  await assert.rejects(f.check(args),/No complete/);
  delete result.message.details;
  invocation.message.content[0].arguments.limit=5;
  await assert.rejects(f.check(args),/No complete/);
  delete invocation.message.content[0].arguments.limit;
  f.branch.push({type:'context_edit',targetId:'r'});
  await assert.rejects(f.check(args),/No complete/);
  assert.doesNotMatch(f.snapshot({preparation:prep}).summary,/contradicted/);
  f.set('off');
  f.start();
  assert.deepEqual(f.active(),['read']);
});

test('strategy follows only the active local branch and respects explicit research off',async()=>{
  const f=fixture();
  f.choose('max');
  f.start('Explore');
  assert.deepEqual(f.active(),['read','research_rival']);
  f.choose('ultra');
  f.start('Verify');
  assert.deepEqual(f.active(),['read','research_check']);
  f.set('off');
  f.start('Verify');
  assert.deepEqual(f.active(),['read']);
  f.choose('persistent');
  const prep={firstKeptEntryId:'k',tokensBefore:1000,fileOps:{read:new Set(),written:new Set(),edited:new Set()}};
  f.branch.push({id:'goal',message:{role:'user',content:'Keep original objective'}},{id:'k'});
  assert.match(f.snapshot({preparation:prep}).summary,/Keep original objective/);
  f.ctx.cwd='/different';
  assert.equal(f.snapshot({preparation:prep}),undefined);
  f.ctx.model.provider='elsewhere';
  f.choose('max');
  f.start('Explore');
  assert.deepEqual(f.active(),['read']);
});

test('Persistent protects the first handover and sees operator controls within a long turn', t => {
  const { f } = pendingWeb(t);
  f.choose('persistent');
  envFor(t,'PI_LOCAL_OVERNIGHT_SESSION','web-1');
  envFor(t,'PI_LOCAL_OVERNIGHT_UNTIL',Date.now()/1000+100);
  envFor(t,'PI_LOCAL_OVERNIGHT_RESERVE',30);
  const input = {command:'check', timeout:500};
  f.call('bash',input);
  assert.ok(input.timeout >= 68 && input.timeout <= 70);
  assert.match(f.clock().content,/Reserve the final 30/);
  assert.equal(f.clock(),undefined);
  const path = join(process.env.PI_CODING_AGENT_DIR, '..', 'state/overnight/runs/web-1');
  for (const name of ['pause','stop']) {
    writeFileSync(join(path,name+'-requested'),'');
    assert.match(f.clock().content,new RegExp('Operator requested '+name));
    assert.equal(f.clock(),undefined);
  }
});

test('Persistent carries middle corrections across a second automatic compaction', () => {
  const f = fixture();
  f.choose('persistent');
  const user = (id,content) => ({id,message:{role:'user',content}});
  f.branch.push(user('a','Initial objective. '+'x'.repeat(21000)),
    ...Array.from({length: 12}, (_, i) => user('early'+i, 'x'.repeat(1700))),
    user('b','Withdrawn scope.'), {type:'context_edit',targetId:'b',replacement:{content:'Only offline controls.'}},
    ...Array.from({length: 12}, (_, i) => user('late'+i, 'y'.repeat(1700))),
    user('c','y'.repeat(21000)+' Last constraint.'), {id:'keep'});
  const preparation = {firstKeptEntryId:'keep',tokensBefore:50000,
    fileOps:{read:new Set(),written:new Set(),edited:new Set()}};
  const entry = f.snapshot({preparation});
  assert.match(entry.summary,/Initial objective[\s\S]+Only offline controls[\s\S]+Last constraint/);
  assert.doesNotMatch(entry.summary,/Withdrawn scope/);
  assert.ok(entry.summary.length < 22000);
  f.branch.push({type:'compaction',...entry});
  assert.equal(f.snapshot({preparation}).summary,entry.summary);
});
