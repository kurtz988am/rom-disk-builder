// (rom-disk-builder: taken over unchanged from the prototype of the author's HKM project, re/release/web/wasi.mjs, 2026-12-24.)
// wasi.mjs - the little of WASI (preview 1) vasm needs, for the web builder (docs/web_builder.md): vasm, compiled
// in the browser by clang for wasm32-wasip1 (vasmc.mjs), reads and writes Pyodide's own file system (an
// Emscripten FS: the release tree, the listings, the binaries) through it. The same code runs in the page's
// worker and in the Node test, so both see the same vasm.
//
// runWasi(module, { FS, args, cwd, dirs, stdout, stderr }) runs the module's _start once, in a fresh instance
// (vasm keeps its state in globals and ends with exit()), and returns its exit code.
//   FS     the Emscripten FS object (pyodide.FS)
//   args   argv, argv[0] included
//   cwd    the working folder: the preopened "." (wasi-libc resolves a relative path against the preopen whose
//          name is its longest prefix; "." is the empty prefix)
//   dirs   absolute folders preopened under their own names (the release tree): the absolute paths the build
//          gives vasm (-o, -L) resolve there
//   stdout, stderr  functions taking each chunk of bytes
// Nothing here opens a connection or touches anything but FS.

const E = { SUCCESS: 0, BADF: 8, INVAL: 28, IO: 29, NOSYS: 52, SPIPE: 70 };
const FILETYPE = { CHAR: 2, DIR: 3, FILE: 4 };
const RIGHT_READ = 1n << 1n, RIGHT_WRITE = 1n << 6n;
const O = { CREAT: 1, DIRECTORY: 2, EXCL: 4, TRUNC: 8 };        // (WASI's oflags)
const FDFLAG_APPEND = 1;

export class Exit {
    constructor(code) { this.code = code; }
}

function normalize(path) {
    const out = [];
    for (const part of path.split('/')) {
        if (part === '' || part === '.') continue;
        if (part === '..') out.pop();
        else out.push(part);
    }
    return '/' + out.join('/');
}

