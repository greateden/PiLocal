"""Opt-in local text console. Only the command reader can change application state."""
import argparse
from contextlib import contextmanager
import fcntl
from http.client import HTTPException
from pathlib import Path
import json
import math
import os
import re
import secrets
import signal
import sys
import time

if __package__:
    from . import fast_checks as checks, overnight
    from .fast_runtime import Engine, MODELS, ROOT
else:
    import fast_checks as checks, overnight
    from fast_runtime import Engine, MODELS, ROOT

MODES = ('standard','max','ultra','persistent')
STATE = ROOT / 'state/fast'


def clean(text):
    # Terminal control sequences, including clipboard writes, cannot cross this boundary.
    return re.sub(r'[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]', '', text)


def message(role, content):
    return dict(role=role, content=content)


def respond(engine, messages, mode, emit, progress=None):
    """Emit ordinary text immediately. Hold only outputs eligible for substitution."""
    t = time.monotonic()
    q = messages[-1]['content']
    trace = dict(mode=mode, model=engine.model, calls=[], route='direct', check='unchecked')
    depth = mode in ('ultra','persistent')
    receipt = checks.exact(q) if depth else None
    spec = checks.contract(q) if mode!='standard' else None
    narrow = mode!='standard' and checks.format_kind(q)
    hold = bool(receipt or spec or narrow)
    parts = []

    def publish(text):
        if text:
            trace.setdefault('first',time.monotonic()-t)
            emit(text)

    def draft(piece):
        piece = clean(piece)
        parts.append(piece)
        if progress:
            progress(piece)
        if not hold:
            publish(piece)

    def call(context, sink, **options):
        try:
            result = engine.generate(context, sink, **options)
            if result.get('finish') != 'stop':
                raise RuntimeError('Incomplete generation')
            trace['calls'].append(result)
        except RuntimeError:
            trace['calls'].append(dict(finish='failed'))
            raise

    if receipt:
        trace.update(route='exact',check='closed calculation',evidence=receipt)
        answer = receipt['answer']
    else:
        context = messages
        if depth and not spec:
            audit = checks.table_evidence(q)
            if audit:
                trace.update(route='table', check='table measurements only', evidence=audit)
        if mode == 'max' and not hold and re.search(
                r'(?i)\b(?:alternatives|strategies|hypotheses|approaches|trade-offs)\b|替代方案|不同假設', q):
            # Compare within one decode. Drafts are not independent evidence.
            trace['route'] = 'contrast'
            context = [message('system',
                'Explore distinct explanations or approaches. Give a concrete test or observation '
                'that would distinguish them. Respect the requested length, language and format.')] + messages
        # Use native reasoning for constrained, multi-quantity work. Leave conversation alone.
        if (depth and engine.model == 'q4' and not spec and narrow in ('number', 'fraction', 'clock', 'percent')
                and 'evidence' not in trace
                and len(re.findall(r'\d+(?:[.]\d+)?', q)) >= 2):
            trace['route'] = 'reason'
            call(context, draft, deep=True, thinking_token_budget=256)
        else:
            call(context, draft)
        answer = ''.join(parts)
        if spec:
            records = checks.patches(spec,answer)
            passed = [k for k,v in records.items() if v is None]
            if not passed and records and depth:
                witness = next(iter(records.values()))
                trace.update(route='counterexample',witness=witness)
                retry = []
                try:
                    call(messages+[message('assistant',answer),message('user',
                         f'Public example failed: {witness}. Correct the expression only.')],
                         retry.append,deep=True)
                    records.update(checks.patches(spec,clean(''.join(retry))))
                    passed = [k for k,v in records.items() if v is None]
                except RuntimeError as err:
                    if engine.fault:
                        raise
                    trace['fallback'] = str(err)
            trace['candidates'] = records
            if len(passed)==1:
                answer = passed[0]
                trace.update(route='repair' if 'witness' in trace else 'patch',check='public examples only')
            elif records:
                trace['check'] = 'ambiguous' if passed else 'failed'
                if len(passed) > 1:
                    trace['probe'] = checks.disagreement(spec, passed)
            else:
                trace['check'] = 'unsupported'
        elif narrow:
            new = checks.recover(q,answer)
            if new != answer:
                trace['route'] = ('' if trace['route']=='direct' else trace['route'] + '+') + 'presentation'
                answer = new
    if not answer.strip():
        raise RuntimeError('Empty response')
    if hold:
        publish(answer)
    trace['seconds'] = time.monotonic()-t
    return trace


