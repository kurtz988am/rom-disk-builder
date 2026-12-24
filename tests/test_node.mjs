// tests/test_node.mjs: the sample project (tests/sample) built twice, natively (python3 with the native vasm and
// zx0) and through its site in Node (site/make_site.py, then shell/core.mjs as the page's worker runs it: vasm
// compiled from its source archive, Pyodide, zx0.wasm); every output must be byte-equal, and equal to the
// recipe's SHA-1 where it gives one. Out: build/test/ (native/, site/, result.json). Exit 1 on any difference.
// Needs npm ci (pyodide, @yowasp/clang) and, by environment or default (a mugsmash-ami checkout beside this one):
//   RDB_NATIVE_BIN    the native vasmm68k_mot and zx0      (../mugsmash-ami/tools/bin)
//   RDB_ZX0_WASM      zx0.wasm                            (../mugsmash-ami/tools/bin/wasm/zx0.wasm)
//   RDB_VASM_ARCHIVE  vasm 2.0g's source archive          (../mugsmash-ami/tools/src-ext/dl/vasm.tar.gz)
//   RDB_ZX0_LICENSE   ZX0's licence text                  (../mugsmash-ami/tools/src-ext/zx0/LICENSE)
// The web build runs three times with a kept-work store in memory (the recipe's persist, as a browser keeps it between
// visits): the first keeps build/zcache, the second must take it back and not call zx0 for the pack step's 4 parts,
// with the same outputs, the
// third ({ keep: false }) must neither take nor keep it and leave the store empty.
// It also checks the page's matching of the visitor's files (inputs.mjs) on build/test/drop/, which it makes: the
// input inside a zip archive, a file of the input's name but other bytes, a file the build does not take (the
// browser test, tests/test_browser.mjs, gives the page the same folder).
// GPL-3.0-or-later (LICENSE).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const R = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const M = path.resolve(R, '../mugsmash-ami');
const NATIVE = process.env.RDB_NATIVE_BIN || path.join(M, 'tools/bin');
const ZX0W = process.env.RDB_ZX0_WASM || path.join(M, 'tools/bin/wasm/zx0.wasm');
const VA = process.env.RDB_VASM_ARCHIVE || path.join(M, 'tools/src-ext/dl/vasm.tar.gz');
const ZX0L = process.env.RDB_ZX0_LICENSE || path.join(M, 'tools/src-ext/zx0/LICENSE');
const B = path.join(R, 'build/test');
const S = path.join(R, 'tests/sample');
const recipe = JSON.parse(fs.readFileSync(path.join(S, 'recipe.json'), 'utf8'));
const sha1 = d => crypto.createHash('sha1').update(d).digest('hex');
const t = () => performance.now();
fs.rmSync(B, { recursive: true, force: true });
fs.mkdirSync(B, { recursive: true });
const original = Uint8Array.from({ length: 3000 }, (_, i) => (i * 37 + (i >> 5) * 11) & 255);
const res = { input_sha1: sha1(original), times: {} };

// 1. natively: the tree copied, the input placed, the native tools where the build calls them, each step a process
let t0 = t();
const N = path.join(B, 'native');
fs.cpSync(path.join(S, recipe.tree.root), N, { recursive: true });
for (const i of recipe.inputs) { fs.mkdirSync(path.dirname(path.join(N, i.path)), { recursive: true }); fs.writeFileSync(path.join(N, i.path), original); }
fs.mkdirSync(path.join(N, 'tools/bin'), { recursive: true });
for (const p of ['vasmm68k_mot', 'zx0']) fs.symlinkSync(path.join(NATIVE, p), path.join(N, 'tools/bin', p));
for (const s of recipe.steps) execFileSync('python3', s.argv, { cwd: N, stdio: ['ignore', 'pipe', 'inherit'] });
const native = Object.fromEntries(recipe.outputs.map(o => [o.name, sha1(fs.readFileSync(path.join(N, o.path)))]));
res.times.native = t() - t0;

// 2. the site
t0 = t();
const SITE = path.join(B, 'site');
const made = execFileSync('python3', [path.join(R, 'site/make_site.py'), '--project', S, '--recipe', path.join(S, 'recipe.json'),
    '--pyodide', path.join(R, 'node_modules/pyodide'), '--clang', path.join(R, 'node_modules/@yowasp/clang'),
    '--vasm-archive', VA, '--tool', `zx0=${ZX0W}`, '--tool-license', `zx0=${ZX0L}`, '--out', SITE], { encoding: 'utf8' });
