"""One private, offline Splash process per Fast console. No production ports or state."""
import json
import os
from pathlib import Path
import secrets
import select
import shutil
import signal
import socket
import subprocess as sp
import tempfile
import threading
import time
from contextlib import closing
from http.client import HTTPConnection

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / 'output/phase2/models'
SPLASH = ASSETS / 'splash-1.9.3-arm64-macos26'
MODELS = {
    'q4': ('mlx-community/Qwen4-35B-A3B-oQ4e-mtp',
           ROOT / 'weights/b2ba2a33a33b9885ec2795ad418bcf54735499d1', 'Qwen4-35B-A3B-DFlash2'),
    'nano': ('ISTA-DASLab/NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-GGUF',
             ASSETS / 'data/NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-GGUF/NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-IQ3_XXS.gguf',
             'NemoChonk-Nano-95B-A7B-DFlash2')
}

MODELS['nano-s'] = (
    MODELS['nano'][0],
    ROOT / 'output/phase4/assets/NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-IQ3_S.gguf',
    MODELS['nano'][2],
)


def unsafe(x, reserve=0):
    m = x['memory']
    if not x['battery_plugged']:
        return 'AC disconnected'
    if m['pressure_level'] or m['ram_total'] - m['ram_usage'] < reserve * 2**30:
        return 'memory pressure or insufficient headroom'
    if not all(0 < x['temp'][k] < 90 for k in ('cpu_temp_avg', 'gpu_temp_avg')):
        return 'temperature outside operating range'


