// Separate, explicit fallback when the production Metal controller cannot start.
// Same origin and history as Pi Web. No automatic failover or simultaneous server.
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { createChat } from './chat.mjs';
import { gate } from '../power.mjs';

const root = join(import.meta.dirname, '../..');
let worker, current, checking=false;
function start() {
  const child=spawn(join(root,'venv/bin/python'),['-u',join(root,'src/chat_cpu.py')],
    {cwd:root,stdio:['pipe','pipe','inherit']});
  worker=child;
  const end = () => {
    if (worker!==child) return;
    worker=null;
    current?.reject(Error('CPU runner stopped. Check the weights and MLX environment.'));
  };
  child.on('exit',end);
  child.on('error',end);
  child.stdin.on('error',end);
  createInterface({input:child.stdout}).on('line',line=>{
    if (!current || worker!==child) return;
    try {
      const row=JSON.parse(line);
      if (row.error) current.reject(Error(row.error));
      else if (row.delta) current.emit(row.delta);
      else if (row.finish) current.resolve(row);
    } catch (e) {
      child.kill();
      current.reject(e);
    }
  });
}

async function generate(body,id,signal,emit) {
  if (current || checking) throw Error('The CPU runner is busy.');
  checking=true;
  try {
    const {stdout}=await promisify(execFile)('/opt/homebrew/bin/macmon',['pipe','-s','1','-i','250'],{signal,timeout:5000});
    const sample=JSON.parse(stdout);
    const health=gate(sample.battery_plugged?'max':'battery',sample);
    if (health.error || health.wait) throw Error(health.error || 'Wait for '+health.wait+' before sending.');
  } finally { checking=false; }
  signal.throwIfAborted();
  if (!worker) start();
  const abort = () => {
    worker?.kill();
    worker=null;
    current?.reject(Error('Stopped.'));
  };
  try {
    return await new Promise((resolve,reject)=>{
      current={resolve,reject,emit};
      signal.addEventListener('abort',abort,{once:true});
      worker.stdin.write(JSON.stringify(body)+'\n');
    });
  } finally {
    signal.removeEventListener('abort',abort);
    current=null;
  }
}

const chat=createChat({cpu:true,complete:generate});
const server=createServer(async (req,res)=>{
  if (req.url==='/') { res.writeHead(302,{Location:'/chat'});res.end();return; }
  try {
    if (!await chat(req,res)) { res.writeHead(404);res.end(); }
  } catch { res.writeHead(400);res.end(); }
});
server.listen(30142,'127.0.0.1',()=>console.log('CPU Chat at http://127.0.0.1:30142/chat'));
function stop() { server.close(); server.closeAllConnections(); worker?.kill(); }
process.on('SIGINT',stop);
process.on('SIGTERM',stop);
