"""rdb_shim: the processes a project's Python build starts, run inside Pyodide (rom-disk-builder; docs/recipe.md).

install(tree, tool, names) puts its own run() in place of subprocess.run (and call, check_call, check_output). A
command is then one of:
  - [sys.executable or python*, (-I / -u / -B), SCRIPT, ARGS...]: SCRIPT run as __main__ (runpy) in this
    interpreter, with its own argv, working folder, sys.path[0], stdout / stderr, and its exit code; the modules it
    imported from the tree are forgotten afterwards, so the next run imports them afresh, as a new process would
  - a program whose name (the path's last part) the recipe's tools give (vasmm68k_mot, shrinkler, ...): the tool
    compiled to WebAssembly, run by core.mjs through WASI on Pyodide's file system (tool(name, argv, cwd))
Anything else raises FileNotFoundError, as a missing program would. Popen is not offered.
WebAssembly has no threads or processes here: install() also puts serial executors in place of concurrent.futures'
ThreadPoolExecutor and ProcessPoolExecutor and of multiprocessing.Pool (each job runs at once, in order, in this
interpreter; the results as the pools give them), and multiprocessing.cpu_count() gives 1.
run_script(argv, cwd) is the same as a step of the recipe runs it. GPL-3.0-or-later (LICENSE). After the prototype
of the author's HKM project (re/release/web/hkmweb.py).
"""
import concurrent.futures as cf
import io
import os
import runpy
import subprocess
import sys
import traceback

_TREE = None
_TOOL = None
_NAMES = set()
RUNS = []                               # the scripts run, in order (their paths)


def install(tree, tool, names):
    global _TREE, _TOOL, _NAMES
    _TREE, _TOOL, _NAMES = os.path.abspath(tree), tool, set(names)
    subprocess.run = run
    subprocess.call = lambda *a, **k: run(*a, **k).returncode
    subprocess.check_call = lambda *a, **k: run(*a, check=True, **k).returncode
    subprocess.check_output = lambda *a, **k: run(*a, check=True, stdout=subprocess.PIPE, **k).stdout
    cf.ThreadPoolExecutor = cf.ProcessPoolExecutor = SerialExecutor
    try:
        import multiprocessing
        import multiprocessing.pool
        multiprocessing.Pool = multiprocessing.pool.Pool = SerialPool
        multiprocessing.cpu_count = lambda: 1
    except ImportError:
        pass


class SerialExecutor(cf.Executor):
    """concurrent.futures' executors, serial: submit() runs the job at once; map() runs them all, in order."""
    def __init__(self, *a, **k):
        pass

    def submit(self, fn, *a, **k):
        f = cf.Future()
        try:
            f.set_result(fn(*a, **k))
        except BaseException as ex:
            f.set_exception(ex)
        return f

    def map(self, fn, *its, timeout=None, chunksize=1, buffersize=None):
        return iter([fn(*x) for x in zip(*its)])

    def shutdown(self, wait=True, **k):
        pass


class _Done:
    def __init__(self, v):
        self.v = v

    def get(self, timeout=None):
        return self.v

    def wait(self, timeout=None):
        pass

    def ready(self):
        return True

    def successful(self):
        return True


class SerialPool:
    """multiprocessing.Pool, serial: every job runs at once, in order, in this interpreter."""
    def __init__(self, *a, **k):
        pass

    def map(self, fn, it, chunksize=None):
        return [fn(x) for x in it]

    def imap(self, fn, it, chunksize=1):
        return iter([fn(x) for x in it])

    imap_unordered = imap

    def starmap(self, fn, it, chunksize=None):
        return [fn(*x) for x in it]

    def apply(self, fn, args=(), kwds={}):
        return fn(*args, **kwds)

    def apply_async(self, fn, args=(), kwds={}, callback=None, error_callback=None):
        r = fn(*args, **kwds)
        if callback:
            callback(r)
        return _Done(r)

    def map_async(self, fn, it, chunksize=None, callback=None, error_callback=None):
        r = [fn(x) for x in it]
        if callback:
            callback(r)
        return _Done(r)

    def starmap_async(self, fn, it, chunksize=None, callback=None, error_callback=None):
        r = [fn(*x) for x in it]
        if callback:
            callback(r)
        return _Done(r)

    def close(self):
        pass

    def join(self):
        pass

    def terminate(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *a):
        pass


def _forget_tree_modules(before):
    for name in [n for n in sys.modules if n not in before]:
        if (getattr(sys.modules[name], '__file__', None) or '').startswith(_TREE + os.sep):
            del sys.modules[name]


