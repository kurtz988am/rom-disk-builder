// app.js - the page (rom-disk-builder; docs/recipe.md): shows the recipe's inputs, takes the visitor's files with a
// file picker or by drag and drop, checks them in the browser (inputs.mjs: by SHA-1, zip archives opened), hands
// the matched ones to the worker, shows the build's progress from the steps' weights and offers the outputs as
// downloads (Blob URLs: made and kept in this browser) with their SHA-1s against the recipe's. No request leaves
// for anywhere but this site.
// GPL-3.0-or-later (LICENSE). After the HKM project's prototype (re/release/web/app.js).
import { match } from './inputs.mjs';

const $ = id => document.getElementById(id);
const site = new URL('.', location.href).href;
const picked = new Map();          // name -> File
let recipe = null;
let matched = null;
let matching = Promise.resolve();
let worker = null;
let ready = false;
let busy = false;
let started = 0;
const urls = [];

function status(text, cls = '') {
    $('status').textContent = text;
    $('status').className = cls;
}

function log(line) {
    const el = $('log');
    el.textContent += line + '\n';
    if (el.textContent.length > 400000) el.textContent = el.textContent.slice(-300000);
    el.scrollTop = el.scrollHeight;
}

const seconds = ms => `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`;
const where = e => `${e.member ? e.member + ' in ' : ''}${e.name}`;
const cell = (tr, text, cls = '') => { const td = document.createElement('td'); td.textContent = text; td.className = cls; tr.appendChild(td); };

function canBuild() {
    $('build').disabled = !ready || busy || !(matched && matched.complete);
}

function showInputs() {
    const tb = $('inputs');
    tb.textContent = '';
    let found = 0;
    for (const inp of recipe.inputs || []) {
        const e = matched && matched.slots.find(s => s.input.name === inp.name).entry;
        const tr = document.createElement('tr');
        tr.dataset.slot = inp.name;
        tr.dataset.state = e ? 'ok' : 'missing';
        cell(tr, inp.what || inp.name);
        cell(tr, inp.path.split('/').pop() + (inp.optional ? ' (optional)' : ''), 'mono');
        if (e) found += 1;
        cell(tr, e ? `yes: ${where(e)} (by ${e.why.replace('its ', '')})` : inp.optional ? 'not given' : 'not yet',
             e ? 'good' : inp.optional ? '' : 'bad');
        tb.appendChild(tr);
    }
    const n = (recipe.inputs || []).length;
    $('count').textContent = `${found} of ${n} found` + (matched && matched.complete ? ': all the build needs.' : '.');
    const others = matched ? matched.seen.filter(e => !e.slot) : [];
    $('others-head').hidden = others.length === 0;
    $('others').textContent = '';
    for (const e of others) {
        const li = document.createElement('li');
        li.textContent = `${where(e)}: ${e.why}`;
        $('others').appendChild(li);
    }
    canBuild();
}

function showPicked() {
    const ul = $('files');
    ul.textContent = '';
    for (const f of picked.values()) {
        const li = document.createElement('li');
        li.textContent = `${f.name} (${f.size.toLocaleString('en')} bytes) `;
        const rm = document.createElement('button');
        rm.textContent = 'remove';
        rm.className = 'small';
        rm.onclick = () => { picked.delete(f.name); recheck(); };
        li.appendChild(rm);
        ul.appendChild(li);
    }
}

function recheck() {
    showPicked();
    matching = matching.then(async () => {
        $('count').textContent = 'checking your files ...';
        const files = [];
        for (const f of picked.values()) files.push({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) });
        matched = await match(recipe, files);
        showInputs();
    }).catch(e => { $('count').textContent = `checking your files failed: ${e}`; });
}

function add(files) {
    for (const f of files) picked.set(f.name, f);
    recheck();
}

function startWorker() {
    status('Loading the builder (from this site only) ...');
    fetch('worker.js').then(r => r.text()).then(src => {
        // (from a blob: URL: the worker then runs under this page's Content-Security-Policy, see worker.js)
        const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        worker = new Worker(url, { type: 'module' });
        worker.onmessage = onMessage;
        worker.onerror = e => { status(`The builder stopped: ${e.message}`, 'bad'); };
        const n = new URLSearchParams(location.search).get('workers');      // (tests: ?workers=N)
        worker.postMessage({ type: 'init', site, workers: n === null || n === '' || isNaN(+n) ? undefined : +n });
    }).catch(e => status(`The builder could not load: ${e}`, 'bad'));
}