@contextmanager
def deadline(end):
    def expired(*_):
        raise TimeoutError('Original deadline reached')
    remaining = end-time.time()
    if remaining<=0:
        raise TimeoutError('Original deadline reached')
    previous = signal.signal(signal.SIGALRM,expired)
    try:
        signal.setitimer(signal.ITIMER_REAL,remaining)
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL,0)
        signal.signal(signal.SIGALRM,previous)


def note(text):
    print(clean(str(text)),file=sys.stderr,flush=True)


def show(text):
    print(clean(text),end='',flush=True)


def report_table(trace):
    """Keep independent facts separate from prose, including the direction of a change."""
    if trace['check'] != 'table measurements only':
        return
    audit = trace['evidence']
    observed = audit['observed']
    if 'columns' in audit:
        label = 'Columns in source order ' + json.dumps(audit['columns'],ensure_ascii=False)
    elif 'overlap' in observed:
        label = 'IDs in more than one split'
    else:
        label = 'After minus before, averaged within ID then across IDs'
    note('Independent table measurements. Check scope and interpretation. ' + label)
    note(json.dumps(observed,ensure_ascii=False))


def summary(trace):
    calls = trace['calls']
    usage = [x.get('usage',{}) for x in calls]
    spec = [x.get('metrics',{}).get('speculation',{}) for x in calls]
    return dict(probe=trace.get('probe'),
                drafted=sum(x.get('drafted_tokens',0) for x in spec),
                accepted=sum(x.get('accepted_draft_tokens',0) for x in spec),
                reasoning=sum(u.get('completion_tokens_details',{}).get('reasoning_tokens',0) for u in usage),
                model=trace['model'],mode=trace['mode'],route=trace['route'],check=trace['check'],
                candidates=len(trace.get('candidates', {})), calls=len(calls),tokens=sum(u.get('completion_tokens',0) for u in usage),
                cached=sum(u.get('prompt_tokens_details',{}).get('cached_tokens',0) for u in usage),
                first=round(trace['first'],3),seconds=round(trace['seconds'],3))


def steps(text):
    plan = [s.strip() for s in text.split('||')]
    if not all(plan):
        raise ValueError('Give a goal or a sequence separated by ||')
    for item in plan:
        goal, marker, criterion = item.partition(' :: contains ')
        if not goal.strip() or marker and not criterion.strip():
            raise ValueError('A required phrase cannot be empty')
    return plan


def review_plan(goal):
    """Fixed stages. The model may propose subgoals but cannot schedule actions."""
    if '||' in goal or not goal.strip():
        raise ValueError('Supply one goal for review')
    prompt = goal.partition(' :: contains ')[0]
    return [
        'Break this goal into subproblems and draft a solution. Identify assumptions. '
        'Do not claim external actions.\n' + prompt,
        'Review the draft against the original goal. Look for a concrete counterexample, '
        'an omitted constraint or missing evidence. Say what should change.',
        'Deliver the final answer to the following goal. Resolve the review points where '
        'supported and flag remaining limitations.\n' + goal,
    ]