res.site = made.trim().split('\n').pop();
res.times.site = t() - t0;

// 3. the web build, in Node: the engine the page's worker runs
t0 = t();
const logs = [];
const { createBuilder } = await import(pathToFileURL(path.join(SITE, 'core.mjs')).href);
const kept = new Map();
const keep = { get: async k => kept.get(k) || null, put: async (k, d) => { kept.clear(); kept.set(k, d); }, clear: async () => kept.clear() };
const b = await createBuilder({ site: pathToFileURL(SITE + '/').href, log: s => logs.push(String(s)),
                                step: s => console.log('  ' + s), store: null, keep });
res.versions = b.versions;
res.times.ready = t() - t0;
const r = await b.build([{ slot: 'original', data: original }]);
res.times.build = r.times;
fs.writeFileSync(path.join(B, 'log.txt'), logs.join('\n') + '\n');
let bad = 0;
if (!r.ok) { bad += 1; res.failed = { step: r.step, code: String(r.code) }; }
res.outputs = (r.outputs || []).map(o => {
    const ok = o.sha1 === native[o.name] && (!o.expected || o.expected === o.sha1);
    bad += !ok;
    return { name: o.name, bytes: o.data.length, web: o.sha1, native: native[o.name], recipe: o.expected, equal: ok };
});
if (r.ok && res.outputs.length !== recipe.outputs.length) bad += 1;
// the kept work: a second build takes it back, a third without it
const zx0 = x => ((x.times.tools || {}).zx0 || { n: 0 }).n;
const same = x => x.ok && x.outputs.length === recipe.outputs.length && x.outputs.every((o, i) => o.sha1 === r.outputs[i].sha1);
const r2 = await b.build([{ slot: 'original', data: original }]);
const r3 = r2.ok ? await b.build([{ slot: 'original', data: original }], { keep: false }) : { ok: false, times: {} };
res.kept = { first: r.kept, second: r2.kept, third: r3.kept, zx0_calls: [r, r2, r3].map(zx0), left: kept.size };
if (!r.kept || r.kept.stored !== true || !same(r2) || r2.kept.from !== 'storage' || zx0(r2) !== zx0(r) - 4 || !same(r3) ||
    r3.kept.from || zx0(r3) !== zx0(r) || kept.size) { bad += 1; res.kept.failed = true; }
fs.writeFileSync(path.join(B, 'log.txt'), logs.join('\n') + '\n');
// 4. the page's matching of the visitor's files (inputs.mjs, as app.js runs it)
const D = path.join(B, 'drop');
fs.mkdirSync(D);
fs.writeFileSync(path.join(B, 'original.dat'), original);
execFileSync('python3', ['-c', 'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:\n' +
    ' z.write(sys.argv[2], "set/original.dat"); z.writestr("readme.txt", "not an input\\n")',
    path.join(D, 'sample.zip'), path.join(B, 'original.dat')]);
fs.writeFileSync(path.join(D, 'original.dat'), original.slice(0, 2999));
fs.writeFileSync(path.join(D, 'notes.txt'), 'not an input either\n');
const { match } = await import(pathToFileURL(path.join(SITE, 'inputs.mjs')).href);
const m = await match(recipe, fs.readdirSync(D).sort().map(n => ({ name: n, data: new Uint8Array(fs.readFileSync(path.join(D, n))) })));
const e = m.slots[0].entry;
res.match = { complete: m.complete, slot: e && `${e.member} in ${e.name}, by ${e.why}`,
              others: m.seen.filter(x => !x.slot).map(x => `${x.member ? x.member + ' in ' : ''}${x.name}: ${x.why}`) };
if (!m.complete || !e || e.member !== 'set/original.dat' || sha1(e.data) !== res.input_sha1 || res.match.others.length !== 3) bad += 1;
res.ok = bad === 0;
fs.writeFileSync(path.join(B, 'result.json'), JSON.stringify(res, null, 1));
console.log(JSON.stringify({ ok: res.ok, outputs: res.outputs, failed: res.failed, versions: res.versions, match: res.match, kept: res.kept,
                             s: Object.fromEntries(Object.entries(res.times).map(([k, v]) => [k, typeof v === 'number' ? +(v / 1000).toFixed(1) : v])) }));
process.exit(res.ok ? 0 : 1);