class Engine:
    process = meter = home = watcher = None
    fault = None
    context = 16384
    kv = "bf16"
    offline_guard = False
    gpu_share = 100
    activations = "bf16"

    def __init__(self, model, notice=None):
        self.notice = notice
        self.model = model
        self.salt = secrets.token_hex(16)

    def watch(self):
        try:
            stream = self.meter.stdout
            while not self.stopping.is_set() and select.select([stream], [], [], 4)[0]:
                line = stream.readline()
                if not line:
                    break
                reason = unsafe(json.loads(line), 8)
                if reason:
                    self.fault = reason
                    break
        finally:
            if not self.stopping.is_set():
                self.fault = self.fault or 'lost macmon'
                if self.process and self.process.poll() is None:
                    os.killpg(self.process.pid, signal.SIGTERM)

    def close(self):
        if self.meter:
            self.stopping.set()
            self.meter.terminate()
            self.meter.wait()
            if self.watcher and self.watcher.ident is not None:
                self.watcher.join()
            self.meter.stdout.close()
            self.meter = self.watcher = None
        if self.process:
            if self.process.poll() is None:
                os.killpg(self.process.pid, signal.SIGTERM)
                try:
                    self.process.wait(8)
                except sp.TimeoutExpired:
                    os.killpg(self.process.pid, signal.SIGKILL)
                    self.process.wait()
            self.process = None
        if self.home:
            self.home.cleanup()
            self.home = None
        self.fault = None

    def request(self, path, data=None, timeout=3):
        c = HTTPConnection('127.0.0.1', self.port, timeout=timeout)
        headers = {'Content-Type': 'application/json', 'X-API-Key': self.key}
        try:
            c.request('POST' if data else 'GET', path, json.dumps(data) if data else None, headers)
            return c, c.getresponse()
        except BaseException:
            c.close()
            raise

    def start(self):
        if self.process and self.process.poll() is None and not self.fault:
            return
        self.close()
        self.fault = None
        repo, weights, draft = MODELS[self.model]
        python = SPLASH / 'python/bin/python3'
        draft = ASSETS / 'data' / draft
        for p in (python, weights, draft, ASSETS / 'hf/hub'):
            if not p.exists():
                raise RuntimeError(f'Missing local asset {p}')
        if shutil.disk_usage(ROOT).free < 16 * 2**30:
            raise RuntimeError('Insufficient space for the temporary cache')
        sample = json.loads(sp.check_output(['macmon', 'pipe', '-i', '200', '-s', '1'], timeout=5))
        reason = unsafe(sample, 36 if self.model == 'q4' else 52)
        if reason:
            raise RuntimeError(reason)
        if self.notice:
            self.notice(f'Loading {self.model} locally…')
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            self.port = s.getsockname()[1]
        self.key = secrets.token_hex(32)
        self.home = tempfile.TemporaryDirectory(prefix='pilocal-fast-')
        # Keep Splash's verified file metadata between launches, never the conversation KV.
        data = ROOT / 'state/fast/splash' / self.model
        data.mkdir(mode=0o700, parents=True, exist_ok=True)
        env = dict(SPLASH_DATA_DIR=str(data), HOME=self.home.name, CFFIXED_USER_HOME=self.home.name, PATH=os.defpath,
                   HF_HOME=str(ASSETS / 'hf'), HF_HUB_CACHE=str(ASSETS / 'hf/hub'),
                   HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1',
                   SPLASH_API_KEY=self.key, SPLASH_APP_PID=str(os.getpid()))
        args = [python, '-B', '-s', '-u', SPLASH / 'install/launcher.py', 'serve',
                '--model', repo, '--model-dir', weights.resolve(), '--draft-model', draft,
                '--language-only', '--offline', '--no-webui', '--host', '127.0.0.1',
                '--port', str(self.port), '--served-model-name', 'flash', '--announce-served-name',
                '--weights', 'original', '--gpu-share', str(self.gpu_share), '--activations', self.activations, '--kv-format', self.kv,
                '--state-format', 'fp32', '--cached-states', 'exact', '--max-context', str(self.context),
                '--persistent-cache', '--cache-dir', self.home.name + '/cache', '--max-cache-disk', '4G',
                '--max-concurrent-requests', '1', '--default-reasoning-effort', 'low']
        if self.offline_guard:
            args = ['/usr/bin/sandbox-exec', '-p',
                    '(version 1)(allow default)(deny network-outbound)'
                    '(allow network-outbound (remote ip "localhost:*"))', *args]
        log = ROOT / 'logs/fast.log'
        log.parent.mkdir(exist_ok=True)
        with log.open('ab') as out:
            self.process = sp.Popen(args, env=env, cwd=self.home.name, start_new_session=True,
                                    stdin=sp.DEVNULL, stdout=out, stderr=sp.STDOUT)
        self.stopping = threading.Event()
        self.meter = sp.Popen(['macmon', 'pipe', '-i', '500', '-s', '0'], stdout=sp.PIPE, start_new_session=True)
        self.watcher = threading.Thread(target=self.watch, daemon=True)
        self.watcher.start()
        end = time.monotonic() + 240
        while self.process.poll() is None and time.monotonic() < end and not self.fault:
            time.sleep(.25)
            try:
                c, r = self.request('/ready')
                with closing(c), r:
                    if r.status == 200 and json.load(r)['status'] == 'ready':
                        return
            except OSError:
                pass
        reason = self.fault or 'Splash unavailable, see logs/fast.log'
        self.close()
        raise RuntimeError(reason)

    def generate(self, messages, emit, *, deep=False, limit=3072, **options):
        if self.fault:
            raise RuntimeError(self.fault)
        self.start()
        if self.fault:
            raise RuntimeError(self.fault)
        thinking = self.model != 'q4' or deep
        data = dict(model='flash', messages=messages, stream=True, stream_options={'include_usage': True},
                    temperature=0, top_k=1, top_p=1, seed=31, cache_salt=self.salt,
                    reasoning_effort='low' if thinking else 'none', enable_thinking=thinking,
                    max_tokens=limit)
        data.update(options)
        c, r = self.request('/v1/chat/completions', data, 120)
        with closing(c), r:
            if r.status != 200:
                raise RuntimeError(f'Splash HTTP {r.status}, check context length and logs/fast.log')
            return consume(r, emit)


def consume(lines, emit):
    info = {}
    for line in lines:
        if not line.startswith(b'data:'):
            continue
        if line[5:].strip() == b'[DONE]':
            if info.get('finish') != 'stop':
                raise RuntimeError('Incomplete output (' + str(info.get('finish')) + ')')
            return info
        event = json.loads(line[5:])
        if event.get('error'):
            raise RuntimeError('Backend stream error')
        for key in ('usage', 'metrics'):
            if event.get(key):
                info[key] = event[key]
        for choice in event.get('choices', []):
            if 'finish' in info or choice.get('index', 0) != 0:
                raise RuntimeError('Unexpected extra choice')
            delta = choice.get('delta', {})
            if delta.get('tool_calls') or delta.get('function_call'):
                raise RuntimeError('Tools disabled')
            if delta.get('refusal'):
                raise RuntimeError('Backend declined generation')
            if delta.get('content'):
                emit(delta['content'])
            if choice.get('finish_reason'):
                info['finish'] = choice['finish_reason']
    raise RuntimeError('Stream ended prematurely')