class Task:
    """A checklist of text deliverables. No executor, permissions or restored model commands."""
    def __init__(self, key):
        if not re.fullmatch('[0-9a-f]{16}',key):
            raise ValueError('Expected a Fast task ID')
        self.key = key
        self.path = STATE / (key+'.json')
        if self.path.is_symlink():
            raise ValueError('Refusing a linked checkpoint')
        self.data = json.loads(self.path.read_text())
        d = self.data
        if not (isinstance(d, dict) and isinstance(d.get('model'),str) and d['model'] in MODELS
                and d.get('status') in ('paused','running','expired','cancelled','delivered')
                and type(d.get('deadline')) in (float,int) and 0 < d['deadline'] < 253402300800
                and type(d.get('revision')) is int and isinstance(d.get('partial'), str)
                and isinstance(d.get('archive'), list) and isinstance(d.get('plan'), list)
                and d['plan'] and all(isinstance(x,str) and x.strip() for x in d['plan'])
                and isinstance(d.get('done'), list) and len(d['done']) <= len(d['plan'])
                and all(isinstance(x,dict) and all(isinstance(x.get(k),str) for k in ('goal','answer'))
                        for x in d['done'])):
            raise ValueError('Invalid checkpoint ' + key)

    @classmethod
    def create(cls, prompt, hours, model, review=False):
        key = secrets.token_hex(8)
        end = time.time()+hours*3600
        if not 0<hours or not math.isfinite(end) or end >= 253402300800:
            raise ValueError('Use positive finite hours')
        plan = steps(prompt)
        if review:
            plan = review_plan(prompt.strip())
        overnight.atomic_json(STATE/(key+'.json'),dict(plan=plan,model=model,review=review,
            deadline=end,done=[],revision=0,status='paused',partial='',archive=[]))
        return cls(key)

    def save(self,status):
        self.data['status'] = status
        overnight.atomic_json(self.path,self.data)

    def status(self):
        d = self.data
        state = 'interrupted' if d['status']=='running' else d['status']
        if state in ('paused', 'interrupted') and time.time() >= d['deadline']:
            state = 'expired'
        return f"{self.key} {d['model']} {state} {len(d['done'])}/{len(d['plan'])} until {time.ctime(d['deadline'])}"

    def active(self):
        d = self.data
        action = overnight.decision(now=time.time(),deadline=d['deadline'],
            stopped=d['status']=='cancelled',complete=d['status']=='delivered',blocked=False,retries=0)
        if action!='continue' or d['status']=='expired':
            if action=='runtime_limit':
                self.save('expired')
            raise ValueError('Task closed: '+self.status())

    def revise(self,text):
        self.active()
        plan = steps(text)
        d = self.data
        if d.get('review'):
            plan = review_plan(text.strip())
        prefix = 0
        for a,b in zip(d['plan'],plan):
            if a != b:
                break
            prefix += 1
        d['archive'].append({k:d[k] for k in ('plan','done','partial','revision')})
        d.pop('missing', None)
        d.update(plan=plan,done=d['done'][:prefix],partial='',revision=d['revision']+1)
        self.save('paused')

    def run(self,engine,diagnostics):
        self.active()
        d = self.data
        if d['model']!=engine.model:
            raise ValueError('Select /model '+d['model']+' before resuming')
        history = []
        for item in d['done']:
            if item.get('skipped'):
                continue
            history.extend([message('user',item['goal']),message('assistant',item['answer'])])
        self.save('running')
        try:
            with deadline(d['deadline']):
                for i in range(len(d['done']),len(d['plan'])):
                    goal, _, phrase = d['plan'][i].partition(' :: contains ')
                    if phrase:
                        goal += '\nInclude this exact phrase in the answer: ' + phrase
                        if d.get('missing') == i:
                            goal += '\nThe previous draft omitted it. Check the wording before answering.'
                    if d.get('review') and i == 1 and d['done']:
                        # Leave time for delivery if the first stage used most of the budget.
                        cost = d['done'][0].get('trace',{}).get('seconds',0)
                        if d['deadline'] - time.time() < 2 * cost:
                            note('Skipping review to leave time for the final answer.')
                            if d['partial']:
                                d['archive'].append(dict(revision=d['revision'],step=i,partial=d['partial']))
                                d['partial'] = ''
                            d['done'].append(dict(goal=goal,answer='Review skipped for deadline',skipped=True))
                            self.save('running')
                            continue
                    note(f"[{i+1}/{len(d['plan'])}] {goal}")
                    request = goal
                    if d['partial']:
                        request = ('Previous unfinished or rejected draft, for reference only:\n'
                                   + d['partial'][-2000:] + '\nStart a complete corrected answer.\n' + goal)
                        d['archive'].append(dict(revision=d['revision'],step=i,partial=d['partial']))
                    d['partial'] = ''
                    saved = time.monotonic()
                    def keep(piece):
                        nonlocal saved
                        d['partial'] += piece
                        if time.monotonic()-saved>=1:
                            self.save('running')
                            saved = time.monotonic()
                    history.append(message('user',request))
                    out = []
                    def deliver(piece):
                        out.append(piece)
                        show(piece)
                    trace = respond(engine,history,'persistent',deliver,keep)
                    show('\n')
                    report_table(trace)
                    if diagnostics or trace['check'] in ('failed','ambiguous','unsupported'):
                        note(summary(trace))
                    if time.time() >= d['deadline']:
                        raise TimeoutError('Original deadline reached')
                    if trace['check'] in ('failed','ambiguous','unsupported'):
                        raise RuntimeError('Patch unresolved. Inspect or revise the goal.')
                    if phrase and phrase not in ''.join(out):
                        d['missing'] = i
                        raise RuntimeError('Required phrase missing. Inspect the draft and resume or revise.')
                    d.pop('missing', None)
                    answer = ''.join(out)
                    d['done'].append(dict(goal=goal, answer=answer, trace=trace, required=phrase))
                    d['partial'] = ''
                    self.save('running')
                    history[-1] = message('user',goal)
                    history.append(message('assistant',answer))
            self.save('delivered')
        finally:
            if d['status']=='running':
                self.save('expired' if time.time()>=d['deadline'] else 'paused')
            note(self.status())


