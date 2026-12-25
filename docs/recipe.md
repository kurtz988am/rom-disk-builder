# The recipe

A project's recipe is one JSON file in the project's own repository. `site/make_site.py --recipe FILE` copies it
into the site as `recipe.json`; the page (`shell/app.js`) and the engine (`shell/core.mjs`) build from it. The fields,
as built (2026-12-24; Mug Smashers AGA's, written by that project's `tools/web/site.py`, uses every one):

| field | what |
|---|---|
| `about` | `name`, `version`, `licence`, `text`, `title` and `links` (optional): what the page says it builds, from what. The page's title is `title`, else "NAME: build your disk images"; `text` is its first paragraph (plain text); `links`, a list of `{"text", "url"}` (`https://` only: make_site.py refuses others), are shown under it as links, in their order |
| `inputs` | the visitor's files: `[{ name, path, sha1, optional, what, names }]`. `name` is the slot the page fills; `path` is where the file goes in the tree; `sha1`, when given, must match; `names` (globs, case ignored) find an input that has no `sha1` (an optional file of the visitor's own) |
| `packages` | Pyodide packages the build imports (`numpy`, `pillow`, ...): their wheels (beside Pyodide's core, or in `make_site.py --wheels DIR`, as Pyodide's release or CDN serves them) go into the site, checked against Pyodide's lock file, with the licence texts they carry |
| `vasm_name` | the program name the build calls vasm by (default `vasmm68k_mot`) |
| `tools` | the project's WebAssembly tools: `{ NAME: { sha256, what, licence, source, pool } }`. The build calls each by its name (the path's last part); `make_site.py --tool NAME=FILE.wasm` takes the file and checks its SHA-256, `--tool-license NAME=FILE` its licence text (required). `pool: true`: the tool reads only files its command line names and writes only files its command line names, so a pool's calls to it may run in parallel workers |
| `stubs` | paths in the tree to create as empty executable files before the steps (for a build that checks that its native tools exist) |
| `steps` | `[{ name, group, argv, weight, calls }]`, in order. `argv[0]` is a Python script of the tree, the rest its arguments, run from the tree's root as `python SCRIPT ARGS` would run it; `weight` is the step's share of the progress bar, best its seconds in the browser's build (the page's time left scales them to the visitor's machine); `calls` (optional) the number of tool calls the step makes, so the bar moves with each (`tests/run_site.mjs` measures both). No shell commands: a project replaces its shell scripts with a Python driver first |
| `outputs` | `[{ path, name, sha1, what }]`: the files offered for download (`name`), checked against `sha1` when given |
| `tree` | the project's files the site ships: `{ root, include: [GLOB...], exclude: [GLOB...] }`, globs on paths relative to `root`, or `{ root, files: [PATH...] }`, the paths listed (a project's `git ls-files`, say), with no walk through its folders (made into `tree.zip`, the same bytes on every run) |
| `licence_files` | the project's own licence texts and those of the third-party code in its tree (paths relative to the project), copied into the site's `licenses/project/` under the same paths |
| `persist` | folders of the tree (relative to its root) that hold the build's own caches, such as a packer's results stored by their data's SHA-1. After a build whose every output has the recipe's SHA-1 (where it gives one), the page keeps their files in the visitor's browser (the Cache API under the site's origin: one zip for the site, written and read in the browser) and puts them back into the tree before the next build, whose steps then find that work done. The zip's key is the site's `manifest.json` and the inputs' SHA-1s, so a new site, or other files, start afresh. A cache kept so must be keyed by its contents: a step must give the same outputs with it as without it. The page's box "Keep the build's own work in this browser", unticked, uses none, keeps none and drops what was kept. A key names every input by its content, the tools included: in the page a native tool is a `stubs` file (empty), so a key that holds a tool's bytes must also hold its WebAssembly build's identity (Mug Smashers' keys hold tools/wasm/SHA256SUMS) |

How the page matches the visitor's files (`shell/inputs.mjs`): each file is checked by its SHA-1 against the
inputs' `sha1`. A zip archive that is not itself an input is opened, and each of its members (stored or deflated)
is checked the same way. A member can fill an input whatever the archive's name and the member's folder. A file
or member named as an input but with other bytes is listed as "not the one the build needs"; anything else as "not
a file the build takes". The build starts once every input that is not `optional` is filled.

A step's script may start processes with `subprocess.run` (and `call`, `check_call`, `check_output`):
`[sys.executable, SCRIPT, ARGS...]` runs SCRIPT in the same interpreter, with its own argv, working folder and
output, and forgets the modules it imported from the tree afterwards; a program whose name is vasm's or a tool's
runs that WebAssembly module on Pyodide's file system (the working folder preopened as `.`, the tree and `/tmp` under
their own absolute paths). Anything else fails as a missing program would. No shell, no standard input, no `Popen`.
There are no threads or processes either: `concurrent.futures`' `ThreadPoolExecutor` and `ProcessPoolExecutor` and
`multiprocessing.Pool` run their jobs one after the other, at once, in the same interpreter. A job's call to a tool
marked `pool` is the exception: it is handed to the engine with its command line and input files, and the step
stops; the engine runs every call handed over in parallel workers (shell/pool.mjs) and runs the step again, whose
calls then take their results (exit code, output, the files written) from a memo keyed by the tool, its arguments
and its input files' SHA-1s. So such a step must be safe to run twice, and its pooled calls' output files may have
temporary names (their contents are what counts). A step's `calls` then counts the pooled calls once.

Planned (not built yet): `options` (optional inputs or choices that change the outputs, and the SHA-1s for each),
and a decode before the check (an input given in another form, such as a disk image's tracks).

The sample (`tests/sample/recipe.json`) shows every built field but `packages`, `stubs`, `names`, `tree.files` and
`licence_files`.
