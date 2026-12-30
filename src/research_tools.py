"""Private read-only inputs and disposable macOS analysis workers."""
import ctypes
import hashlib
import os
from pathlib import Path
import resource
import select
import stat
import subprocess
import sys
import tempfile
import time

# Use the installed scientific interpreter, independently of the service launcher.
PYTHON = Path('/Library/Frameworks/Python.framework/Versions/3.12/bin/python3')
EXTENSIONS = {'.txt', '.md', '.rst', '.tex', '.bib', '.pdf', '.csv', '.tsv',
              '.json', '.jsonl', '.py', '.r', '.js', '.mjs', '.toml', '.yaml', '.yml'}
SKIP = {'node_modules', 'venv', '__pycache__', 'state', 'weights', 'logs', 'output'}
PROFILE = b"""
(version 1)
(deny default)
(allow sysctl-read)
(allow file-read* (subpath "/System/Library") (subpath "/usr/lib")
  (subpath "/private/var/db/dyld") (literal "/dev/urandom") (literal "/dev/random")
  (subpath (param "BASE")) (subpath (param "ROOT")))
"""


def worker():
    # No project imports, site hooks or generated instructions before confinement.
    if not sys.flags.isolated or not sys.flags.no_site:
        raise SystemExit('Use the isolated launcher')
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CPU, (25, 26))
    resource.setrlimit(resource.RLIMIT_NOFILE, (96, 96))
    # Bind the reviewed module before any project path enters the import search.
    import types
    module = types.ModuleType('research_methods')
    source = Path(__file__).with_name('research_methods.py').read_bytes()
    root = os.getcwd()
    params = (ctypes.c_char_p * 5)(b'ROOT', os.fsencode(root), b'BASE',
                                    os.fsencode(sys.base_prefix), None)
    sandbox = ctypes.CDLL('/usr/lib/libsandbox.dylib')
    if sandbox.sandbox_init_with_parameters(PROFILE, ctypes.c_uint64(0), params, None):
        raise SystemExit('Sandbox unavailable')
    exec(compile(source, 'research_methods.py', 'exec'), vars(module))
    sys.modules[module.__name__] = module
    sys.path.extend([sys.base_prefix + '/lib/python3.12/site-packages', root])
    exec(compile(sys.stdin.buffer.read(), '<analysis>', 'exec'), {'__name__': '__main__'})


def eligible(name):
    return (name and not name.startswith('.') and name.lower() not in SKIP
            and name.isprintable() and name == name.strip()
            and not any(k in name.lower() for k in
                        ('secret', 'credential', 'password', 'token.', 'auth.', 'private_key', 'id_rsa')))


def snapshot(root):
    """Read only regular files via anchored descriptors. Never follow project links."""
    files = {}
    total = 0
    if not root.is_dir() or root in (Path.home(), Path('/')):
        raise ValueError('Select a dedicated research directory')
    def fail(exc):
        raise exc
    for folder, dirs, names, fd in os.fwalk(root, onerror=fail, follow_symlinks=False):
        dirs[:] = sorted(n for n in dirs if eligible(n))
        for name in sorted(names):
            if not eligible(name) or Path(name).suffix.lower() not in EXTENSIONS:
                continue
            meta = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1:
                continue
            if total + meta.st_size > 128 << 20 or len(files) >= 2000:
                raise ValueError('Select a smaller project (128 MiB, 2000 files)')
            with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                                   dir_fd=fd), 'rb') as f:
                current = os.fstat(f.fileno())
                if not os.path.samestat(meta, current) or current.st_nlink != 1:
                    raise ValueError('Input changed during import')
                data = f.read(meta.st_size + 1)
                if len(data) != meta.st_size or os.fstat(f.fileno()).st_mtime_ns != meta.st_mtime_ns:
                    raise ValueError('Unstable input')
            total += len(data)
            files[str((Path(folder) / name).relative_to(root))] = data
    return files


def hashes(files):
    return {k: hashlib.sha256(v).hexdigest() for k, v in files.items()}


def run(files, code, seconds=40):
    """No shell, inherited environment, writable data, subprocesses or network."""
    start = time.monotonic()
    with tempfile.TemporaryDirectory() as tmp:
        for key, value in files.items():
            if Path(key).is_absolute() or '..' in Path(key).parts:
                raise ValueError('Bad input path')
            dest = Path(tmp) / key
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open('xb') as f:
                f.write(value)
        # A regular input file avoids pipe deadlock during large analyses.
        with tempfile.TemporaryFile() as script:
            script.write(code.encode())
            script.seek(0)
            with subprocess.Popen([PYTHON, '-ISBu', Path(__file__).resolve()],
                                  cwd=tmp, env={'LC_ALL': 'en_US.UTF-8', 'VECLIB_MAXIMUM_THREADS': '1'},
                                  stdin=script, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                  start_new_session=True) as proc:
                buf = bytearray()
                reason = ''
                try:
                    # proc_taskinfo's first two fields are virtual and resident bytes.
                    info = (ctypes.c_uint64 * 12)()
                    task = ctypes.CDLL('/usr/lib/libproc.dylib').proc_pidinfo
                    while True:
                        if time.monotonic() - start >= seconds:
                            reason = 'tool timeout'
                            break
                        size = task(proc.pid, 4, 0, info, ctypes.sizeof(info))
                        if size < 16 and proc.poll() is None:
                            reason = 'memory monitor unavailable'
                            break
                        if info[1] > 2 << 30:
                            reason = 'memory limit'
                            break
                        if select.select([proc.stdout], [], [], .05)[0]:
                            chunk = os.read(proc.stdout.fileno(), 8192)
                            if not chunk:
                                if proc.poll() is not None:
                                    break
                                time.sleep(.01)
                            buf.extend(chunk)
                            if len(buf) > 65536:
                                reason = 'output limit'
                                break
                finally:
                    if proc.poll() is None:
                        proc.kill()
                    proc.wait()
    return dict(exit=proc.returncode, error=reason, seconds=time.monotonic() - start,
                output=buf[:65536].decode(errors='replace'))


if __name__ == '__main__':
    worker()
