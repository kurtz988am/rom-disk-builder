// (rom-disk-builder: taken over from the prototype of the author's HKM project, re/release/web/vasmc.mjs, 2026-12-24;
// changed since only in cacheStore(): the cache's name, and an older vasm removed from this site's folder only.)
// vasmc.mjs - vasm, compiled in the visitor's browser from its source archive, for the web builder
// (docs/web_builder.md). The site hosts vasm's source archive as it is (its SHA-256 checked here) and a C
// compiler that runs in WebAssembly (clang and lld, YoWASP's build: clang/bundle.js); the browser unpacks the
// archive in memory and compiles it for wasm32-wasip1 by the recipe make_site.py read from the archive's own
// Makefile and make.rules (CPU=m68k SYNTAX=mot) and wrote to vasm.json: its sources in its order, its flags, its
// link flags (no file of the archive edited). The result is kept in the browser's own storage (the Cache API,
// under the site's origin) for the next visit, keyed by the archive's SHA-256, the compiler's version and the
// recipe: a later visit loads it from there and fetches no compiler. Nothing leaves the browser; the site never
// serves a compiled vasm.
//
// getVasm({ site, config, read, log, step, store, compile }) -> { module, bytes, sha256, cached, ms, version }
//   config  the site's vasm.json (make_site.py): archive (path in the site), archive_sha256, version (vasm.c's
//           banner: 1.9d, 2.0g), recipe
//           ({ sources, cflags, ldflags }: the Makefile's, as make_site.py read it), compiler (clang's version),
//           compiler_bytes, wasm_sha256 (the site maker's own compile of it, optional: compared, logged)
//   read    the site reader (rel -> Uint8Array), store: { get(key), put(key, bytes, sha256) } or null (none)
//   compile (archive, { total, recipe, log, step }) -> the compiled bytes: compileVasm in a worker of its own
//           (worker.js), or by default compileVasm here

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
export const sha256 = async data => hex(await crypto.subtle.digest('SHA-256', data));

async function gunzip(data) {
    const s = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(s).arrayBuffer());
}

// a tar (ustar, with pax and GNU long names) into a tree { name: Uint8Array | tree }, its one top folder
// dropped (vasm/ in the official archive, vasm-REV/ in a mirror's)
export function untar(tar) {
    const files = [];
    const text = (o, n) => { let s = ''; for (let i = o; i < o + n && tar[i]; i++) s += String.fromCharCode(tar[i]); return s; };
    let off = 0, longName = null;
    while (off + 512 <= tar.length && tar[off]) {
        const size = parseInt(text(off + 124, 12).trim() || '0', 8);
        const type = String.fromCharCode(tar[off + 156] || 48);
        let name = text(off, 100);
        if (text(off + 257, 5) === 'ustar' && tar[off + 345]) name = text(off + 345, 155) + '/' + name;
        const data = tar.subarray(off + 512, off + 512 + size);
        off += 512 + Math.ceil(size / 512) * 512;
        if (type === 'x') {                     // (pax: a path record, if any, names the next entry)
            const m = new TextDecoder().decode(data).match(/\d+ path=([^\n]*)\n/);
            if (m) longName = m[1];
            continue;
        }
        if (type === 'L') { longName = new TextDecoder().decode(data).replace(/\0.*$/s, ''); continue; }
        if (type === 'g') continue;             // (a pax global header: GitHub's commit id)
        if (longName !== null) { name = longName; longName = null; }
        if (type === '0' || type === '\0' || type === '7') files.push([name, data.slice()]);
    }
    const tree = {};
    for (const [name, data] of files) {
        const parts = name.split('/').filter(p => p && p !== '.');
        if (parts.length < 2 || parts.includes('..')) continue;
        let dir = tree;
        for (const p of parts.slice(1, -1)) dir = (dir[p] ||= {});
        dir[parts[parts.length - 1]] = data;
    }
    return tree;
}

