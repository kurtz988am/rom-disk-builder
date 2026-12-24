// pool.mjs - a recipe tool's calls in parallel workers (rom-disk-builder; docs/recipe.md): Web Workers in the page
// (started from blob: URLs, under the page's own Content-Security-Policy), worker threads in Node.
//
// Python runs in one thread and cannot wait for a worker (no SharedArrayBuffer: the site needs no cross-origin
// isolation), so a step whose pool (concurrent.futures, multiprocessing) calls a tool the recipe marks "pool" runs
// in passes (rdb_shim.py): each such call is handed over with its command line and its input files and the step
// stops; core.mjs runs the calls handed over here, all at once, keeps their results in its memo (keyed by the
// tool, its arguments and its input files' SHA-1s) and runs the step again, whose calls then take their results
// from the memo.
//
// Each call runs in a fresh instance of the tool, on a file system of its own in memory that holds the call's
// input files only (memFS: the part of Emscripten's FS that wasi.mjs uses); the files the tool wrote that its
// command line names come back (outs: [argument index, bytes]); any other file it left is named in stray.
//
// makePool({ size, modules, runWasi, code }) -> { size, run(jobs, done), end() }; code: the texts of pool.mjs and
// wasi.mjs, for the workers' script; size 0: the calls run here, one after the other.
// GPL-3.0-or-later (LICENSE).

const cat = parts => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
};
const parent = p => p.slice(0, p.lastIndexOf('/')) || '/';
const fail = errno => Object.assign(new Error(`errno ${errno}`), { errno });     // (WASI's numbers, as Emscripten's)
const DIR = 0o40755, FILE = 0o100644;

export function memFS(files, dirs) {
    const F = new Map(), D = new Set(['/']), written = new Set();
    const mkdir = p => { for (; p !== '/' && !D.has(p); p = parent(p)) D.add(p); };
    for (const d of dirs) mkdir(d);
    for (const [p, data] of files) { mkdir(parent(p)); F.set(p, { data, size: data.length }); }
    return {
        files: F, written,
        isDir: mode => (mode & 0o170000) === 0o40000,
        stat(p) {
            if (D.has(p)) return { mode: DIR };
            const f = F.get(p);
            if (f) return { mode: FILE, size: f.size };
            throw fail(44);                                                     // (ENOENT)
        },
        open(p, flags) {
            if (D.has(p)) {
                if (flags & 3) throw fail(31);                                  // (EISDIR)
                return { node: { mode: DIR }, path: p, pos: 0 };
            }
            let f = F.get(p);
            if (f && (flags & 0o100) && (flags & 0o200)) throw fail(20);        // (EEXIST)
            if (!f) {
                if (!(flags & 0o100)) throw fail(44);
                if (!D.has(parent(p))) throw fail(44);
                F.set(p, f = { data: new Uint8Array(0), size: 0 });
                written.add(p);
            }
            if ((flags & 0o1000) && (flags & 3)) { f.size = 0; written.add(p); }
            return { node: { mode: FILE }, path: p, f, pos: 0 };
        },
        read(s, buf, off, len) {
            const f = s.f, n = Math.max(0, Math.min(len, f.size - s.pos));
            buf.set(f.data.subarray(s.pos, s.pos + n), off);
            s.pos += n;
            return n;
        },
        write(s, buf, off, len) {
            const f = s.f, end = s.pos + len;
            if (end > f.data.length) {
                const d = new Uint8Array(Math.max(end, 2 * f.data.length, 4096));
                d.set(f.data.subarray(0, f.size));
                f.data = d;
            }
            if (s.pos > f.size) f.data.fill(0, f.size, s.pos);
            f.data.set(buf.subarray(off, off + len), s.pos);
            s.pos = end;
            if (end > f.size) f.size = end;
            written.add(s.path);
            return len;
        },
        llseek(s, off, whence) {
            const at = whence === 0 ? off : whence === 1 ? s.pos + off : (s.f ? s.f.size : 0) + off;
            if (at < 0) throw fail(28);                                         // (EINVAL)
            s.pos = at;
            return at;
        },
        close() {},
        unlink(p) {
            if (D.has(p)) throw fail(31);
            if (!F.delete(p)) throw fail(44);
            written.delete(p);
        },
        rmdir(p) {
            if (!D.has(p)) throw fail(44);
            const under = p + '/';
            for (const x of [...F.keys(), ...D]) if (x.startsWith(under)) throw fail(55);   // (ENOTEMPTY)
            D.delete(p);
        },
    };
}