function onMessage({ data }) {
    if (data.type === 'log') {
        log(data.line);
    } else if (data.type === 'step') {
        const p = data.progress;
        if (!(p && p.detail)) log(`== ${data.text}`);         // (a step's own progress: the status line only)
        if (p && p.total) { $('bar').value = p.done / p.total; $('bar').hidden = false; }
        const pc = p && p.total ? `${Math.round(100 * p.done / p.total)} %` : '';
        // the time left: the steps' weights are their seconds, so the time so far scales them to this machine
        const so = performance.now() - started, left = busy && p && p.total && p.done / p.total > 0.03 ? so * (p.total - p.done) / p.done : null;
        const eta = left === null ? '' : left < 90000 ? `, about ${Math.ceil(left / 1000)} s left` : `, about ${Math.round(left / 60000)} min left`;
        if (busy) status(`Building (${seconds(so)} so far${pc ? ', ' + pc : ''}${eta}): ${data.text} ...`);
        else status(`Loading the builder${p && p.phase === 'compiler' ? ' (its assembler, once)' : ''}: ${data.text}` +
                    `${p && p.phase === 'compiler' && pc ? ` (${pc})` : ''} ...`);
    } else if (data.type === 'ready') {
        ready = true;
        $('bar').hidden = true;
        status(`Ready (${data.versions}). Nothing more will be loaded: you may go offline now.`, 'good');
        $('probe').disabled = false;
        canBuild();
    } else if (data.type === 'probe') {
        $('probe-result').textContent = data.text;
    } else if (data.type === 'violation') {
        log(`(security policy: ${data.text})`);
    } else if (data.type === 'done') {
        busy = false;
        showResult(data.result);
        canBuild();
    } else if (data.type === 'error') {
        busy = false;
        status('The builder failed: see the log.', 'bad');
        log(data.text);
        canBuild();
    }
}

function showResult(r) {
    $('bar').hidden = true;
    if (!r.ok) {
        status(`The build stopped at its step ${r.step} (${r.code}): the log says why.`, 'bad');
        $('log').parentElement.open = true;
        return;
    }
    const k = r.kept || {};
    status(`Done in ${seconds(r.total)}${k.from ? ', with the work kept from an earlier build' : ''}.`, 'good');
    for (const u of urls.splice(0)) URL.revokeObjectURL(u);
    const ul = $('outputs');
    ul.textContent = '';
    r.outputs.forEach((o, i) => {
        const what = ((recipe.outputs || [])[i] || {}).what;
        const li = document.createElement('li');
        const a = document.createElement('a');
        const url = URL.createObjectURL(new Blob([o.data], { type: 'application/octet-stream' }));
        urls.push(url);
        a.href = url;
        a.download = o.name;
        a.textContent = o.name;
        li.appendChild(a);
        const s = document.createElement('span');
        s.className = 'sha';
        s.textContent = `${what ? ' (' + what + ')' : ''} ${o.data.byteLength.toLocaleString('en')} bytes, SHA-1 ${o.sha1}`;
        li.appendChild(s);
        const m = document.createElement('span');
        if (o.expected) {
            m.textContent = o.expected === o.sha1 ? ' identical to the published one' : ' NOT the published one';
            m.className = o.expected === o.sha1 ? 'good' : 'bad';
        } else {
            m.textContent = ' (no published SHA-1 to compare with)';
        }
        li.appendChild(m);
        li.dataset.sha1 = o.sha1;
        li.dataset.expected = o.expected || '';
        ul.appendChild(li);
    });
    $('results').hidden = false;
}

function build() {
    if (!ready || busy || !matched || !matched.complete) return;
    busy = true;
    canBuild();
    $('results').hidden = true;
    $('log').textContent = '';
    $('bar').value = 0;
    $('bar').hidden = false;
    started = performance.now();
    status('Building ...');
    // (copies: the worker takes its buffers, the page keeps the matched files for another build)
    const inputs = matched.slots.filter(s => s.entry).map(s => ({ slot: s.input.name, data: s.entry.data.slice() }));
    worker.postMessage({ type: 'build', inputs, keep: $('keep').checked }, inputs.map(i => i.data.buffer));
}

async function start() {
    try {
        recipe = await (await fetch('recipe.json')).json();
    } catch (e) {
        status(`The page could not read its recipe: ${e}`, 'bad');
        return;
    }
    const a = recipe.about || {};
    const title = a.title || `${a.name || 'This project'}: build your disk images`;
    document.title = title;
    $('title').textContent = title;
    $('about').textContent = a.text || '';
    const links = $('about-links');                     // (the recipe's about.links: https:// only, make_site.py checks)
    for (const l of a.links || []) {
        if (!/^https:\/\//.test(l.url || '')) continue;
        if (links.childElementCount) links.append(' \u00b7 ');
        const e = document.createElement('a');
        e.href = l.url;
        e.rel = 'noopener noreferrer';
        e.textContent = l.text;
        links.append(e);
    }
    links.hidden = !links.childElementCount;
    $('project-licence').textContent = a.licence ? `The project's own files: ${a.licence}.` : '';
    showInputs();
    $('keep-row').hidden = !(recipe.persist || []).length;
    fetch('vasm.json').then(r => r.json()).then(v => {
        $('vasm-source').href = v.archive;
        if (v.compiler_bytes) $('clang-size').textContent = `, about ${Math.round(v.compiler_bytes / 1048576)} MB`;
    }).catch(() => {});
    startWorker();
}

$('picker').addEventListener('change', e => { add(e.target.files); e.target.value = ''; });
const zone = $('drop');
zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('over'); });
zone.addEventListener('dragleave', () => zone.classList.remove('over'));
zone.addEventListener('drop', e => { e.preventDefault(); zone.classList.remove('over'); add(e.dataTransfer.files); });
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => e.preventDefault());
$('build').addEventListener('click', build);
$('probe').addEventListener('click', () => { $('probe-result').textContent = 'trying ...'; worker.postMessage({ type: 'probe' }); });
document.addEventListener('securitypolicyviolation', e => log(`(security policy: ${e.violatedDirective} refused ${e.blockedURI})`));
start();
