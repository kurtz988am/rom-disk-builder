// core.mjs - the builder's engine (rom-disk-builder; docs/recipe.md), the same in the page's Web Worker and in the
// Node test (tests/test_node.mjs). It reads everything from the site's own folder (SITE: its base URL, http(s): or
// file:): the recipe (recipe.json), vasm compiled here from its source archive (vasmc.mjs: on the first visit, then
// from the browser's own storage), Pyodide (CPython on WebAssembly) and the packages the recipe names, the recipe's
// WebAssembly tools (tools/NAME.wasm), the project's files (tree.zip). vasm and the tools run through a small WASI
// (wasi.mjs) on Pyodide's own file system; the project's Python build runs in Pyodide, unchanged: what it starts as
// a process runs in the same interpreter (rdb_shim.py).
//
// createBuilder({ site, log, step, store, compile, workers, keep }) -> { build, py, recipe, versions, workers }
//   build(inputs, { keep }) writes each input file (inputs: [{ slot, data }]: a recipe input's name and the file's bytes)
//   where the recipe puts it, runs the recipe's steps in order and returns { ok, outputs: [{ name, data, sha1,
//   expected }], times } (or { ok: false, step, code, times }); step(text, { done, total }) before each step, done and
//   total the steps' weights; inside a step whose recipe entry gives `calls` (its tool calls, measured), done moves
//   with each call (those updates carry detail: true). While loading, step's progress is { done, total, phase }:
//   'compiler' (vasm's compile on a first visit: the compiler's MB, then its sources), 'load' (the bytes fetched from
//   SITE, Pyodide's own fetches too, against the site's manifest.json; in a browser). Nothing here opens a connection
//   but to SITE.
// workers: how many workers run the pooled calls of the tools the recipe marks "pool" (pool.mjs; the default one
//   fewer than the machine's processors, at most 8; 0: here, one after the other). A step that hands such calls to
//   a pool runs in passes: the calls handed over run in the workers, and the step runs again with their results
//   (rdb_shim.py); build's times.pools gives each such step's passes, calls and seconds.
// keep: where the work of the folders the recipe names in `persist` is kept between visits (the build's own caches,
//   such as a packer's results): after a build whose outputs all have the recipe's SHA-1s, the files under those
//   folders, as one zip; before the next build they are put back into the tree, so its steps find their work done.
//   One zip for this site, under a key of the site's manifest.json and the given inputs' SHA-1s: another site, or
//   other files, start afresh. By default this browser's Cache API under the site's origin (keptStore: nothing is
//   sent); null: none; or { get(key), put(key, bytes), clear() }. build's second argument { keep: false }: this
//   build neither takes nor keeps any, and what is kept goes. build's result: kept { from, files, bytes, stored }.
// GPL-3.0-or-later (LICENSE). After the prototype of the author's HKM project (re/release/web/core.mjs).

const WORK = '/work';
const TREE = '/work/tree';
const PYLIB = '/work/pylib';

// the kept work's store in a browser: one entry (a zip) for this site in the Cache API under its origin (written
// and read in the browser, nothing sent). Null where there is none (Node, some private windows).
async function keptStore(site) {
    if (typeof caches === 'undefined') return null;
    let cache;
    try {
        cache = await caches.open('rom-disk-builder');
    } catch (e) {
        return null;
    }
    const base = new URL('kept-work/', site).href;
    const mine = async () => (await cache.keys()).filter(r => r.url.startsWith(base));
    return {
        async get(key) {
            const r = await cache.match(base + key);
            return r ? new Uint8Array(await r.arrayBuffer()) : null;
        },
        async put(key, bytes) {
            for (const r of await mine()) await cache.delete(r);
            await cache.put(base + key, new Response(bytes, { headers: { 'content-type': 'application/zip' } }));
        },
        async clear() {
            for (const r of await mine()) await cache.delete(r);
        },
    };
}

async function reader(site) {
    if (site.startsWith('file:')) {
        const fs = await import('node:fs/promises');
        return async rel => new Uint8Array(await fs.readFile(new URL(rel, site)));
    }
    return async rel => {
        const r = await fetch(new URL(rel, site), { credentials: 'same-origin' });
        if (!r.ok) throw new Error(`${rel}: ${r.status} ${r.statusText}`);
        return new Uint8Array(await r.arrayBuffer());
    };
}

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha = async (alg, data) => hex(await crypto.subtle.digest(alg, data));
const cat = a => a.reduce((acc, b) => { const c = new Uint8Array(acc.length + b.length); c.set(acc); c.set(b, acc.length); return c; },
                          new Uint8Array());

