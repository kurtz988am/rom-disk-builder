// worker.js - the page's Web Worker (rom-disk-builder). app.js starts it from a blob: URL made of this file's text,
// so that it runs under the page's own Content-Security-Policy (a worker from a blob: URL inherits its creator's
// policy; one from a URL would have its server's headers, and static hosts often send none): no connection but to
// the page's own site. It loads core.mjs from the site (the URL app.js gives), then builds with the files the page
// read: nothing it is given leaves the browser.
//
// On a first visit vasm is compiled from its source (vasmc.mjs) in a worker of this worker's own, also from a blob:
// URL (the same policy), which is ended once vasm is made: the compiler's memory (some 550 MB while it runs) goes
// back before Python is loaded.
// GPL-3.0-or-later (LICENSE). After the HKM project's prototype (re/release/web/worker.js).
let builder = null;
let violations = [];

self.addEventListener('securitypolicyviolation', e => {
    violations.push(`${e.violatedDirective || e.effectiveDirective} refused ${e.blockedURI}`);
    postMessage({ type: 'violation', text: violations[violations.length - 1] });
});

async function probe() {
    // the lock's own check: a request to another site (a name that cannot exist), which the policy refuses before
    // the browser looks it up
    violations = [];
    let outcome;
    try {
        await fetch('https://csp-probe.invalid/', { mode: 'no-cors', cache: 'no-store' });
        outcome = 'went out';
    } catch (e) {
        outcome = `failed (${e.message})`;
    }
    await new Promise(r => setTimeout(r, 200));
    return violations.length ? `blocked by the page's security policy: ${violations.join('; ')}`
        : `NOT blocked by the policy: the request ${outcome}`;
}

function compileInWorker(site) {
    return (archive, { total, recipe, log, step }) => new Promise((resolve, reject) => {
        // (vasmc.mjs by a dynamic import: a static one in a module worker is fetched as a worker script, which the
        // policy's worker-src blob: refuses; import() is a script, which script-src 'self' allows)
        const src = `self.onmessage = async ({ data }) => {
    try {
        const { compileVasm } = await import(${JSON.stringify(new URL('vasmc.mjs', site).href)});
        const wasm = await compileVasm({ site: data.site, archive: data.archive, recipe: data.recipe, total: data.total,
                                         log: line => postMessage({ type: 'log', line }),
                                         step: text => postMessage({ type: 'step', text }) });
        postMessage({ type: 'done', wasm }, [wasm.buffer]);
    } catch (e) {
        postMessage({ type: 'error', text: String((e && e.stack) || e) });
    }
};`;
        const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        const w = new Worker(url, { type: 'module' });
        const end = () => { w.terminate(); URL.revokeObjectURL(url); };
        w.onmessage = ({ data: m }) => {
            if (m.type === 'log') log(m.line);
            else if (m.type === 'step') step(m.text);
            else if (m.type === 'done') { end(); resolve(m.wasm); }
            else if (m.type === 'error') { end(); reject(new Error(m.text)); }
        };
        w.onerror = e => { end(); reject(new Error(`the compiler's worker stopped: ${e.message || 'it could not start'}`)); };
        w.postMessage({ site, archive, recipe, total }, [archive.buffer]);
    });
}

self.onmessage = async ({ data }) => {
    try {
        if (data.type === 'init') {
            const { createBuilder } = await import(new URL('core.mjs', data.site).href);
            builder = await createBuilder({
                site: data.site,
                log: line => postMessage({ type: 'log', line: String(line) }),
                step: (text, progress) => postMessage({ type: 'step', text, progress: progress || null }),
                compile: compileInWorker(data.site),
                workers: data.workers,
            });
            postMessage({ type: 'ready', versions: builder.versions });
        } else if (data.type === 'build') {
            const t0 = performance.now();
            const r = await builder.build(data.inputs, { keep: data.keep !== false });
            r.total = performance.now() - t0;
            postMessage({ type: 'done', result: r }, (r.outputs || []).map(o => o.data.buffer));
        } else if (data.type === 'probe') {
            postMessage({ type: 'probe', text: await probe() });
        }
    } catch (e) {
        postMessage({ type: 'error', text: String((e && e.stack) || e) });
    }
};