HELP = """Enter text to chat. /paste reads until a line containing only a dot.
 /mode standard|max|ultra|persistent    /model q4|nano    /new    /stats    /status
 /load    /task hours goal || next goal    /plan hours goal    /list    /read ID    /resume ID
 /revise ID new goal || next goal    /cancel ID    /quit
Ctrl-C interrupts generation and pauses a task. No tools or web. Check drafts before use."""


def console(args):
    project = None
    if args.project:
        if __package__:
            from . import research
        else:
            import research
        project = research.Notebook(STATE, args)
        note(f'{len(project.files)} project files. ' + ('Sandbox enabled.' if args.execute else 'Read only.'))
        note(research.HELP)
    in_project = bool(project)
    model = args.model or (Task(args.resume).data['model'] if args.resume else 'nano' if project else 'q4')
    engine = Engine(model, notice=note)
    def configure():
        if project:
            engine.offline_guard = True
            engine.context = 32768
            if engine.model in ('nano', 'nano-s'):
                engine.context = 65536
                engine.activations = 'auto'
                engine.kv = 'int8'
    configure()
    mode = args.mode or ('standard' if project else 'ultra')
    history = []
    stats = args.stats
    once = args.prompt is not None or args.resume
    if not once:
        if not project:
            note(HELP)
        note(f'{engine.model}/{mode} selected, loaded on demand')
    try:
        while True:
            try:
                line = ('/resume '+args.resume if args.resume else args.prompt) if once else input(
                    f'{"project " if in_project else ""}{engine.model}/{mode}> ' if sys.stdin.isatty() else '')
                if not line.strip():
                    if once:
                        raise ValueError('Empty prompt')
                    continue
                cmd,_,arg = line.strip().partition(' ')
                arg = arg.strip()
                if once and not args.resume:
                    cmd = ''
                if project and cmd in ('/project', '/chat'):
                    in_project = cmd == '/project'
                    history.clear()
                    engine.salt = secrets.token_hex(16)
                    note('Project mode' if in_project else 'Chat without project access')
                elif in_project and cmd == '/replay':
                    project.replay(note)
                elif in_project and cmd in ('/brief', '/files', '/export', '/cancel'):
                    if cmd == '/brief':
                        note(project.context)
                    elif cmd == '/files':
                        note('\n'.join(project.files))
                    elif cmd == '/cancel':
                        project.data = project.current()
                        project.save('cancelled')
                        note('Project run cancelled')
                    else:
                        note(project.export())
                elif in_project and (not cmd.startswith('/') or cmd in ('/continue','/resume','/revise')):
                    if not cmd.startswith('/'):
                        cmd, arg = '/continue', line
                    if cmd == '/resume' and arg:
                        raise ValueError('Use /resume for this project or /chat for text tasks')
                    project.begin(cmd, arg, args.hours, mode, engine.model)
                    note('Run ' + project.data['id'] + ' in ' + str(project.home))
                    with deadline(project.data['end']):
                        answer = project.run(engine, note)
                    note('Model handover. Original project unchanged. Check the record before use.')
                    show(answer + '\n')
                    note('Saved ' + str(project.export()))
                elif in_project and cmd.startswith('/') and cmd not in (
                        '/mode', '/status', '/model', '/load', '/quit', '/stats', '/new'):
                    note(research.HELP)
                elif cmd=='/status':
                    active = engine.process and engine.process.poll() is None
                    note(f'{mode}, {engine.model}, {"loaded" if active else "unloaded"}, {len(history)//2} turns')
                elif cmd=='/load':
                    engine.start()
                    note(engine.model+' ready')
                elif cmd=='/quit':
                    break
                elif cmd=='/help':
                    note(HELP)
                elif cmd=='/mode' and arg in MODES:
                    mode = arg
                    note(mode+' selected')
                elif cmd=='/model' and arg in MODELS:
                    if arg!=engine.model:
                        engine.close()
                        engine = Engine(arg, notice=note)
                        configure()
                        history.clear()
                    note(f'{arg} selected, loaded on demand. Changing models clears chat history.')
                elif cmd=='/stats':
                    stats = not stats
                    note(f'Diagnostics {stats}')
                elif cmd=='/new':
                    history.clear()
                    engine.salt = secrets.token_hex(16)
                elif cmd=='/list':
                    for p in STATE.glob('*.json'):
                        try:
                            note(Task(p.stem).status())
                        except (OSError,ValueError) as err:
                            note(err)
                elif cmd in ('/resume','/read','/cancel','/revise'):
                    key,_,rest = arg.partition(' ')
                    task = Task(key)
                    if cmd=='/read':
                        note(task.status())
                        for item in task.data['done']:
                            note(item['goal'])
                            show(item['answer']+'\n')
                        if task.data['partial']:
                            note('Incomplete draft')
                            show(task.data['partial']+'\n')
                    elif cmd=='/cancel':
                        task.active()
                        task.save('cancelled')
                        note(task.status())
                    elif cmd=='/revise':
                        if not rest.strip():
                            raise ValueError('Give a new goal')
                        task.revise(rest)
                        note(task.status())
                    else:
                        task.run(engine,stats)
                elif cmd.startswith('/') and cmd not in ('/paste','/task','/plan'):
                    note(HELP)
                else:
                    hours = args.hours
                    if cmd=='/paste':
                        line = '\n'.join(iter(input,'.'))
                        if not line.strip():
                            raise ValueError('Empty prompt')
                    if cmd in ('/task','/plan'):
                        duration,_,line = arg.partition(' ')
                        hours = float(duration)
                    if mode=='persistent' or cmd in ('/task','/plan'):
                        task = Task.create(line,hours,engine.model,review=cmd=='/plan')
                        note(task.status())
                        task.run(engine,stats)
                    else:
                        msg = message('user',line)
                        out = []
                        def emit(piece):
                            out.append(piece)
                            show(piece)
                        trace = respond(engine,history+[msg],mode,emit)
                        show('\n')
                        history.extend([msg,message('assistant',''.join(out))])
                        report_table(trace)
                        if stats or trace['check'] in ('failed','ambiguous','unsupported'):
                            note(summary(trace))
                if once:
                    return 0
            except EOFError:
                break
            except (KeyboardInterrupt,RuntimeError,OSError,ValueError,HTTPException) as err:
                note('\n'+(engine.fault or str(err) or 'Interrupted')+'. Discard any unfinished stream.')
                if not isinstance(err,ValueError):
                    engine.close()
                if once:
                    return 1
    finally:
        engine.close()
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode',choices=MODES,help='default: ultra, standard with a project')
    parser.add_argument('--model',choices=MODELS,help='default: q4 or the saved task model')
    parser.add_argument('--project', type=Path, help='read a dedicated research directory')
    parser.add_argument('--brief', default='RESEARCH.md', help='project-relative handover')
    parser.add_argument('--execute', action='store_true', help='enable isolated Python and staged patches')
    parser.add_argument('--compare', nargs=2, metavar=('CSV', 'DIRECTION'),
                        help='independent paired id,before,after audit, lower or higher is better')
    parser.add_argument('--check', help='run an original project Python test before handback')
    parser.add_argument('--stats',action='store_true')
    parser.add_argument('--hours',type=float,default=1)
    group = parser.add_mutually_exclusive_group()
    group.add_argument('--resume')
    group.add_argument('prompt',nargs='?')
    args = parser.parse_args()
    if args.project and args.resume:
        parser.error('Open the project and use /resume')
    if not args.project and (args.execute or args.check or args.compare):
        parser.error('Use --project with research tools')
    if args.project and not args.project.is_absolute():
        args.project = Path(os.environ.get('PILOCAL_CALLER', '.')) / args.project
    def terminate(*_):
        raise SystemExit(143)
    signal.signal(signal.SIGTERM, terminate)
    os.umask(0o077)
    STATE.mkdir(parents=True,exist_ok=True)
    with (STATE/'lock').open('a') as lock:
        try:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            parser.error('Another Fast console is running')
        try:
            return console(args)
        except (ValueError, OSError) as err:
            parser.error(str(err))


if __name__=='__main__':
    raise SystemExit(main())
