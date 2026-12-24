# rom-disk-builder

A static web page that builds a project's disk images from the visitor's own originals (an arcade ROM set, a disk
image), entirely in the browser: nothing is uploaded. The page is generic; each project supplies, in its own
repository, a recipe (what the visitor gives, the build's steps, the outputs and their SHA-1s), its own Python
build and the native tools that build calls, compiled to WebAssembly. The project's Python build runs unchanged in
Pyodide (CPython on WebAssembly); what it starts as a process runs in the same interpreter or, for a tool, through
a small WASI layer; the vasm assembler is compiled in the visitor's browser from its author's unmodified source
archive, so no vasm binary is distributed.

## Status (2026-12-24): the first part

Built and tested in Node (not yet in a browser):

- `shell/core.mjs`: the engine. It reads the site's recipe, gets vasm (compiled from its archive, or from the
  browser's storage), loads Pyodide and the recipe's packages and WebAssembly tools, unpacks the project's files,
  places the visitor's inputs, runs the steps and returns the outputs with their SHA-1s.
- `shell/rdb_shim.py`: `subprocess.run` for the build's processes: Python scripts in the same interpreter, the
  recipe's tools through WASI.
- `shell/wasi.mjs`, `shell/vasmc.mjs`: WASI preview 1 over Pyodide's file system, and vasm compiled in the browser.
- `site/make_site.py`: a project's site from its recipe: the engine, Pyodide, vasm's archive and its compile recipe,
  the compiler (YoWASP's clang), the recipe, the project's files, its tools, a manifest.
- `docs/recipe.md`: the recipe's format.
- `tests/test_node.mjs`: a sample project (`tests/sample`: Python, vasm, ZX0, no game data) built natively and
  through its site; every output byte-equal (vasm 2.0g compiled in 23 s, the build in about 0.1 s).

Not yet: the page itself (its form, its Web Worker, the progress, the downloads), a worker pool for parallel steps,
persistent caches between builds, archive inputs (a zip's members by SHA-1), the third-party licence list the site
ships, the first real recipe (Mug Smashers AGA's, in that project's repository).

## Layout

    shell/      the engine the page runs (core.mjs, rdb_shim.py, wasi.mjs, vasmc.mjs)
    site/       make_site.py: PROJECT + recipe -> a site folder (static files)
    docs/       recipe.md
    tests/      test_node.mjs and the sample project

## Testing

    npm ci
    node tests/test_node.mjs

The test needs python3, and the native vasm and zx0, zx0.wasm and vasm 2.0g's source archive; by default from a
checkout of mugsmash-ami beside this folder (`tools/setup.sh asm packers wasm` there), else from
`RDB_NATIVE_BIN`, `RDB_ZX0_WASM` and `RDB_VASM_ARCHIVE`. Its output goes to `build/test/`.

## Where it comes from

After the prototype of the author's HKM project (its `re/release/web`): `shell/wasi.mjs` and `shell/vasmc.mjs` are
taken over unchanged, and so are `site/make_site.py`'s vasm, clang and archive parts; the engine, the shim and the
site maker's recipe handling are written anew for any project's recipe.

## Licence

GPL-3.0-or-later (LICENSE). A site made by `site/make_site.py` also carries others' work, each under its own licence:
Pyodide (Mozilla Public License 2.0) with CPython (PSF License), YoWASP's clang and lld (Apache 2.0, LLVM's base
licence), vasm's source archive as its author publishes it (compiled in the visitor's browser), and the project's
own tools and files under theirs.
