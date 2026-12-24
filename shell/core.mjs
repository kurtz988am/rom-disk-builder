// core.mjs - the builder's engine (rom-disk-builder; docs/recipe.md), the same in the page's Web Worker and in the
// Node test (tests/test_node.mjs). It reads everything from the site's own folder (SITE: its base URL, http(s): or
// file:): the recipe (recipe.json), vasm compiled here from its source archive (vasmc.mjs: on the first visit, then
// from the browser's own storage), Pyodide (CPython on WebAssembly) and the packages the recipe names, the recipe's
// WebAssembly tools (tools/NAME.wasm), the project's files (tree.zip). vasm and the tools run through a small WASI
// (wasi.mjs) on Pyodide's own file system; the project's Python build runs in Pyodide, unchanged: what it starts as
// a process runs in the same interpreter (rdb_shim.py).
//
// createBuilder({ site, log, step, store, compile }) -> { build, py, recipe, versions }
//   build(inputs) writes each input file (inputs: [{ slot, data }]: a recipe input's name and the file's bytes)
//   where the recipe puts it, runs the recipe's steps in order and returns { ok, outputs: [{ name, data, sha1,
//   expected }], times } (or { ok: false, step, code, times }); step(text, { done, total }) before each step, done and
//   total the steps' weights. Nothing here opens a connection but to SITE.
// GPL-3.0-or-later (LICENSE). After the prototype of the author's HKM project (re/release/web/core.mjs).

const WORK = '/work';
const TREE = '/work/tree';
const PYLIB = '/work/pylib';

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

export async function createBuilder({ site, log = () => {}, step = () => {}, store = undefined, compile = undefined }) {
    const t0 = performance.now();
    const read = await reader(site);
    const recipe = JSON.parse(new TextDecoder().decode(await read('recipe.json')));
    const { getVasm, cacheStore } = await import(new URL('vasmc.mjs', site).href);
    const { runWasi } = await import(new URL('wasi.mjs', site).href);
    // vasm first, before Python is loaded (its compiler needs some 550 MB for itself on a first visit)
    const vasmc = await getVasm({ site, config: JSON.parse(new TextDecoder().decode(await read('vasm.json'))), read,
                                  log, step, store: store === undefined ? await cacheStore(site) : store, compile });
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
    // files: the working folder preopened as ".", the tree under its own name (absolute paths resolve there)
    const runs = {};
    const tool = (name, argvPy, cwd) => {
        const argv = argvPy.toJs();
        argvPy.destroy();
        const out = [], err = [], t = performance.now();
        let code;
        try {
            code = runWasi(modules[name], { FS: py.FS, args: [name, ...argv], cwd, dirs: [TREE],
                                            stdout: b => out.push(b), stderr: b => err.push(b) });
        } catch (e) {
            err.push(new TextEncoder().encode(String(e) + '\n'));
            code = 1;
        }
        const r = runs[name] || (runs[name] = { n: 0, ms: 0 });
        r.n += 1; r.ms += performance.now() - t;
        return { code, stdout: cat(out), stderr: cat(err) };
    };
    py.registerJsModule('rdb_bridge', { tool, names: Object.keys(modules) });
    py.FS.mkdirTree(PYLIB);
    py.FS.writeFile(PYLIB + '/rdb_shim.py', await read('rdb_shim.py'));
    py.runPython(`import sys; sys.path.insert(0, '${PYLIB}')`);
    const treeZip = await read('tree.zip');
    const ready = performance.now() - t0;

    async function build(inputs) {
        const times = { ready };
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
rdb_shim.install('${TREE}', rdb_bridge.tool, list(rdb_bridge.names))`);
        for (const inp of recipe.inputs || []) {
            const f = inputs.find(x => x.slot === inp.name);
            if (!f) { if (inp.optional) continue; return { ok: false, step: 'inputs', code: `no ${inp.name}`, times }; }
            const got = await sha('SHA-1', f.data);
            if (inp.sha1 && got !== inp.sha1) return { ok: false, step: 'inputs', code: `${inp.name}: SHA-1 ${got}`, times };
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
        const total = recipe.steps.reduce((n, s) => n + (s.weight || 1), 0);
        let done = 0;
        for (const s of recipe.steps) {
            step(`${s.group ? s.group + ': ' : ''}${s.name}`, { done, total });
            done += s.weight || 1;
            py.globals.set('rdb_args', py.toPy([`${TREE}/${s.argv[0]}`, ...s.argv.slice(1)]));
            const code = py.runPython(`rdb_shim.run_script(rdb_args, cwd='${TREE}')`);
            py.globals.delete('rdb_args');
            lap(s.name);
            if (code) return { ok: false, step: s.name, code, times };
        }
        times.tools = runs;
        const outputs = [];
        for (const o of recipe.outputs || []) {
            const p = `${TREE}/${o.path}`;
            if (!py.FS.analyzePath(p).exists) return { ok: false, step: 'outputs', code: `no ${o.path}`, times };
            const data = py.FS.readFile(p);
            outputs.push({ name: o.name || o.path.split('/').pop(), data, sha1: await sha('SHA-1', data), expected: o.sha1 || null });
        }
        return { ok: true, outputs, times, heap: py._module.HEAPU8.length };
    }
    return { build, py, recipe, versions: py.runPython('import sys; sys.version.split()[0]') +
             ` (Pyodide), vasm ${vasmc.version || ''} (${vasmc.cached ? 'from this browser\'s storage' : 'compiled here'})` };
}
