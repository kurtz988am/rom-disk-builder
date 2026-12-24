// inputs.mjs - the visitor's files matched to the recipe's inputs (rom-disk-builder; docs/recipe.md), the same in
// the page (app.js) and in the tests. Each file, and each member of a zip archive (a file that is not one of the
// inputs itself), is matched by its SHA-1 against the inputs' SHA-1s; an input with no SHA-1 (an optional file of
// the visitor's own) by its name against the input's names (globs, case ignored). Nothing leaves the browser.
//
// match(recipe, files: [{ name, data }]) -> { slots: [{ input, entry }], seen: [entry], complete }
//   entry: { name, member, size, sha1, slot, why, data }: member is the zip member's path (or null), slot the
//   input it fills (or null), why a few words on how it matched or why it did not.
// GPL-3.0-or-later (LICENSE).

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
export const sha1 = async data => hex(await crypto.subtle.digest('SHA-1', data));

const glob = g => new RegExp('^' + g.toLowerCase().replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
const named = (inp, base) => [...(inp.names || []), inp.path.split('/').pop()].some(g => glob(g).test(base));

// a zip archive's members (stored or deflated, read by its central directory), or null if data is not a zip
export async function unzip(data) {
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let end = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 65535); i--) {
        if (dv.getUint32(i, true) === 0x06054b50) { end = i; break; }
    }
    if (end < 0) return null;
    const out = [];
    let p = dv.getUint32(end + 16, true);
    for (let k = dv.getUint16(end + 10, true); k > 0; k--) {
        if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('a zip archive with a broken directory');
        const flags = dv.getUint16(p + 8, true), method = dv.getUint16(p + 10, true);
        const csize = dv.getUint32(p + 20, true), size = dv.getUint32(p + 24, true);
        const nl = dv.getUint16(p + 28, true), off = dv.getUint32(p + 42, true);
        const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
        p += 46 + nl + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
        if (name.endsWith('/')) continue;
        if (flags & 1) { out.push({ name, error: 'encrypted' }); continue; }
        const at = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
        const raw = u8.subarray(at, at + csize);
        let bytes;
        if (method === 0) bytes = raw.slice();
        else if (method === 8) {
            bytes = new Uint8Array(await new Response(new Blob([raw]).stream()
                .pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
        } else { out.push({ name, error: `compression method ${method}, which this page does not read` }); continue; }
        if (bytes.length !== size) { out.push({ name, error: 'its size is not the one its archive gives' }); continue; }
        out.push({ name, data: bytes });
    }
    return out;
}

export async function match(recipe, files) {
    const inputs = recipe.inputs || [];
    const bySha = new Map(inputs.filter(i => i.sha1).map(i => [i.sha1, i]));
    const filled = new Map();
    const seen = [];
    const consider = async (name, member, data) => {
        const h = await sha1(data);
        const base = (member || name).split('/').pop().toLowerCase();
        const e = { name, member, size: data.length, sha1: h, slot: null, why: null, data };
        let inp = bySha.get(h), why = 'its SHA-1';
        if (!inp) { inp = inputs.find(i => !i.sha1 && named(i, base)); why = 'its name'; }
        if (inp && !filled.has(inp.name)) {
            filled.set(inp.name, e);
            Object.assign(e, { slot: inp.name, why });
        } else if (inp) {
            const f = filled.get(inp.name);
            e.why = `the same as ${f.member ? f.member + ' in ' : ''}${f.name}: not needed twice`;
        } else {
            const near = inputs.find(i => i.sha1 && named(i, base));
            e.why = near ? `named as ${near.name}, but its SHA-1 is not the one the build needs (another version?)`
                : 'not a file the build takes';
        }
        seen.push(e);
        return e;
    };
    for (const f of files) {
        const whole = await consider(f.name, null, f.data);
        if (whole.slot || !/\.zip$/i.test(f.name)) continue;
        let members;
        try { members = await unzip(f.data); } catch (err) { whole.why = String(err.message || err); continue; }
        if (!members) { whole.why = 'not a zip archive it can read'; continue; }
        seen.pop();                                 // (the archive itself is not listed: its members are)
        for (const m of members) {
            if (m.data) await consider(f.name, m.name, m.data);
            else seen.push({ name: f.name, member: m.name, size: 0, sha1: null, slot: null, why: m.error, data: null });
        }
    }
    return { slots: inputs.map(i => ({ input: i, entry: filled.get(i.name) || null })), seen,
             complete: inputs.every(i => i.optional || filled.has(i.name)) };
}
