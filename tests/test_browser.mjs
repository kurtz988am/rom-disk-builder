// tests/test_browser.mjs: a site's page in a headless browser (Playwright), as a visitor would use it: the site
// served from 127.0.0.1 by this script (which logs every request), the page loaded, the lock tested ("Test the
// lock"), the files of DROP given to the file picker, the inputs' checks read, the build run, every output
// downloaded through its link and its SHA-1 compared with the page's and the recipe's. Fails if any request goes
// anywhere but the local server, or is not a GET, or comes after the page said Ready.
//
// usage: node tests/test_browser.mjs [SITE] [DROP] [--browser chrome|firefox] [--chrome PATH] [--visits N]
//                                    [--firefox PATH] [--offline] [--out DIR] [--watch S] [--workers N] [--url URL]
//   SITE, DROP: build/test/site and build/test/drop by default (tests/test_node.mjs makes both).
//   --visits N: N visits in the same browser profile, each a page load and a build: the first compiles vasm (a
//               fresh profile), the later ones must take it from the browser's storage (the Cache API) and fetch
//               no compiler and no vasm source; with a recipe's persist, they must also take the kept work back
//               from the browser's storage (the first visit keeps it).
//   --offline:  the browser is taken offline once the page says Ready (as the page tells visitors to check it).
//   --watch S:  every S seconds from the page load to the build's end, the status line and the progress bar,
//               printed when they change (what a visitor sees while the page loads and builds).
//   --url URL:  the site as published at URL (e.g. on GitHub Pages) instead of served from SITE: SITE's files (not
//               its dot files) are first fetched from URL and compared by SHA-1; no server is started, and "served"
//               counts the responses from URL as the browser got them (the sizes their Content-Length).
// Chrome: the installed Google Chrome (no browser download). Firefox: Playwright's own build of it (npx playwright-core
// install firefox; PLAYWRIGHT_BROWSERS_PATH says where), or the one --firefox names.
// After the HKM project's re/release/web/test_browser.mjs. GPL-3.0-or-later (LICENSE).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const R = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, dflt = null) => { const i = args.indexOf(name); if (i < 0) return dflt; const v = args[i + 1]; args.splice(i, 2); return v; };
const flag = name => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
const chrome = opt('--chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const which = opt('--browser', 'chrome');
const firefox = opt('--firefox');
const visits = Number(opt('--visits', '1'));
const outDir = opt('--out');
const offline = flag('--offline');
const watch = Number(opt('--watch', '0'));
const liveUrl = opt('--url');
const workers = opt('--workers', '');                  // (the page's ?workers=N: the pool's size)
const siteDir = path.resolve(args[0] || path.join(R, 'build/test/site'));
const dropDir = path.resolve(args[1] || path.join(R, 'build/test/drop'));
const pw = createRequire(import.meta.url)('playwright-core');
const recipe = JSON.parse(fs.readFileSync(path.join(siteDir, 'recipe.json'), 'utf8'));
const sha1 = d => crypto.createHash('sha1').update(d).digest('hex');

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
                '.wasm': 'application/wasm', '.json': 'application/json', '.zip': 'application/zip', '.py': 'text/plain',
                '.txt': 'text/plain', '.whl': 'application/zip', '.svg': 'image/svg+xml', '.gz': 'application/gzip',
                '.tar': 'application/x-tar' };
const served = [];
let servedBytes = 0;
const server = liveUrl ? null : http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const file = path.join(siteDir, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    served.push(`${req.method} ${url.pathname}`);
    if (req.method !== 'GET' || !file.startsWith(siteDir + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        served[served.length - 1] += req.method === 'GET' ? ' (404)' : ' (405)';
        res.writeHead(req.method === 'GET' ? 404 : 405);
        return res.end();
    }
    const data = fs.readFileSync(file);
    servedBytes += data.length;
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
});
if (server) await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = liveUrl ? liveUrl.replace(/\/+$/, '') : `http://127.0.0.1:${server.address().port}`;

const browser = which === 'firefox' ? await pw.firefox.launch({ headless: true, ...(firefox ? { executablePath: firefox } : {}) })
    : await pw.chromium.launch({ executablePath: chrome, headless: true });