// one call: job = { key, name, args, cwd, dirs, mkdirs, files: [[path, bytes]], argpaths: [path or undefined] }
export function runJob(runWasi, module, job) {
    const fs = memFS(job.files, [job.cwd, ...job.dirs, ...job.mkdirs]);
    const out = [], err = [], t = performance.now();
    let code;
    try {
        code = runWasi(module, { FS: fs, args: [job.name, ...job.args], cwd: job.cwd, dirs: job.dirs,
                                 stdout: b => out.push(b.slice()), stderr: b => err.push(b.slice()) });
    } catch (e) {
        err.push(new TextEncoder().encode(String(e) + '\n'));
        code = 1;
    }
    const outs = [], stray = [];
    for (const p of fs.written) {
        const f = fs.files.get(p);
        if (!f) continue;
        const i = job.argpaths.indexOf(p);
        if (i < 0) stray.push(p);
        else outs.push([i, f.data.slice(0, f.size)]);
    }
    return { key: job.key, name: job.name, code, stdout: cat(out), stderr: cat(err), outs, stray,
             ms: performance.now() - t };
}

// a worker's script: wasi.mjs and this file inlined (their texts read before the page said Ready: a worker
// fetches nothing, so the visitor may go offline once Ready), each in a scope of its own
const strip = text => text.replace(/^export /gm, '');
const BODY = code => `const { runWasi } = (() => {
${strip(code.wasi)}
return { runWasi };
})();
const { runJob } = (() => {
${strip(code.pool)}
return { runJob };
})();
let mods;
const go = (m, post) => {
    try {
        if (m.type === 'init') {
            mods = m.modules;
            return post({ type: 'ready' });
        }
        const r = runJob(runWasi, mods[m.job.name], m.job);
        post({ type: 'done', r }, [r.stdout.buffer, r.stderr.buffer, ...r.outs.map(o => o[1].buffer)]);
    } catch (e) {
        post({ type: 'error', text: String((e && e.stack) || e) });
    }
};
`;

async function spawn(code, modules) {
    const src = BODY(code);
    let wait = null;
    const on = m => {
        const w = wait;
        wait = null;
        if (!w) return;
        if (m.type === 'error') w.reject(new Error(m.text)); else w.resolve(m);
    };
    const stop = e => { const w = wait; wait = null; if (w) w.reject(e); };
    let post, end;
    if (typeof globalThis.Worker === 'undefined') {               // (Node)
        const { Worker } = await import('node:worker_threads');
        const w = new Worker(`const { parentPort } = require('node:worker_threads');\n${src}` +
                             `parentPort.on('message', m => go(m, (x, t) => parentPort.postMessage(x, t)));`, { eval: true });
        w.unref();
        w.on('message', on);
        w.on('error', stop);
        post = (m, t) => w.postMessage(m, t);
        end = () => w.terminate();
    } else {
        const url = URL.createObjectURL(new Blob([src + 'self.onmessage = ({ data }) => go(data, (m, t) => postMessage(m, t));'],
                                                 { type: 'text/javascript' }));
        const w = new Worker(url, { type: 'module' });
        w.onmessage = e => on(e.data);
        w.onerror = e => stop(new Error(`a tool worker stopped: ${e.message || 'it could not start'}`));
        post = (m, t) => w.postMessage(m, t);
        end = () => { w.terminate(); URL.revokeObjectURL(url); };
    }
    const call = (m, t = []) => new Promise((resolve, reject) => { wait = { resolve, reject }; post(m, [...new Set(t)]); });
    await call({ type: 'init', modules });
    return { run: job => call({ type: 'job', job }, job.files.map(f => f[1].buffer)).then(m => m.r), end };
}

export function makePool({ size, modules, runWasi, code }) {
    let ws = [];
    const weight = j => j.files.reduce((n, f) => n + f[1].length, 0);
    const pool = {
        size,
        async run(jobs, done) {
            const queue = jobs.slice().sort((a, b) => weight(b) - weight(a));     // (the biggest inputs first)
            if (!pool.size) {
                for (const j of queue) done(runJob(runWasi, modules[j.name], j), j);
                return;
            }
            try {
                const more = Math.min(pool.size, queue.length) - ws.length;      // (started when first needed)
                if (more > 0) ws.push(...await Promise.all(Array.from({ length: more }, () => spawn(code, modules))));
                await Promise.all(ws.slice(0, Math.min(ws.length, queue.length)).map(async w => { for (let j; (j = queue.shift()); ) done(await w.run(j), j); }));
            } catch (e) {
                pool.end();
                throw e;
            }
        },
        end() {
            for (const w of ws) w.end();
            ws = [];
        },
    };
    return pool;
}
