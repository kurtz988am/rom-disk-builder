// run_site.mjs - a project's build through its site, in Node, as the page's worker runs it (rom-disk-builder):
//
//   node tests/run_site.mjs SITE DROP OUT [--workers N] [--keep DIR]
//
// SITE: a folder made by site/make_site.py. DROP: a folder of the visitor's files, loose or in zip archives, matched
// to the recipe's inputs by shell/inputs.mjs as the page matches them (its subfolders too). OUT: a new folder: the
// outputs, log.txt (the build's own output), result.json (each output's SHA-1 against the recipe's, the steps'
// seconds and tool calls (a recipe's weights and calls), the tools' calls and seconds, Pyodide's memory at the
// end). --keep DIR: the kept work (the recipe's persist) in DIR, as a browser keeps it between visits (one zip: a
// later run with the same DIR takes it back). vasm is compiled from the site's archive, as on a first visit (no store). The exit code is 0 only when the build ran and every output has the recipe's SHA-1.
// GPL-3.0-or-later (LICENSE).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const wi = process.argv.indexOf('--workers');                  // (--workers N: the pool's size; the default otherwise)
const WORKERS = wi > 1 ? +process.argv.splice(wi, 2)[1] : undefined;
const ki = process.argv.indexOf('--keep');                     // (--keep DIR: the kept work's store)
const KEEP = ki > 1 ? path.resolve(process.argv.splice(ki, 2)[1]) : null;
const zips = () => fs.existsSync(KEEP) ? fs.readdirSync(KEEP).filter(n => n.endsWith('.zip')).map(n => path.join(KEEP, n)) : [];
const keep = KEEP && {
    get: async k => fs.existsSync(path.join(KEEP, k + '.zip')) ? new Uint8Array(fs.readFileSync(path.join(KEEP, k + '.zip'))) : null,
    put: async (k, d) => { for (const f of zips()) fs.rmSync(f); fs.mkdirSync(KEEP, { recursive: true }); fs.writeFileSync(path.join(KEEP, k + '.zip'), d); },
    clear: async () => { for (const f of zips()) fs.rmSync(f); },
};
const [SITE, DROP, OUT] = process.argv.slice(2).map(p => p && path.resolve(p));
if (!OUT) { console.error('usage: node tests/run_site.mjs SITE DROP OUT'); process.exit(2); }
if (fs.existsSync(OUT)) { console.error(`exists ${OUT}`); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });
const t0 = performance.now();
const at = () => ((performance.now() - t0) / 1000).toFixed(0).padStart(5) + ' s';
const logf = path.join(OUT, 'log.txt');
const log = s => fs.appendFileSync(logf, String(s) + '\n');

const recipe = JSON.parse(fs.readFileSync(path.join(SITE, 'recipe.json'), 'utf8'));
const files = [];
const walk = d => { for (const n of fs.readdirSync(d).sort()) {
    const p = path.join(d, n);
    if (fs.statSync(p).isDirectory()) walk(p); else files.push({ name: path.relative(DROP, p), data: new Uint8Array(fs.readFileSync(p)) });
} };
walk(DROP);
const { match } = await import(pathToFileURL(path.join(SITE, 'inputs.mjs')).href);
const m = await match(recipe, files);
const res = { inputs: m.slots.map(s => ({ input: s.input.name, from: s.entry ? s.entry.name + (s.entry.member ? ' : ' + s.entry.member : '') : null,
                                          why: s.entry ? s.entry.why : null })),
              others: m.seen.filter(e => !e.slot).map(e => `${e.name}${e.member ? ' : ' + e.member : ''}: ${e.why}`) };
console.log(`${at()}  ${files.length} files in ${DROP}: ${m.slots.filter(s => s.entry).length} of ${m.slots.length} inputs` +
            (res.others.length ? `, ${res.others.length} others` : ''));
if (!m.complete) {
    console.error('missing: ' + m.slots.filter(s => !s.entry && !s.input.optional).map(s => s.input.name).join(', '));
    process.exit(1);
}
const { createBuilder } = await import(pathToFileURL(path.join(SITE, 'core.mjs')).href);
const pct = p => p && p.total ? `${(100 * p.done / p.total).toFixed(0).padStart(3)}% ` : '     ';
let quiet = 0;                          // (a step's own progress updates: one a minute here)
const show = (s, p) => {
    if (p && p.detail) { if (performance.now() - quiet < 60000) return; quiet = performance.now(); }
    console.log(`${at()}  ${pct(p)}${s}`);
};
const b = await createBuilder({ site: pathToFileURL(SITE + '/').href, log, step: show, store: null, workers: WORKERS, keep: keep || null });
res.versions = b.versions;
res.workers = b.workers;
console.log(`${at()}  ready: ${b.versions}`);
const r = await b.build(m.slots.filter(s => s.entry).map(s => ({ slot: s.input.name, data: s.entry.data })));
const sec = ms => +(ms / 1000).toFixed(1);
res.ok = r.ok;
res.times = Object.fromEntries(Object.entries(r.times).filter(([k]) => !['tools', 'calls', 'pools'].includes(k)).map(([k, v]) => [k, sec(v)]));
res.calls = r.times.calls || {};
res.pools = Object.fromEntries(Object.entries(r.times.pools || {}).map(([k, v]) => [k, { passes: v.passes, calls: v.calls, s: sec(v.ms) }]));
res.tools = Object.fromEntries(Object.entries(r.times.tools || {}).map(([k, v]) => [k, { calls: v.n, s: sec(v.ms) }]));
res.kept = r.kept || null;
res.heap = r.heap;
res.total_s = sec(performance.now() - t0);
let bad = r.ok ? 0 : 1;
if (!r.ok) res.failed = { step: r.step, code: r.code };
res.outputs = (r.outputs || []).map(o => {
    fs.writeFileSync(path.join(OUT, o.name), o.data);
    if (o.sha1 !== o.expected) bad += 1;
    return { name: o.name, bytes: o.data.length, sha1: o.sha1, expected: o.expected, same: o.sha1 === o.expected };
});
fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(res, null, 1) + '\n');
console.log(`${at()}  ${r.ok ? 'built' : `FAILED at ${r.step} (${r.code})`}: ` +
            res.outputs.map(o => `${o.name} ${o.same ? 'identical' : 'DIFFERENT'}`).join(', ') +
            (res.kept ? `; the kept work: ${res.kept.from ? `${res.kept.files} files taken back` : 'none taken'}, ` +
                        `${res.kept.stored === true ? `${res.kept.files} files (${(res.kept.bytes / 1048576).toFixed(1)} MB) kept` : `kept: ${res.kept.stored}`}` : ''));
process.exit(bad ? 1 : 0);
