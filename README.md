# rom-disk-builder

A static web page that builds a project's disk images from the visitor's own originals (an arcade ROM set, a disk
image), entirely in the browser: nothing is uploaded. The page is generic; each project supplies, in its own
repository, a recipe (what the visitor gives, the build's steps, the outputs and their SHA-1s), its own Python
build and the native tools that build calls, compiled to WebAssembly. The project's Python build runs unchanged in
Pyodide (CPython on WebAssembly); what it starts as a process runs in the same interpreter or, for a tool, through
a small WASI layer; the vasm assembler is compiled in the visitor's browser from its author's unmodified source
archive, so no vasm binary is distributed.

Sites made with it: Mug Smashers AGA, https://kurtz988am.github.io/mugsmash-ami-builder/ (its recipe:
tools/web/site.py in kurtz988am/mugsmash-ami; published 2026-12-25 on GitHub Pages and checked there with
`tests/test_browser.mjs --url` in Chrome and Firefox, every output identical).

## Status (2026-12-24): the page, and a first real project

Built, and tested in Node and in headless Chrome and Firefox. Mug Smashers AGA's recipe (written by that project's
`tools/web/site.py`) builds its three game disks, its install floppy and the install's LhA archive in the browser,
every one identical to the native build's, after a first visit's 22.8 s to Ready. Shrinkler's calls, which took
most of the build one after the other (headless Chrome 24 min), now run in parallel workers: with 5 workers headless
Chrome built it in 705 s and Node in 1,078 s, on a machine loaded by other work (EST. 8-10 min unloaded). The
build's own caches (a recipe's `persist`) are kept in the browser between visits: Mug Smashers' second visit took
368 s in Chrome (908 s the first, on a busier machine) and 478 s in Firefox 162 (896 s), every output identical.
With the recipe's own steps kept by their inputs' contents too (Mug Smashers' sound renders and pack), the second
visit took 38 s in Chrome and 62 s in Node.

- The page: `shell/index.html`, `app.js`, `style.css`, `icon.svg`. It shows the recipe's inputs, takes the visitor's
  files by drag and drop or a file picker and checks them at once (`shell/inputs.mjs`: each file, and each member
  of a zip archive, by its SHA-1; a file of an input's name with other bytes is named as such). It shows the
  build's progress (the bytes loaded, vasm's compile, each step's tool calls, the time left), and offers the
  outputs as downloads with their SHA-1s against the recipe's. A Content-Security-Policy lets it connect to no site but its own; "Test the lock" checks that.
- `shell/worker.js`: the page's Web Worker. It starts from a blob: URL, so it runs under the page's policy; vasm
  is compiled in a worker of its own, which ends once vasm is made. The compiled vasm is kept in the browser's
  Cache API, so a later visit skips the compile.
- `shell/core.mjs`: the engine. It reads the site's recipe, gets vasm (compiled from its archive, or from the
  browser's storage), loads Pyodide and the recipe's packages and WebAssembly tools, unpacks the project's files,
  places the visitor's inputs, runs the steps and returns the outputs with their SHA-1s. It keeps the files of the
  recipe's `persist` folders in the browser's Cache API between builds (one zip for the site, keyed by its
  manifest and the inputs' SHA-1s) and puts them back before the next; the page's box turns that off.
- `shell/rdb_shim.py`: `subprocess.run` for the build's processes: Python scripts in the same interpreter, the
  recipe's tools through WASI; the thread and process pools run their jobs one after the other, except a job's
  calls to a tool the recipe marks `pool`: those are handed to the engine, which runs them in parallel workers and
  runs the step again with their results.
- `shell/pool.mjs`: those workers (Web Workers in the page, worker threads in Node; one fewer than the machine's
  processors, at most 8; the page's `?workers=N` for tests). Each call runs in a fresh instance of the tool on a
  file system of its own in memory; the workers fetch nothing (their script carries pool.mjs and wasi.mjs). No
  SharedArrayBuffer, so the site needs no cross-origin isolation headers.
- `shell/wasi.mjs`, `shell/vasmc.mjs`: WASI preview 1 over Pyodide's file system, and vasm compiled in the browser.
- `site/make_site.py`: a project's site from its recipe: the page, the engine, Pyodide, vasm's archive and its
  compile recipe, the compiler (YoWASP's clang), the recipe, the project's files, its tools, the licences
  (`licenses/THIRD_PARTY.txt` and the texts), a manifest.
- `docs/recipe.md`: the recipe's format.
- `tests/test_node.mjs`: a sample project (`tests/sample`: Python, vasm, ZX0, no game data) built natively and
  through its site in Node. Every output is byte-equal (vasm 2.0g compiled in 23 s, the build in about 0.1 s),
  and the input matching is checked on a folder of files (the input inside a zip, a wrong file, a stray one). The
  web build runs three times with a kept-work store: the second takes the pack step's work back and calls ZX0
  for none of its 4 parts, the third, without it, empties the store.
- `tests/test_browser.mjs`: the sample's site in a headless browser, used as a visitor would use it. Chrome 159
  ran two visits: the first compiled vasm (19.6 s, the same bytes as Node's), the second took it from the
  browser's storage and fetched no compiler. Firefox 162 ran offline after Ready. Both refused the lock's probe,
  sent no request anywhere but the site and none after Ready, and downloaded every output with the recipe's SHA-1.
  With a recipe's `persist`, a later visit must also take the kept work back (the sample in Chrome: it did).

- `tests/run_site.mjs SITE DROP OUT`: any site's build in Node, with a folder of the visitor's files, as the page
  runs it; result.json gives each output's SHA-1 and each step's seconds and tool calls. `--keep DIR` keeps the
  work between runs as a browser keeps it between visits.

Not yet: recipe options (choices that change the outputs), and a decode before the check (a disk image's tracks).

## Layout

    shell/      the page and its engine (index.html, app.js, worker.js, inputs.mjs, core.mjs, pool.mjs,
                rdb_shim.py, wasi.mjs, vasmc.mjs, style.css, icon.svg, THIRD_PARTY.txt: the licence list's first part)
    site/       make_site.py: PROJECT + recipe -> a site folder (static files)
    licenses/   the licence texts every site carries (SOURCES.txt says where each comes from)
    docs/       recipe.md
    tests/      test_node.mjs, test_browser.mjs and the sample project

## Testing

    npm ci
    node tests/test_node.mjs          # makes build/test/site and build/test/drop
    node tests/test_browser.mjs --visits 2
    node tests/test_browser.mjs SITE DROP --watch 10     # a project's site; the status line every 10 s
    node tests/test_browser.mjs SITE DROP --url URL      # the site as published at URL: SITE's files compared first
    node tests/run_site.mjs SITE DROP OUT [--workers N] [--keep DIR]  # a project's site built in Node
    PLAYWRIGHT_BROWSERS_PATH=$PWD/build/pw npx playwright-core install firefox
    PLAYWRIGHT_BROWSERS_PATH=$PWD/build/pw node tests/test_browser.mjs --browser firefox --offline

The Node test needs python3, the native vasm and zx0, zx0.wasm, ZX0's licence text and vasm 2.0g's source
archive. By default it takes them from a checkout of mugsmash-ami beside this folder (`tools/setup.sh asm packers
wasm` there), else from `RDB_NATIVE_BIN`, `RDB_ZX0_WASM`, `RDB_ZX0_LICENSE` and `RDB_VASM_ARCHIVE`. Its output
goes to `build/test/`. The browser test uses the installed Google Chrome by default (`--chrome PATH` for another),
or Playwright's own Firefox; it serves the site from 127.0.0.1 itself.

## Where it comes from

After the prototype of the author's HKM project (its `re/release/web`). `shell/wasi.mjs` is taken over unchanged,
and so is `shell/vasmc.mjs` apart from its Cache API store's name and clean-up. The same goes for
`site/make_site.py`'s vasm, clang and archive parts, and for the licence list's text on Pyodide, vasm and clang.
`index.html`, `app.js`, `worker.js` and `tests/test_browser.mjs` follow the prototype's, rewritten for any recipe.
The engine, the shim, the input matching and the site maker's recipe handling are new.

## Licence

GPL-3.0-or-later (LICENSE). A site made by `site/make_site.py` also carries others' work, each under its own licence,
listed in its `licenses/THIRD_PARTY.txt`: Pyodide (Mozilla Public License 2.0) with CPython (PSF License), YoWASP's
clang and lld (Apache 2.0 with LLVM Exceptions) with wasi-libc, vasm's source archive as its author publishes it
(compiled in the visitor's browser), and the project's own tools and files under theirs.
