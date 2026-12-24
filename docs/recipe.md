# The recipe

A project's recipe is one JSON file in the project's own repository. `site/make_site.py --recipe FILE` copies it
into the site as `recipe.json`; `shell/core.mjs` builds from it. The fields, as built (2026-12-24, the first part):

| field | what |
|---|---|
| `about` | `name`, `version`, `licence`, `text`: what the page says it builds, from what |
| `inputs` | the visitor's files: `[{ name, path, sha1, optional, what }]`. `name` is the slot the page fills; `path` is where the file goes in the tree; `sha1`, when given, must match |
| `packages` | Pyodide packages the build imports (`numpy`, ...): their wheels go into the site, checked against Pyodide's lock file |
| `vasm_name` | the program name the build calls vasm by (default `vasmm68k_mot`) |
| `tools` | the project's WebAssembly tools: `{ NAME: { sha256, what } }`. The build calls each by its name (the path's last part); `make_site.py --tool NAME=FILE.wasm` takes the file and checks its SHA-256 |
| `stubs` | paths in the tree to create as empty executable files before the steps (for a build that checks that its native tools exist) |
| `steps` | `[{ name, group, argv, weight }]`, in order. `argv[0]` is a Python script of the tree, the rest its arguments, run from the tree's root as `python SCRIPT ARGS` would run it; `weight` is the step's share of a progress bar (its seconds natively). No shell commands: a project replaces its shell scripts with a Python driver first |
| `outputs` | `[{ path, name, sha1 }]`: the files offered for download (`name`), checked against `sha1` when given |
| `tree` | the project's files the site ships: `{ root, include: [GLOB...], exclude: [GLOB...] }`, globs on paths relative to `root` (made into `tree.zip`, the same bytes on every run) |

A step's script may start processes with `subprocess.run` (and `call`, `check_call`, `check_output`):
`[sys.executable, SCRIPT, ARGS...]` runs SCRIPT in the same interpreter, with its own argv, working folder and
output, and forgets the modules it imported from the tree afterwards; a program whose name is vasm's or a tool's
runs that WebAssembly module on Pyodide's file system (the working folder preopened as `.`, the tree under its own
absolute path). Anything else fails as a missing program would. No shell, no standard input, no `Popen`.

Planned (web-builder-draft, not built yet): `options` (optional inputs or choices that change the outputs, and the
SHA-1s for each), inputs given as an archive with members by SHA-1 (a MAME zip or its loose files) and a decode
before the check, `persist` (cache folders kept in the browser between builds), and steps run in parallel by a
worker pool.

The sample (`tests/sample/recipe.json`) shows every built field but `packages` and `stubs`.