console.log(`${which} ${browser.version()}, the site ${siteDir}, the files ${dropDir}`);
const context = await browser.newContext({ acceptDownloads: true });
const requests = [];
context.on('request', r => requests.push(`${r.method()} ${r.url()}`));
if (liveUrl) context.on('response', resp => {
    if (!resp.url().startsWith(origin + '/')) return;
    served.push(`${resp.request().method()} ${new URL(resp.url()).pathname}${resp.status() >= 400 ? ` (${resp.status()})` : ''}`);
    servedBytes += Number(resp.headers()['content-length'] || 0);
});
const page = await context.newPage();
const consoleErrors = [];
page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', e => consoleErrors.push(String(e)));
const t0 = Date.now();
const s = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;
let bad = 0;
const fail = text => { console.log(`  FAILED: ${text}`); bad += 1; };
const afterReady = [];
if (liveUrl) {
    const walk = d => fs.readdirSync(d, { withFileTypes: true }).filter(e => !e.name.startsWith('.'))
        .flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
    let same = 0, all = 0;
    for (const f of walk(siteDir)) {
        const rel = path.relative(siteDir, f).split(path.sep).join('/');
        const r = await fetch(`${origin}/${rel}`, { cache: 'no-store' });
        const h = r.ok ? sha1(Buffer.from(await r.arrayBuffer())) : `HTTP ${r.status}`;
        all += 1;
        if (h === sha1(fs.readFileSync(f))) same += 1; else fail(`the published ${rel}: ${h}, not the folder's`);
    }
    console.log(`[${s()}] the published site: ${same} of the folder's ${all} files identical`);
}
let watching = null;
const startWatch = () => {
    if (!watch) return;
    let last = '';
    watching = setInterval(async () => {
        try {
            const [t, b] = await page.evaluate(() => [document.getElementById('status').textContent,
                                                      document.getElementById('bar').hidden ? null : document.getElementById('bar').value]);
            const line = `${b === null ? '' : `[bar ${(100 * b).toFixed(0)} %] `}${t}`;
            if (line !== last) { console.log(`  watch [${s()}] ${line}`); last = line; }
        } catch { }
    }, watch * 1000);
};
for (let visit = 1; visit <= visits; visit++) {
    const v0 = Date.now(), served0 = served.length, bytes0 = servedBytes;
    if (offline && visit > 1) await context.setOffline(false);
    await page.goto(origin + '/index.html' + (workers ? `?workers=${workers}` : ''));
    startWatch();
    try {
        await page.waitForFunction(() => /^Ready|failed|could not|stopped/.test(document.getElementById('status').textContent),
                                   null, { timeout: Number(process.env.RDB_READY_S || 600) * 1000 });
    } catch (e) {
        console.log(`not Ready: ${e.message.split('\n')[0]}\n  status: ${await page.textContent('#status')}\n  log: ` +
                    (await page.textContent('#log')).split('\n').slice(-12).join('\n  log: ') +
                    `\n  console errors: ${consoleErrors.join('; ')}`);
        process.exit(1);
    }
    const st = await page.textContent('#status');
    console.log(`== visit ${visit}: "${await page.title()}"\n[${s()}] ${st} (${((Date.now() - v0) / 1000).toFixed(1)} s from the page load)`);
    if (!st.startsWith('Ready')) { console.log(await page.textContent('#log')); process.exit(1); }
    const shown = await page.$$eval('#about-links a', as => as.map(e => [e.textContent, e.getAttribute('href')]));
    const want = ((recipe.about || {}).links || []).map(l => [l.text, l.url]);
    if (JSON.stringify(shown) !== JSON.stringify(want)) {
        console.log(`the about's links shown: ${JSON.stringify(shown)}, the recipe's: ${JSON.stringify(want)}`);
        process.exit(1);
    }
    if (visit === 1 && want.length) console.log(`  the about's ${want.length} link(s) shown`);
    const readyServed = served.slice(served0);
    const vlog = (await page.textContent('#log')).split('\n');
    for (const l of vlog.filter(x => /^vasm: |^vasm's source|clang's warnings|storage/.test(x))) console.log(`  log: ${l}`);
    console.log(`  before Ready: ${readyServed.length} requests, ${((servedBytes - bytes0) / 1048576).toFixed(1)} MiB; ` +
                `the compiler's files: ${readyServed.filter(r => r.includes('/clang/')).length}, ` +
                `vasm's source: ${readyServed.filter(r => r.includes('/vasm/')).length}`);
    const cachedVasm = vlog.some(l => l.startsWith('vasm: from this browser'));
    if (visit > 1 && (!cachedVasm || readyServed.some(r => r.includes('/clang/') || r.includes('/vasm/'))))
        fail('a later visit: vasm not from the browser\'s storage, or the compiler fetched');
    if (visit === 1 && cachedVasm) console.log('  (vasm came from the browser\'s storage on a first visit: not a fresh profile)');
    const readyIndex = served.length;
    if (offline) { await context.setOffline(true); console.log(`[${s()}] the browser is offline from here on`); }
    if (visit === 1) {
        await page.click('#probe');
        await page.waitForFunction(() => !/^trying|should refuse/.test(document.getElementById('probe-result').textContent), null, { timeout: 30000 });
        const probe = await page.textContent('#probe-result');
        console.log(`[${s()}] Test the lock: ${probe}`);
        if (!probe.startsWith('blocked by the page\'s security policy')) fail('the lock did not refuse the request to another site');
    }
    const files = fs.readdirSync(dropDir).sort().map(n => path.join(dropDir, n)).filter(p => fs.statSync(p).isFile());
    await page.setInputFiles('#picker', files);
    await page.waitForFunction(() => /found/.test(document.getElementById('count').textContent), null, { timeout: 60000 });
    console.log(`[${s()}] ${files.length} files given: ${await page.textContent('#count')}`);
    const rows = await page.$$eval('#inputs tr', trs => trs.map(tr => [tr.dataset.slot, tr.dataset.state, tr.lastChild.textContent]));
    for (const [slot, state, text] of rows) console.log(`  input ${slot}: ${state} (${text})`);
    for (const o of await page.$$eval('#others li', lis => lis.map(li => li.textContent))) console.log(`  other: ${o}`);
    const missing = recipe.inputs.filter(i => !i.optional && !rows.some(([slot, state]) => slot === i.name && state === 'ok'));
    if (missing.length) { fail(`inputs not found: ${missing.map(i => i.name).join(', ')}`); break; }
    const b0 = Date.now();
    await page.click('#build');
    await page.waitForFunction(() => !document.getElementById('results').hidden || document.getElementById('status').className === 'bad',
                               null, { timeout: 3600000, polling: 1000 });
    if (watching) { clearInterval(watching); watching = null; }
    console.log(`[${s()}] ${await page.textContent('#status')} (${((Date.now() - b0) / 1000).toFixed(1)} s from the click)`);
    const blog = (await page.textContent('#log')).split('\n');
    for (const l of blog.filter(x => /^\(the kept work|tool calls in /.test(x))) console.log(`  log: ${l}`);
    if ((recipe.persist || []).length) {
        const back = blog.some(l => /^\(the kept work: .*from this browser's storage\)$/.test(l));
        if (visit > 1 && !back) fail('a later visit: the kept work not taken back from the browser\'s storage');
        if (visit === 1 && back) console.log('  (the kept work came from the browser\'s storage on a first visit: not a fresh profile)');
    }
    const got = await page.$$eval('#outputs li', lis => lis.map(li => [li.querySelector('a').textContent, li.dataset.sha1, li.dataset.expected]));
    if (got.length !== recipe.outputs.length) fail(`${got.length} outputs listed, the recipe has ${recipe.outputs.length}`);
    for (let i = 0; i < got.length; i++) {
        const [name, listed, expected] = got[i];
        const want = recipe.outputs[i].sha1;
        const [dl] = await Promise.all([page.waitForEvent('download'), page.click(`#outputs li a >> nth=${i}`)]);
        const h = sha1(fs.readFileSync(await dl.path()));
        const ok = h === listed && (!want || (want === h && expected === want));
        console.log(`  ${name.padEnd(20)} ${h}  ${!want ? '(no recipe SHA-1)' : want === h ? 'identical to the recipe\'s' : 'DIFFERENT from the recipe\'s'}` +
                    `${h === listed ? '' : ', NOT as the page lists it'} (${dl.suggestedFilename()}, ${dl.url().slice(0, 30)}...)`);
        if (!ok) bad += 1;
        if (outDir) { fs.mkdirSync(outDir, { recursive: true }); fs.copyFileSync(await dl.path(), path.join(outDir, `v${visit}_${name}`)); }
    }
    afterReady.push(...served.slice(readyIndex).map(r => `visit ${visit}: ${r}`));
}
const foreign = requests.filter(r => !r.split(' ')[1].startsWith(origin + '/') && !r.split(' ')[1].startsWith('blob:'));
const notGet = requests.filter(r => !r.startsWith('GET '));
console.log(`requests: ${requests.length} seen by the browser (${foreign.length} not to ${origin}, ${notGet.length} not GET); ` +
            `${liveUrl ? 'from the site' : 'the server'}: ${served.length} in ${visits} visit(s), ${(servedBytes / 1048576).toFixed(1)} MiB, ${afterReady.length} after a Ready`);
for (const r of [...foreign, ...notGet]) console.log(`  ${r}`);
for (const r of afterReady) console.log(`  after Ready: ${r}`);
for (const r of served.filter(x => x.endsWith(')'))) console.log(`  not served: ${r}`);
bad += afterReady.length + foreign.filter(r => !r.includes('csp-probe.invalid')).length + notGet.length;
if (consoleErrors.length) console.log(`console errors:\n  ${consoleErrors.join('\n  ')}`);
const policy = (await page.textContent('#log')).split('\n').filter(l => l.includes('security policy'));
if (policy.length) console.log(`policy reports in the log:\n  ${policy.join('\n  ')}`);
await browser.close();
if (server) server.close();
console.log(bad ? `FAILED (${bad})` : 'ok');
process.exit(bad ? 1 : 0);