export async function createBuilder({ site, log = () => {}, step = () => {}, store = undefined, compile = undefined,
                                     workers = undefined, keep = undefined }) {
    const t0 = performance.now();
    const read = await reader(site);
    const recipe = JSON.parse(new TextDecoder().decode(await read('recipe.json')));
    // the loading's progress in a browser: every byte fetched from the site while loading (Pyodide's fetches too),
    // against manifest.json's sizes of the files fetched (Pyodide's .mjs files are imported, not fetched)
    let man = {}, manBytes = null;
    try { manBytes = await read('manifest.json'); man = JSON.parse(new TextDecoder().decode(manBytes)).files || {}; } catch { }
    const fetched = n => /^(tools\/|tree\.zip$)/.test(n) || (n.startsWith('pyodide/') && !/\.(mjs|js|map|ts|html)$/.test(n));
    const load = { done: 0, total: Object.entries(man).reduce((t, [n, v]) => t + (fetched(n) ? v.bytes : 0), 0), last: 0 };
    const fetch0 = globalThis.fetch;
    if (!site.startsWith('file:') && load.total && fetch0) globalThis.fetch = async (...a) => {
        const r = await fetch0(...a);
        if (!r.body || !String(r.url).startsWith(site)) return r;
        const count = new TransformStream({ transform(chunk, c) {
            load.done += chunk.byteLength;
            const now = performance.now();
            if (now - load.last > 250) {
                load.last = now;
                step(`loading Python and the project: ${(load.done / 1e6).toFixed(0)} of ${(load.total / 1e6).toFixed(0)} MB`,
                     { done: Math.min(load.done, load.total), total: load.total, phase: 'load', detail: true });
            }
            c.enqueue(chunk);
        } });
        return new Response(r.body.pipeThrough(count), { status: r.status, statusText: r.statusText, headers: r.headers });
    };
    // vasm's compile (vasmc.mjs) says how far it is in its texts: the compiler's MB, then "(N of M)" sources
    const vstep = text => {
        const m = /(\d+) MB of (\d+) MB/.exec(text) || /\((\d+) of (\d+)\)/.exec(text);
        step(text, m ? { done: +m[1], total: +m[2], phase: 'compiler' } : undefined);
    };
    const { getVasm, cacheStore } = await import(new URL('vasmc.mjs', site).href);
    const { runWasi } = await import(new URL('wasi.mjs', site).href);
    // vasm first, before Python is loaded (its compiler needs some 550 MB for itself on a first visit)
    const vasmc = await getVasm({ site, config: JSON.parse(new TextDecoder().decode(await read('vasm.json'))), read,
                                  log, step: vstep, store: store === undefined ? await cacheStore(site) : store, compile });
    const modules = { [recipe.vasm_name || 'vasmm68k_mot']: vasmc.module };
    for (const [name, info] of Object.entries(recipe.tools || {})) {
        step(`loading the tool ${name}`);
        const bytes = await read(`tools/${name}.wasm`);
        const got = await sha('SHA-256', bytes);
        if (got !== info.sha256) throw new Error(`tools/${name}.wasm: SHA-256 ${got}, not the recipe's ${info.sha256}`);
        modules[name] = await WebAssembly.compile(bytes);
    }
    step(`loading Python (Pyodide)${(recipe.packages || []).length ? ' and ' + recipe.packages.join(', ') : ''}`);
    const { loadPyodide } = await import(new URL('pyodide/pyodide.mjs', site).href);
    const py = await loadPyodide({ packages: recipe.packages || [], stdout: log, stderr: log,
                                   env: { HOME: '/home/pyodide' } });
    // a tool run: a fresh instance each time (vasm keeps its state in globals and ends with exit()), on Pyodide's
    // files: the working folder preopened as ".", the tree and /tmp under their own names (absolute paths resolve there)
    let runs = {};                          // (this build's tool calls)
    let cur = null;                         // the step running: its tool calls so far, for its progress
    const tick = () => {
        if (!cur) return;
        cur.n += 1;
        const now = performance.now();
        if (cur.calls && now - cur.last > 250) {
            cur.last = now;
            step(`${cur.label} (${Math.min(cur.n, cur.calls)} of ${cur.calls})`,
                 { done: cur.done + cur.weight * Math.min(cur.n / cur.calls, 1), total: cur.total, detail: true });
        }
    };
    const tool = (name, argvPy, cwd) => {
        tick();
        const argv = argvPy.toJs();
        argvPy.destroy();
        const out = [], err = [], t = performance.now();
        let code;
        try {
            code = runWasi(modules[name], { FS: py.FS, args: [name, ...argv], cwd, dirs: [TREE, '/tmp'],
                                            stdout: b => out.push(b), stderr: b => err.push(b) });
        } catch (e) {
            err.push(new TextEncoder().encode(String(e) + '\n'));
            code = 1;
        }
        const r = runs[name] || (runs[name] = { n: 0, ms: 0 });
        r.n += 1; r.ms += performance.now() - t;
        return { code, stdout: cat(out), stderr: cat(err) };
    };
    // the pooled calls (pool.mjs): handed over by the shim (defer), their results kept for the next pass (memo)
    const { makePool } = await import(new URL('pool.mjs', site).href);
    const pooled = Object.entries(recipe.tools || {}).filter(([, t]) => t.pool).map(([n]) => n);
    const cpus = (globalThis.navigator && navigator.hardwareConcurrency) || 2;
    const text = async name => new TextDecoder().decode(await read(name));
    const pool = makePool({ size: Math.max(0, Math.min(8, workers === undefined ? cpus - 1 : workers)),
                            modules: Object.fromEntries(pooled.map(n => [n, modules[n]])), runWasi,
                            code: pooled.length ? { pool: await text('pool.mjs'), wasi: await text('wasi.mjs') } : null });
    const memo = new Map(), pending = new Map();
    const defer = (key, name, args, cwd, files, paths, mkdirs) => {
        const j = { key, name, cwd, args: args.toJs(), files: files.toJs(), argpaths: paths.toJs(), mkdirs: mkdirs.toJs(),
                    dirs: [TREE, '/tmp'] };
        for (const x of [args, files, paths, mkdirs]) x.destroy();
        if (!pending.has(key)) pending.set(key, j);
    };
    py.registerJsModule('rdb_bridge', { tool, names: Object.keys(modules), pooled, memo: key => memo.get(key), defer });
    py.FS.mkdirTree(PYLIB);
    py.FS.writeFile(PYLIB + '/rdb_shim.py', await read('rdb_shim.py'));
    py.runPython(`import sys; sys.path.insert(0, '${PYLIB}')`);
    const treeZip = await read('tree.zip');
    if (globalThis.fetch !== fetch0) globalThis.fetch = fetch0;
    // the kept work (keep, above): its store, and the site's part of its key
    const persist = recipe.persist || [];
    const kept = !persist.length ? null : keep === undefined ? await keptStore(site) : keep;
    const siteKey = kept ? await sha('SHA-256', manBytes || cat([new TextEncoder().encode(JSON.stringify(recipe)), treeZip])) : '';
    const ready = performance.now() - t0;

    async function build(inputs, { keep: useKeep = true } = {}) {
        const times = { ready };
        memo.clear();                       // (a build's pooled calls run anew: only the kept work carries over)
        runs = {};
        let t = performance.now();
        const lap = name => { const n = performance.now(); times[name] = n - t; t = n; };
        step('unpacking the project');
        py.FS.writeFile(WORK + '/tree.zip', treeZip);
        py.runPython(`
import os, shutil, zipfile
shutil.rmtree('${TREE}', ignore_errors=True)
zipfile.ZipFile('${WORK}/tree.zip').extractall('${TREE}')
os.remove('${WORK}/tree.zip')
import rdb_bridge, rdb_shim
rdb_shim.install('${TREE}', rdb_bridge.tool, list(rdb_bridge.names), list(rdb_bridge.pooled), rdb_bridge.memo,
                 rdb_bridge.defer)`);
        const ids = [];
        for (const inp of recipe.inputs || []) {
            const f = inputs.find(x => x.slot === inp.name);
            if (!f) { if (inp.optional) continue; return { ok: false, step: 'inputs', code: `no ${inp.name}`, times }; }
            const got = await sha('SHA-1', f.data);
            if (inp.sha1 && got !== inp.sha1) return { ok: false, step: 'inputs', code: `${inp.name}: SHA-1 ${got}`, times };
            ids.push(`${inp.name} ${got}`);
            const p = `${TREE}/${inp.path}`;
            py.FS.mkdirTree(p.slice(0, p.lastIndexOf('/')));
            py.FS.writeFile(p, f.data);
        }
        for (const s of recipe.stubs || []) {         // (files a build checks for: the native tools' paths)
            const p = `${TREE}/${s}`;
            py.FS.mkdirTree(p.slice(0, p.lastIndexOf('/')));
            py.FS.writeFile(p, new Uint8Array());
            py.FS.chmod(p, 0o755);
        }
        lap('unpack');
        // the kept work: put back into the tree (or, with keep: false, dropped)
        const keptInfo = kept ? { from: null, files: 0, bytes: 0, stored: false } : null;
        const key = kept ? await sha('SHA-256', new TextEncoder().encode(`rom-disk-builder kept work 1\n${siteKey}\n${ids.join('\n')}\n`)) : '';
        let keptSha = null;
        if (kept && !useKeep) {
            try { await kept.clear(); log('(the kept work: not used, and what was kept is gone)'); }
            catch (e) { log(`(the kept work: could not be removed: ${e})`); }
        } else if (kept) {
            let data = null;
            try { data = await kept.get(key); } catch (e) { log(`(the kept work: could not be read: ${e})`); }
            if (data) {
                py.FS.writeFile(WORK + '/kept.zip', data);
                py.globals.set('rdb_keep', py.toPy(persist));
                const n = py.runPython(`rdb_shim.keep_unpack('${WORK}/kept.zip', '${TREE}', rdb_keep)`);
                py.globals.delete('rdb_keep');
                py.FS.unlink(WORK + '/kept.zip');
                keptSha = await sha('SHA-1', data);
                Object.assign(keptInfo, { from: 'storage', files: n, bytes: data.length });
                log(`(the kept work: ${n} files, ${(data.length / 1048576).toFixed(1)} MB, from this browser's storage)`);
            }
            lap('kept');
        }
        const total = recipe.steps.reduce((n, s) => n + (s.weight || 1), 0);
        let done = 0;
        const calls = {}, pools = {};
        pending.clear();
        for (const s of recipe.steps) {
            const label = `${s.group ? s.group + ': ' : ''}${s.name}`;
            step(label, { done, total });
            cur = { label, done, total, weight: s.weight || 1, calls: s.calls || 0, n: 0, last: performance.now() };
            done += s.weight || 1;
            let code;
            for (let pass = 1; ; pass++) {
                py.globals.set('rdb_args', py.toPy([`${TREE}/${s.argv[0]}`, ...s.argv.slice(1)]));
                code = py.runPython(`rdb_shim.run_step(rdb_args, cwd='${TREE}')`);
                py.globals.delete('rdb_args');
                if (code !== 'defer') break;
                const batch = [...pending.values()];
                pending.clear();
                if (!batch.length || pass > 8) { code = `its pooled tool calls did not settle (${pass} passes)`; break; }
                const p = pools[s.name] || (pools[s.name] = { passes: 0, calls: 0, ms: 0 }), tp = performance.now();
                log(`(${label}: ${batch.length} tool calls in ${pool.size || 'no'} workers, then the step again)`);
                await pool.run(batch, r => {
                    memo.set(r.key, r);
                    const x = runs[r.name] || (runs[r.name] = { n: 0, ms: 0 });
                    x.n += 1; x.ms += r.ms;
                    tick();
                });
                p.passes = pass; p.calls += batch.length; p.ms += performance.now() - tp;
            }
            calls[s.name] = cur.n;
            cur = null;
            lap(s.name);
            if (code) return { ok: false, step: s.name, code, times };
        }
        times.tools = runs;
        times.calls = calls;
        times.pools = pools;
        const outputs = [];
        for (const o of recipe.outputs || []) {
            const p = `${TREE}/${o.path}`;
            if (!py.FS.analyzePath(p).exists) return { ok: false, step: 'outputs', code: `no ${o.path}`, times };
            const data = py.FS.readFile(p);
            outputs.push({ name: o.name || o.path.split('/').pop(), data, sha1: await sha('SHA-1', data), expected: o.sha1 || null });
        }
        memo.clear();
        // the kept work: stored only after a build whose every output has the recipe's SHA-1 (where it gives one)
        if (kept && useKeep) {
            if (outputs.every(o => !o.expected || o.expected === o.sha1)) {
                py.globals.set('rdb_keep', py.toPy(persist));
                const n = py.runPython(`rdb_shim.keep_pack('${WORK}/kept.zip', '${TREE}', rdb_keep)`);
                py.globals.delete('rdb_keep');
                const data = py.FS.readFile(WORK + '/kept.zip');
                py.FS.unlink(WORK + '/kept.zip');
                const h = await sha('SHA-1', data);
                if (h === keptSha) {
                    keptInfo.stored = 'unchanged';
                } else {
                    try {
                        await kept.put(key, data);
                        Object.assign(keptInfo, { stored: true, files: n, bytes: data.length });
                        log(`(the kept work: ${n} files, ${(data.length / 1048576).toFixed(1)} MB, kept in this browser's storage for the next build)`);
                    } catch (e) { log(`(the kept work: could not be kept: ${e})`); }
                }
            } else log('(the kept work: not kept, as an output is not the published one)');
            lap('keep');
        }
        return { ok: true, outputs, times, kept: keptInfo, heap: py._module.HEAPU8.length };
    }
    return { build, py, recipe, workers: pool.size, versions: py.runPython('import sys; sys.version.split()[0]') +
             ` (Pyodide), vasm ${vasmc.version || ''} (${vasmc.cached ? 'from this browser\'s storage' : 'compiled here'})` };
}
