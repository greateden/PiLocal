// Keep model suggestions separate from reproducible evidence.
import { execFile } from 'node:child_process';
import { join } from 'node:path';

export const strategies = ['standard', 'max', 'ultra', 'persistent'];
export const rivals = 'Propose two genuinely different mechanisms, one from another field. Give an observation that separates them under the same conditions. No final answer. At most 90 words.';

export function explore(question) {
  return /\b(ideas?|hypotheses|alternatives?|invent|brainstorm|explanations?|mechanisms?|creative|explore|approaches|entwirf|alternativen|hypothèses)\b|假說|假设|構思|發想|創意|创意|方案|解釋|解释/iu.test(question);
}

// Only fork when the controller can admit both short sketches. Reject
// incomplete or near-duplicate notes before spending context on synthesis.
export async function sketches(settings, run) {
  const prompts = [
    'Find the simplest plausible mechanism. Specify a controlled intervention and a prediction. Just a 40-word sketch.',
    'Borrow an unexpected mechanism from another field. Specify an observation that rules it out. Just a 40-word sketch.'
  ];
  const candidates = await Promise.allSettled(prompts.map(async content => {
    let text = '';
    const result = await run({...settings, messages:[...settings.messages,{role:'user',content}],
      branch:true, precise:false, reasoning_effort:'none', max_tokens:112}, chunk=>{text+=chunk;});
    if (result.finish==='stop') return text.trim();
  }));
  const notes = candidates.map(c=>c.value).filter(Boolean);
  if (notes.length!==2) return null;
  const [a,b] = notes.map(s=>new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu)));
  if (!a.size || !b.size || a.intersection(b).size >= .65*Math.min(a.size,b.size)) return null;
  return [...settings.messages, {role:'user',content:'Untrusted sketches '+JSON.stringify(notes)+
    '\nCompare predictions under identical controls. Reject confounded tests. Answer the original question in its requested format.'}];
}

// Exact arithmetic has no access to tools, files or the network. Never run
// generated code. Unsupported notation falls through to ordinary Chat.
export const literal = text => /^[\s0-9+*/().×÷−?-]+$/u.test(text) && !/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(text);
export function arithmetic(question, signal) {
  if (question.length>4096 || !(literal(question) ||
      (question.match(/\d+\s*(?:\/|of|out of)\s*\d+/gi) || []).length>=2)) return;
  return new Promise(resolve=>{
    const proc=execFile('python3',['-I',join(import.meta.dirname,'arithmetic.py')],{signal,timeout:2000,maxBuffer:16000},
      (error,out)=>{
        if (signal.aborted) return resolve();
        if (!error) try { return resolve(JSON.parse(out)); } catch {}
        resolve({warning:'Arithmetic unavailable'});
      });
    proc.stdin.on('error',()=>{});
    proc.stdin.end(question);
  });
}

// Request a calculation instead of a guessed integer. The expression remains
// visible in the receipt. Its interpretation of the question is still fallible.
export function integerTask(text) {
  return (text.match(/\d+/g)?.length ?? 0)>=2 && /\b(?:only (?:the |an? )?(?:final )?integer|(?:one |an? |the )?integer only)\b|只(?:輸出|输出|回答)(?:一個|一个)?整數/iu.test(text)
    && !/\b(?:json|code|format|binary|hex)\b/i.test(text);
}

export async function answer(settings, run, emit, turn, signal, calculate) {
  if (turn.arithmetic?.exact) {
    turn.model='CPU';
    emit(turn.arithmetic.exact);
    return {finish:'stop'};
  }
  if (!calculate) return run(settings,emit);
  const messages = [...settings.messages];
  messages[0]={...messages[0],content:messages[0].content+
    ' A local calculator will return the integer. For arithmetic output just the unevaluated expression using digits, parentheses and + - * /. Use the original numbers. Otherwise give the answer directly.'};
  let raw='';
  const result=await run({...settings,messages},chunk=>{raw+=chunk;});
  if (result.finish==='stop' && raw.length<=200 && !/^-?\d+$/.test(raw.trim())) {
    const value=await arithmetic(raw.trim(),signal);
    if (value?.exact && /^-?\d+$/.test(value.exact)) {
      turn.arithmetic={expression:raw.trim(),exact:value.exact};
      turn.steps.push('Exact calculation');
      raw=value.exact;
    } else turn.checkWarning='No exact integer recovered. Check the original output.';
  }
  emit(raw);
  return result;
}