export function runWasi(module, { FS, args, cwd, dirs = [], stdout = () => {}, stderr = () => {} }) {
    const enc = new TextEncoder(), dec = new TextDecoder();
    const fds = new Map([[0, { type: FILETYPE.CHAR }], [1, { type: FILETYPE.CHAR, out: stdout }],
                         [2, { type: FILETYPE.CHAR, out: stderr }]]);
    let next = 3;
    for (const [name, path] of [['.', cwd], ...dirs.map(d => [d, d])])
        fds.set(next++, { type: FILETYPE.DIR, path: normalize(path), preopen: enc.encode(name) });
    const argv = args.map(a => enc.encode(a + '\0'));
    let memory = null;
    const view = () => new DataView(memory.buffer);
    const bytes = () => new Uint8Array(memory.buffer);
    const str = (ptr, len) => dec.decode(bytes().subarray(ptr, ptr + len));
    const errno = e => {
        if (e instanceof Exit) throw e;
        if (e && typeof e.errno === 'number') return e.errno;  // (Emscripten's errno values are WASI's)
        throw e;
    };
    const file = fd => { const f = fds.get(fd); return f && f.stream ? f : null; };
    const iovs = (ptr, n) => {
        const v = view(), out = [];
        for (let i = 0; i < n; i++) out.push([v.getUint32(ptr + 8 * i, true), v.getUint32(ptr + 8 * i + 4, true)]);
        return out;
    };
    const resolve = (dirfd, ptr, len) => {
        const d = fds.get(dirfd);
        if (!d || d.type !== FILETYPE.DIR) return null;
        return normalize(d.path + '/' + str(ptr, len));
    };

    const wasi = {
        args_sizes_get(pc, ps) {
            view().setUint32(pc, argv.length, true);
            view().setUint32(ps, argv.reduce((n, a) => n + a.length, 0), true);
            return E.SUCCESS;
        },
        args_get(pv, pb) {
            for (const a of argv) {
                view().setUint32(pv, pb, true);
                bytes().set(a, pb);
                pv += 4;
                pb += a.length;
            }
            return E.SUCCESS;
        },
        environ_sizes_get(pc, ps) {
            view().setUint32(pc, 0, true);
            view().setUint32(ps, 0, true);
            return E.SUCCESS;
        },
        environ_get() { return E.SUCCESS; },
        fd_prestat_get(fd, p) {
            const f = fds.get(fd);
            if (!f || !f.preopen) return E.BADF;
            view().setUint8(p, 0);
            view().setUint32(p + 4, f.preopen.length, true);
            return E.SUCCESS;
        },
        fd_prestat_dir_name(fd, p, len) {
            const f = fds.get(fd);
            if (!f || !f.preopen) return E.BADF;
            bytes().set(f.preopen.subarray(0, len), p);
            return E.SUCCESS;
        },
        fd_fdstat_get(fd, p) {
            const f = fds.get(fd);
            if (!f) return E.BADF;
            const v = view();
            v.setUint8(p, f.type);
            v.setUint16(p + 2, f.append ? FDFLAG_APPEND : 0, true);
            v.setBigUint64(p + 8, f.type === FILETYPE.CHAR ? RIGHT_READ | RIGHT_WRITE : 0xffffffffffffffffn, true);
            v.setBigUint64(p + 16, f.type === FILETYPE.DIR ? 0xffffffffffffffffn : 0n, true);
            return E.SUCCESS;
        },
        fd_fdstat_set_flags(fd, flags) {
            const f = fds.get(fd);
            if (!f) return E.BADF;
            f.append = !!(flags & FDFLAG_APPEND);
            return E.SUCCESS;
        },
        fd_read(fd, ptr, n, pn) {
            let total = 0;
            if (fd !== 0) {
                const f = file(fd);
                if (!f) return E.BADF;
                try {
                    for (const [buf, len] of iovs(ptr, n)) {
                        const got = FS.read(f.stream, bytes(), buf, len);
                        total += got;
                        if (got < len) break;
                    }
                } catch (e) { return errno(e); }
            }
            view().setUint32(pn, total, true);
            return E.SUCCESS;
        },
        fd_write(fd, ptr, n, pn) {
            const f = fds.get(fd);
            if (!f) return E.BADF;
            let total = 0;
            try {
                for (const [buf, len] of iovs(ptr, n)) {
                    if (f.out) f.out(bytes().slice(buf, buf + len));
                    else if (f.stream) {
                        if (f.append) FS.llseek(f.stream, 0, 2);
                        FS.write(f.stream, bytes(), buf, len);
                    } else return E.BADF;
                    total += len;
                }
            } catch (e) { return errno(e); }
            view().setUint32(pn, total, true);
            return E.SUCCESS;
        },
        fd_seek(fd, offset, whence, p) {
            const f = fds.get(fd);
            if (!f) return E.BADF;
            if (!f.stream) return E.SPIPE;
            try {
                const pos = FS.llseek(f.stream, Number(offset), whence);   // (WASI's whence: SET 0, CUR 1, END 2)
                view().setBigUint64(p, BigInt(pos), true);
            } catch (e) { return errno(e); }
            return E.SUCCESS;
        },
        fd_tell(fd, p) { return wasi.fd_seek(fd, 0n, 1, p); },
        fd_close(fd) {
            const f = fds.get(fd);
            if (!f) return E.BADF;
            fds.delete(fd);
            if (f.stream) {
                try { FS.close(f.stream); } catch (e) { return errno(e); }
            }
            return E.SUCCESS;
        },
        fd_sync() { return E.SUCCESS; },
        fd_datasync() { return E.SUCCESS; },
        path_open(dirfd, _dirflags, ptr, len, oflags, rights, _inheriting, fdflags, pfd) {
            const path = resolve(dirfd, ptr, len);
            if (!path) return E.BADF;
            try {
                if (oflags & O.DIRECTORY) {
                    if (!FS.isDir(FS.stat(path).mode)) return 54;                         // (ENOTDIR)
                    fds.set(next, { type: FILETYPE.DIR, path });
                } else {
                    const r = (rights & RIGHT_READ) !== 0n, w = (rights & RIGHT_WRITE) !== 0n;
                    let flags = r && w ? 2 : w ? 1 : 0;                                    // (O_RDWR, O_WRONLY, O_RDONLY)
                    if (oflags & O.CREAT) flags |= 0o100;
                    if (oflags & O.EXCL) flags |= 0o200;
                    if (oflags & O.TRUNC) flags |= 0o1000;
                    const stream = FS.open(path, flags, 0o666);
                    const isDir = FS.isDir(stream.node.mode);
                    fds.set(next, { type: isDir ? FILETYPE.DIR : FILETYPE.FILE, path, stream,
                                    append: !!(fdflags & FDFLAG_APPEND) });
                }
            } catch (e) { return errno(e); }
            view().setUint32(pfd, next++, true);
            return E.SUCCESS;
        },
        path_unlink_file(dirfd, ptr, len) {
            const path = resolve(dirfd, ptr, len);
            if (!path) return E.BADF;
            try { FS.unlink(path); } catch (e) { return errno(e); }
            return E.SUCCESS;
        },
        path_remove_directory(dirfd, ptr, len) {
            const path = resolve(dirfd, ptr, len);
            if (!path) return E.BADF;
            try { FS.rmdir(path); } catch (e) { return errno(e); }
            return E.SUCCESS;
        },
        clock_time_get(_id, _precision, p) {
            view().setBigUint64(p, BigInt(Date.now()) * 1000000n, true);
            return E.SUCCESS;
        },
        proc_exit(code) { throw new Exit(code); },
    };
    // anything else vasm might import: "not supported", as a stub (an import missing would stop the instance)
    const imports = new Proxy(wasi, { get: (t, k) => (k in t ? t[k] : () => E.NOSYS) });
    const instance = new WebAssembly.Instance(module, { wasi_snapshot_preview1: imports });
    memory = instance.exports.memory;
    let code = 0;
    try {
        instance.exports._start();
    } catch (e) {
        if (!(e instanceof Exit)) throw e;
        code = e.code;
    } finally {
        for (const [fd, f] of fds) {             // (what the program left open)
            if (fd > 2 && f.stream) try { FS.close(f.stream); } catch (e) { /* (closed already) */ }
        }
    }
    return code;
}