def run_script(argv, cwd=None, out=None, err=None):
    """argv[0] (a script) as __main__ with argv; out / err: text streams for its stdout / stderr. -> exit code."""
    script = os.path.abspath(os.path.join(cwd or os.getcwd(), argv[0]))
    RUNS.append(script)
    saved = (list(sys.argv), os.getcwd(), list(sys.path), sys.stdout, sys.stderr)
    before = set(sys.modules)
    code = 0
    try:
        if cwd:
            os.chdir(cwd)
        sys.argv = [argv[0], *argv[1:]]
        sys.path[0:0] = [os.path.dirname(script)]
        if out is not None:
            sys.stdout = out
        if err is not None:
            sys.stderr = err
        runpy.run_path(script, run_name='__main__')
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
        if e.code is not None and not isinstance(e.code, int):
            print(e.code, file=sys.stderr)
    except BaseException:
        traceback.print_exc()
        code = 1
    finally:
        for s in (sys.stdout, sys.stderr):
            try:
                s.flush()
            except Exception:
                pass
        sys.argv, cwd0, sys.path[:], sys.stdout, sys.stderr = saved[0], saved[1], saved[2], saved[3], saved[4]
        os.chdir(cwd0)
        _forget_tree_modules(before)
    return code


class _Sink:
    """Where a run's output goes: a pipe (kept), DEVNULL, a file object, or the caller's own stream."""
    def __init__(self, how, own):
        self.how, self.own, self.buf = how, own, io.BytesIO()

    def text(self):
        if self.how == subprocess.PIPE:
            return io.TextIOWrapper(self.buf, encoding='utf-8', errors='replace', write_through=True)
        if self.how == subprocess.DEVNULL:
            return io.TextIOWrapper(io.BytesIO(), encoding='utf-8', write_through=True)
        if self.how is None:
            return self.own
        if 'b' in getattr(self.how, 'mode', 'b'):
            return io.TextIOWrapper(self.how, encoding='utf-8', errors='replace', write_through=True)
        return self.how

    def write(self, b):
        if self.how == subprocess.PIPE:
            self.buf.write(b)
        elif self.how is None:
            self.own.write(b.decode('utf-8', 'replace'))
        elif self.how != subprocess.DEVNULL:
            self.how.write(b if 'b' in getattr(self.how, 'mode', 'b') else b.decode('utf-8', 'replace'))
            self.how.flush()


def run(args, *, stdin=None, input=None, stdout=None, stderr=None, capture_output=False, check=False, cwd=None,
        text=None, encoding=None, errors=None, universal_newlines=None, env=None, timeout=None, shell=False, **kw):
    """subprocess.run, for the commands a project's build starts (see the docstring)."""
    if shell or isinstance(args, str):
        raise OSError(f'rdb_shim: no shell in the browser ({args!r})')
    args = [os.fspath(a) for a in args]
    if input is not None or stdin not in (None, subprocess.DEVNULL):
        raise OSError(f'rdb_shim: no standard input for {args[0]}')
    if capture_output:
        stdout = stderr = subprocess.PIPE
    o = _Sink(stdout, sys.stdout)
    e = o if stderr == subprocess.STDOUT else _Sink(stderr, sys.stderr)
    prog = os.path.basename(args[0])
    if args[0] == sys.executable or prog.startswith('python'):
        rest = args[1:]
        while rest and rest[0] in ('-I', '-u', '-B', '-E', '-s'):
            rest = rest[1:]
        if not rest or rest[0].startswith('-'):
            raise OSError(f'rdb_shim: only "python SCRIPT ARGS" runs here ({args!r})')
        ot, et = o.text(), e.text()
        code = run_script(rest, cwd=cwd, out=ot, err=ot if e is o else et)
    elif prog in _NAMES:
        r = _TOOL(prog, args[1:], os.path.abspath(cwd or os.getcwd()))
        code = r.code
        o.write(bytes(r.stdout.to_py()))
        e.write(bytes(r.stderr.to_py()))
    else:
        raise FileNotFoundError(2, f'rdb_shim: no such program in the browser: {args[0]}')
    got = lambda s: (s.buf.getvalue().decode(encoding or 'utf-8', errors or 'replace') if (text or encoding or universal_newlines)
                     else s.buf.getvalue()) if s.how == subprocess.PIPE else None
    cp = subprocess.CompletedProcess(args, code, got(o), None if e is o else got(e))
    if check and code:
        raise subprocess.CalledProcessError(code, args, cp.stdout, cp.stderr)
    return cp
