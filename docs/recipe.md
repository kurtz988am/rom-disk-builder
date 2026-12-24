# The recipe

A project's recipe is one JSON file in the project's own repository. `site/make_site.py --recipe FILE` copies it
into the site as `recipe.json`; the page (`shell/app.js`) and the engine (`shell/core.mjs`) build from it. The fields,
as built (2026-12-24):

| field | what |
|---|---|
| `about` | `name`, `version`, `licence`, `text`, and `title` (optional): what the page says it builds, from what. The page's title is `title`, else "NAME: build your disk images"; `text` is its first paragraph (plain text) |
| `inputs` | the visitor's files: `[{ name, path, sha1, optional, what, names }]`. `name` is the slot the page fills; `path` is where the file goes in the tree; `sha1`, when given, must match; `names` (globs, case ignored) find an input that has no `sha1` (an optional file of the visitor's own) |
| `packages` | Pyodide packages the build imports (`numpy`, ...): their wheels go into the site, checked against Pyodide's lock file, with the licence texts they carry |
| `vasm_name` | the program name the build calls vasm by (default `vasmm68k_mot`) |
| `tools` | the project's WebAssembly tools: `{ NAME: { sha256, what, licence, source } }`. The build calls each by its name (the path's last part); `make_site.py --tool NAME=FILE.wasm` takes the file and checks its SHA-256, `--tool-license NAME=FILE` its licence text (required) |
| `stubs` | paths in the tree to create as empty executable files before the steps (for a build that checks that its native tools exist) |
| `steps` | `[{ name, group, argv, weight }]`, in order. `argv[0]` is a Python script of the tree, the rest its arguments, run from the tree's root as `python SCRIPT ARGS` would run it; `weight` is the step's share of the progress bar (its seconds natively). No shell commands: a project replaces its shell scripts with a Python driver first |
| `outputs` | `[{ path, name, sha1, what }]`: the files offered for download (`name`), checked against `sha1` when given |
| `tree` | the project's files the site ships: `{ root, include: [GLOB...], exclude: [GLOB...] }`, globs on paths relative to `root` (made into `tree.zip`, the same bytes on every run) |
| `licence_files` | the project's own licence texts (paths relative to the project), copied into the site's `licenses/project/` |

How the page matches the visitor's files (`shell/inputs.mjs`): each file is checked by its SHA-1 against the
inputs' `sha1`. A zip archive that is not itself an input is opened, and each of its members (stored or deflated)
is checked the same way. A member can fill an input whatever the archive's name and the member's folder. A file
or member named as an input but with other bytes is listed as "not the one the build needs"; anything else as "not
a file the build takes". The build starts once every input that is not `optional` is filled.

A step's script may start processes with `subprocess.run` (and `call`, `check_call`, `check_output`):
`[sys.executable, SCRIPT, ARGS...]` runs SCRIPT in the same interpreter, with its own argv, working folder and
output, and forgets the modules it imported from the tree afterwards; a program whose name is vasm's or a tool's
runs that WebAssembly module on Pyodide's file system (the working folder preopened as `.`, the tree under its own
absolute path). Anything else fails as a missing program would. No shell, no standard input, no `Popen`.

Planned (not built yet): `options` (optional inputs or choices that change the outputs, and the SHA-1s for each),
a decode before the check (an input given in another form, such as a disk image's tracks), `persist` (cache folders
kept in the browser between builds), and steps run in parallel by a worker pool.

The sample (`tests/sample/recipe.json`) shows every built field but `packages`, `stubs`, `names` and `licence_files`.