// recipe: vasm.json's ({ sources, cflags, ldflags }); total: the compiler's files' size in bytes (vasm.json's
// compiler_bytes), for the download's progress
export async function compileVasm({ site, archive, recipe, total = 0, log = () => {}, step = () => {} }) {
    const { sources: SOURCES, cflags: COPTS, ldflags: LDFLAGS } = recipe || {};
    if (!SOURCES || !COPTS || !LDFLAGS) throw new Error('vasm.json has no compile recipe (make_site.py too old?)');
    const src = untar(await gunzip(archive));
    for (const s of SOURCES) {
        if (!s.split('/').reduce((d, p) => d && d[p], src)) throw new Error(`vasm's archive has no ${s}`);
    }
    step('compiling vasm: loading the compiler (clang, as WebAssembly)');
    const { runClang } = await import(new URL('clang/bundle.js', site).href);
    let shown = -1;
    const fetchProgress = ({ doneLength }) => {    // (the package's own total counts the resources uncut)
        const mb = Math.floor(doneLength / 1048576);
        if (mb >= shown + 4) {
            shown = mb;
            step(`compiling vasm: loading the compiler, ${mb} MB` + (total ? ` of ${Math.round(total / 1048576)} MB` : ''));
        }
    };
    await runClang(null, {}, { fetchProgress });                    // (fetches clang's files, runs nothing)
    const objs = {};
    let warnings = 0;
    const errs = [];
    const stderr = b => { if (b) { warnings += 1; errs.push(new TextDecoder().decode(b)); } };
    for (const [i, s] of SOURCES.entries()) {
        step(`compiling vasm: ${s} (${i + 1} of ${SOURCES.length})`);
        const o = s.replace(/\//g, '_').replace(/\.c$/, '.o');
        let r;
        try {
            r = await runClang(['clang', '-c', ...COPTS, s, '-o', o], { ...src }, { stderr });
        } catch (e) {
            log(errs.join(''));
            throw new Error(`compiling vasm: ${s} failed (${e.message})`);
        }
        objs[o] = r[o];
    }
    step('compiling vasm: linking');
    let r;
    try {
        r = await runClang(['clang', ...Object.keys(objs), ...LDFLAGS, '-o', 'vasmm68k_mot.wasm'], objs, { stderr });
    } catch (e) {
        log(errs.join(''));
        throw new Error(`linking vasm failed (${e.message})`);
    }
    log(`(clang's warnings on vasm's source: ${errs.join('').split('\n').filter(l => / warning: /.test(l)).length})`);
    return r['vasmm68k_mot.wasm'];
}

export async function getVasm({ site, config, read, log = () => {}, step = () => {}, store = null, compile = null }) {
    const t0 = performance.now();
    const { recipe } = config;
    if (!recipe) throw new Error('vasm.json has no compile recipe (make_site.py too old?)');
    const key = `vasm-${config.archive_sha256.slice(0, 16)}-clang-${config.compiler}-${
        (await sha256(new TextEncoder().encode([...recipe.sources, ...recipe.cflags, ...recipe.ldflags].join(' '))))
            .slice(0, 12)}.wasm`;
    let bytes = null, cached = false;
    if (store) {
        try {
            const got = await store.get(key);
            if (got && (await sha256(got.bytes)) === got.sha256) {
                bytes = got.bytes;
                cached = true;
            }
        } catch (e) {
            log(`(the browser's storage could not be read: ${e.message || e})`);
        }
    }
    if (!bytes) {
        step('compiling vasm from its source (once: the result is kept in this browser)');
        const archive = await read(config.archive);
        const got = await sha256(archive);
        if (got !== config.archive_sha256) throw new Error(`${config.archive}: SHA-256 ${got}, not ${config.archive_sha256}`);
        log(`vasm's source: ${config.archive} (${archive.length.toLocaleString('en')} bytes, SHA-256 ${got}, as the site lists it)`);
        const total = config.compiler_bytes || 0;
        log(`vasm's recipe (${recipe.make || 'its Makefile'}): ${recipe.sources.length} sources, ` +
            `${recipe.cflags.join(' ')}; link ${recipe.ldflags.join(' ')}`);
        bytes = compile ? await compile(archive, { total, recipe, log, step })
            : await compileVasm({ site, archive, recipe, total, log, step });
    }
    const hash = await sha256(bytes);
    if (!cached && store) {
        try {
            await store.put(key, bytes, hash);
        } catch (e) {
            log(`(the compiled vasm could not be kept in this browser: ${e.message || e}; it will be compiled again next time)`);
        }
    }
    const module = await WebAssembly.compile(bytes);
    const ms = performance.now() - t0;
    const ref = config.wasm_sha256 ? (hash === config.wasm_sha256 ? ', the same as the site maker\'s compile'
        : `, NOT the site maker's compile (${config.wasm_sha256})`) : '';
    log(`vasm: ${cached ? 'from this browser\'s storage' : 'compiled here'} in ${(ms / 1000).toFixed(1)} s, ` +
        `${bytes.length.toLocaleString('en')} bytes, SHA-256 ${hash}${ref}`);
    return { module, bytes, sha256: hash, cached, ms, key, version: config.version };
}

// the browser's own storage for the compiled vasm: the Cache API under the site's origin (nothing is sent: a
// cache entry is written and read in the browser). Null where there is none (Node, a private window).
export async function cacheStore(site) {
    if (typeof caches === 'undefined') return null;
    let cache;
    try {
        cache = await caches.open('rom-disk-builder');
    } catch (e) {
        return null;
    }
    const url = key => new URL(`vasm-cache/${key}`, site).href;
    return {
        async get(key) {
            const r = await cache.match(url(key));
            if (!r) return null;
            return { bytes: new Uint8Array(await r.arrayBuffer()), sha256: r.headers.get('x-sha256') };
        },
        async put(key, bytes, hash) {
            // (only this one compiled vasm is kept for this site: an older one, from another archive or compiler,
            // goes; another site's on the same origin stays)
            const mine = new URL('vasm-cache/', site).href;
            for (const req of await cache.keys()) if (req.url.startsWith(mine)) await cache.delete(req);
            await cache.put(url(key), new Response(bytes, { headers: { 'content-type': 'application/wasm',
                                                                         'x-sha256': hash } }));
        },
    };
}
