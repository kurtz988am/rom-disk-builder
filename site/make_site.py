#!/usr/bin/env python3
"""site/make_site.py: a project's builder site from its recipe (rom-disk-builder; docs/recipe.md).

  site/make_site.py --project DIR --recipe FILE --pyodide DIR --clang DIR --vasm-archive FILE --out DIR
                    [--tool NAME=FILE.wasm]... [--tool-license NAME=FILE]... [--vasm-archive-sha256 HASH]
                    [--wheels DIR]

The site, every file of it static: the page and its engine (shell/: index.html, app.js, worker.js, style.css,
icon.svg, core.mjs, inputs.mjs, pool.mjs, vasmc.mjs, wasi.mjs, rdb_shim.py);
Pyodide's core and the packages the recipe names (--pyodide: the pyodide npm package's folder; those packages'
wheels beside it or in --wheels DIR, as Pyodide's CDN serves them, each checked against Pyodide's lock file); vasm's source archive as it is (vasm/, its SHA-256
checked) and vasm.json (the compile recipe read from the archive's own Makefile); the C compiler the page builds vasm
with (clang/: YoWASP's clang and lld as WebAssembly, the npm package's files checked against their pinned SHA-256,
its resources cut to what a C build for wasm32-wasip1 needs); the recipe (recipe.json); the project's files the
recipe's tree names (tree.zip, the same bytes on every run); the WebAssembly tools the recipe names (tools/NAME.wasm,
each checked against the recipe's SHA-256); licenses/: THIRD_PARTY.txt (shell/THIRD_PARTY.txt, then the recipe's
packages, tools and project) and the licence texts (this repository's licenses/ and LICENSE, the packages' own from
their wheels, each tool's from --tool-license, the project's from the recipe's licence_files); manifest.json, every
file's size and SHA-256.
The vasm, clang and archive handling below is the HKM prototype's (re/release/web/make_site.py), unchanged.
GPL-3.0-or-later (LICENSE).
"""
import argparse
import fnmatch
import hashlib
import io
import json
import os
import re
import shutil
import string
import sys
import tarfile
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
SHELL = os.path.join(os.path.dirname(HERE), 'shell')
ROOT = os.path.dirname(HERE)
PAGE = ['index.html', 'app.js', 'worker.js', 'style.css', 'icon.svg', 'core.mjs', 'inputs.mjs', 'pool.mjs', 'vasmc.mjs',
        'wasi.mjs', 'rdb_shim.py']
PYODIDE = ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json']

# vasm's source archives the site may host, by SHA-256: what it is, and the SHA-256 of the compile recipe
# vasm_recipe() reads from its own Makefile and make.rules (CPU=m68k SYNTAX=mot), so a recipe read differently
# stops the site maker. 'flags': a flag of the Makefile's the browser's compile takes in place of another (none
# for 1.9d). The default (since 2026-12-20, the user's decision): Volker Barthelmann's own snapshot of 2.0g
# (compilers.de/vasm.tar.gz, as fetched on 2026-12-19; the address has no version, so later fetches may differ),
# the source the native build compiles (tools/README.md). Its Unix Makefile compiles with -g and no
# optimisation, -O2 in its place (docs/web_builder.md, "vasm 2.0g": 1.9d's Makefile's own flag; vasm less than
# half the size (484,547 bytes against 1,112,053) and its runs faster; the five images the same either way).
# The option: the Leffmann/vasm mirror's 1.9d (GitHub's tarball of commit 685a87e5ed, the native build's source
# until 2026-12-20; the official 1.9d archive, sun.hasenbraten.de/vasm's vasm1_9d.tar.gz, is no longer offered
# for public download). Both assemble the same images.
VASM_ARCHIVES = {
    '45a00dd9f97a3a29d63370fdf8cb15e6450539c2ad70d4309ac4e259dd9ced67': {
        'is': 'vasm 2.0g, Volker Barthelmann\'s snapshot of 14/12/2026 (www.compilers.de/vasm.tar.gz, '
              'fetched 2026-12-19; tools/README.md)',
        'recipe_sha256': 'd25d34c3d53f76220351fe2c2c1597fdf4ea5aab30c889de77de44d9b2eef133', 'flags': {'-g': '-O2'}},
    '4c296d96990d7758dd9a7ded3efccbc02aad1a93d140611fa3fadb0f72ef772f': {
        'is': 'vasm 1.9d, the Leffmann/vasm mirror at 685a87e5ed (the native build\'s until 2026-12-20)',
        'recipe_sha256': 'b2bde0de353a843c1f4954bb7b099322425ce294af3a6672656ebd38a8a78f32', 'flags': {}},
}
VASM_MAKE = {'CPU': 'm68k', 'SYNTAX': 'mot'}     # make CPU=m68k SYNTAX=mot: vasmm68k_mot
# YoWASP's clang and lld (LLVM 22 snapshot, wasi-libc) as WebAssembly: the npm package's files, pinned
CLANG_VERSION = '22.0.0-git20695-13'
CLANG_FILES = {
    'bundle.js': 'd0af4569bff0c5b50fa51916ebec3d8ec1f7e8721adadbcbb43207434e4305eb',
    'llvm.core.wasm': '543493113384141ee3a5a0007ed1064b9bce7e2db9636d0286c601d7d2c6af60',
    'llvm.core2.wasm': '960c326eb9b5db7aedbc169540421587a2d3f3ff987e93d6ad5b4da43430ffd4',
    'llvm.core3.wasm': '63680c043192abac4700bbda6a78e4c19b139fa086b1e872d1c6915d37a428a8',
    'llvm.core4.wasm': 'f544dc9cc46f88a0f22d1b839a4fb0853dce2d6e231d880bd19754c59a5a234d',
}
CLANG_RESOURCES = ('llvm-resources.tar', '3687836b08a7412da059c8ca041610a62fd74ec7b7e04f789f95a7f7ac2a4915')
# what of its resources (mounted at /usr) a C program for wasm32-wasip1 reads: the C library's headers and
# libraries, clang's own freestanding headers and its builtins; C++, other targets' intrinsics, sanitizers go
CLANG_KEEP_DIRS = ('include/wasm32-wasip1/', 'lib/wasm32-unknown-wasip1/')
CLANG_KEEP_HEADERS = ('stdarg.h', 'stddef.h', 'stdint.h', 'limits.h', 'float.h', 'inttypes.h', 'iso646.h',
                      'stdalign.h', 'stdbool.h', 'stdnoreturn.h', 'varargs.h', 'stdckdint.h')
CLANG_KEEP_PREFIXES = ('include/__stdarg_', 'include/__stddef_', 'include/__float_')
CLANG_KEEP_LIBS = ('crt1.o', 'crt1-command.o', 'libc.a', 'libm.a', 'libdl.a', 'libpthread.a', 'librt.a',
                   'libutil.a', 'libxnet.a', 'libresolv.a', 'libcrypt.a', 'libsetjmp.a')
ZIP_TIME = (1980, 1, 1, 0, 0, 0)


def die(msg):
    sys.exit(f'make_site: {msg}')


def sha256(path):
    return hashlib.sha256(open(path, 'rb').read()).hexdigest()


def make_vars(text, vars, files):
    """A Makefile's variables (NAME = value, NAME += value, lines joined at a backslash), its ifeq/else/endif
    blocks and its include lines (files: name -> text), as far as vasm's Makefile and make.rules use them;
    vars holds the command line's (CPU, SYNTAX) and gets the rest. Rules (lines with a colon) are left out.
    Anything else that could change a variable (ifneq, ifdef, else ifeq, :=, ?=, define, override, a rule's
    own variable as in "x.o: CFLAGS += -O3", ...) stops it, and so does a $ that expand() does not read
    (make's functions, ${...}, $@), so a later archive's Makefile is not read wrong without a word
    (recipe_check.py compares the reading with make's own)."""
    lines = text.replace('\\\n', ' ').splitlines()
    live = [True]
    for ln in lines:
        x = ln.split('#', 1)[0].rstrip()
        if not x.strip() or ln.startswith('\t'):
            continue
        if (re.match(r'(ifneq|ifdef|ifndef|define|endef|override|export|unexport|-include|sinclude|vpath)\b|'
                     r'else\s+\S|ifeq\s*[^\s(]', x.strip())
                or re.match(r'[A-Za-z_][A-Za-z0-9_]*\s*(:{1,3}=|\?=|!=)', x.strip())
                or re.match(r'[^=]*:(?![:=])[^=]*=', x.strip())):
            die(f'make: "{x.strip()}": a line make_vars() does not read (only =, +=, ifeq (A,B)/else/endif, '
                f'include)')
        m = re.match(r'ifeq\s*\((.*),(.*)\)$', x.strip())
        if m:
            live.append(live[-1] and expand(m.group(1), vars) == expand(m.group(2), vars))
            continue
        if x.strip() == 'else':
            live[-1] = live[-2] and not live[-1]
            continue
        if x.strip() == 'endif':
            live.pop()
            continue
        if not live[-1]:
            continue
        m = re.match(r'include\s+(\S+)$', x.strip())
        if m:
            make_vars(files[expand(m.group(1), vars)], vars, files)
            continue
        m = re.match(r'([A-Za-z_][A-Za-z0-9_]*)\s*(\+?=)\s*(.*)$', x)
        if m and m.group(1) not in VASM_MAKE:
            n, op, v = m.groups()
            vars[n] = (vars.get(n, '') + ' ' + v).strip() if op == '+=' else v.strip()
    return vars


def expand(s, vars, depth=0):
    if depth > 20:
        die(f'make: {s}: variables nested too deep')
    out = re.sub(r'\$\(([A-Za-z_][A-Za-z0-9_]*)\)', lambda m: expand(vars.get(m.group(1), ''), vars, depth + 1), s)
    if depth == 0 and '$' in out:
        die(f'make: "{s}": a $ expand() does not read (only $(NAME): no functions, ${{NAME}} or $@)')
    return out


def vasm_recipe(files):
    """vasmm68k_mot's compile, as `make CPU=m68k SYNTAX=mot` with the archive's Unix Makefile would run it: the
    sources of $(OBJS) in its order, each by the command of its own rule in make.rules, and the link's
    $(LDFLAGS). Each compile's flags are the command's words, less the compiler ($(CC)), -c, the source and the
    -o and its name; they must be the same for every source. -> {make, sources, cflags, ldflags}"""
    vars = make_vars(files['Makefile'], dict(VASM_MAKE), files)
    rules = files['make.rules'].replace('\\\n', ' ').splitlines()
    cc = expand('$(CC)', vars).split()
    sources, cflags = [], None
    for obj in expand(vars['OBJS'], vars).split():
        head = next((i for i, x in enumerate(rules) if ':' in x and not x.startswith('\t')
                     and expand(x.split(':', 1)[0].strip(), vars) == obj), None)
        if head is None or not rules[head + 1].startswith('\t'):
            die(f'make.rules: no rule for {obj}')
        words = expand(rules[head + 1].strip(), vars).replace('-o ', '-o').split()
        if words[:len(cc)] != cc:
            die(f'make.rules: {obj}: not compiled by $(CC): {rules[head + 1].strip()}')
        words = words[len(cc):]
        src = [w for w in words if w.endswith('.c')]
        if len(src) != 1 or src[0] not in files:
            die(f'make.rules: {obj}: its source is not one file of the archive ({src})')
        flags = [w for w in words if w not in ('-c', src[0]) and not w.startswith('-o')]
        if cflags is not None and flags != cflags:
            die(f'make.rules: {obj}: flags not those of the others ({flags})')
        cflags = flags
        sources.append(src[0])
    link = next(x for x in rules if x.startswith('\t') and '$(OBJS)' in x and '$(LDFLAGS)' in x)
    ldflags = expand('$(LDFLAGS)', vars).split()
    return {'make': 'make ' + ' '.join(f'{k}={v}' for k, v in VASM_MAKE.items()) + ' (Makefile, make.rules)',
            'sources': sources, 'cflags': cflags, 'ldflags': ldflags, 'link': link.strip()}


def vasm_archive(path, extra_sha256, out):
    """vasm's source archive, copied as it is (vasm/NAME), and the legal section of its documentation as
    licenses/vasm-LEGAL.txt; vasm.json's fields, the compile recipe (vasm_recipe()) with them."""
    h = sha256(path)
    if h not in VASM_ARCHIVES and h != extra_sha256:
        die(f'{path}: SHA-256 {h}: not a vasm archive VASM_ARCHIVES lists (--vasm-archive-sha256 to take it)')
    pin = VASM_ARCHIVES.get(h, {'is': 'given by --vasm-archive-sha256', 'recipe_sha256': None, 'flags': {}})
    name = os.path.basename(path)
    shutil.copyfile(path, os.path.join(out, 'vasm', name))
    with tarfile.open(path) as t:
        top = {}
        for m in t.getmembers():                # (the archive's one top folder dropped, as vasmc.mjs does)
            parts = m.name.split('/')
            if m.isfile() and len(parts) == 2:
                top[parts[1]] = t.extractfile(m).read().decode('latin-1')
            elif m.isfile() and len(parts) > 2:
                top['/'.join(parts[1:])] = ''
        ver = re.search(r'^#define _VER "vasm ([^"]+)"', top.get('vasm.c', ''), re.M)   # (vasm.c's banner)
        if not ver:
            die(f'{path}: no version in vasm.c (#define _VER)')
        texi = [m for m in t.getmembers() if m.isfile() and m.name.endswith('doc/vasm.texi')]
        if len(texi) != 1:
            die(f'{path}: no doc/vasm.texi (not vasm\'s source?)')
        lines = t.extractfile(texi[0]).read().decode('latin-1').splitlines()
    i = next(n for n, x in enumerate(lines) if x.startswith('@section Legal'))
    j = next(n for n, x in enumerate(lines) if n > i and x.startswith('@section'))
    open(os.path.join(out, 'licenses', 'vasm-LEGAL.txt'), 'w').write('\n'.join(lines[i + 1:j]).strip() + '\n')
    for f in ('Makefile', 'make.rules'):
        if f not in top:
            die(f'{path}: no {f} at its top')
    recipe = vasm_recipe(top)
    made = list(recipe['cflags'])
    for a, b in pin['flags'].items():
        if a not in made:
            die(f'{path}: its Makefile has no {a} (VASM_ARCHIVES says to take {b} for it)')
        made[made.index(a)] = b
    recipe['makefile_cflags'] = recipe['cflags']
    recipe['cflags'] = made
    recipe['flags_changed'] = pin['flags']
    rh = hashlib.sha256(json.dumps(recipe, sort_keys=True).encode()).hexdigest()
    if pin['recipe_sha256'] and rh != pin['recipe_sha256']:
        die(f'{path}: its Makefile read as a recipe of SHA-256 {rh}, not {pin["recipe_sha256"]} (VASM_ARCHIVES)')
    print(f'vasm\'s recipe ({recipe["make"]}): {len(recipe["sources"])} sources, cflags {" ".join(made)}, '
          f'ldflags {" ".join(recipe["ldflags"])}; SHA-256 {rh}')
    return {'archive': f'vasm/{name}', 'archive_sha256': h, 'archive_is': pin['is'], 'version': ver.group(1),
            'recipe': recipe,
            'recipe_sha256': rh}


def keep_resource(name):
    if name.startswith(CLANG_KEEP_DIRS) or name.startswith(CLANG_KEEP_PREFIXES):
        return True
    d, _, f = name.rpartition('/')
    return (d == 'include' and f in CLANG_KEEP_HEADERS) or (d == 'lib/wasm32-wasip1' and f in CLANG_KEEP_LIBS)


def clang(src, dst):
    """YoWASP's clang into dst: its files as the package has them (SHA-256 checked) and its resources tar cut
    to what keep_resource() keeps: each entry kept byte for byte (its header and data), its folders with it, in
    the tar's order. Returns the cut tar's size."""
    os.makedirs(dst)
    pkg = json.load(open(os.path.join(src, 'package.json')))
    if pkg.get('version') != CLANG_VERSION:
        die(f'{src}: @yowasp/clang {pkg.get("version")}, not {CLANG_VERSION}')
    for n, h in CLANG_FILES.items():
        p = os.path.join(src, 'gen', n)
        if sha256(p) != h:
            die(f'{p}: not the SHA-256 pinned for @yowasp/clang {CLANG_VERSION}')
        shutil.copyfile(p, os.path.join(dst, n))
    n, h = CLANG_RESOURCES
    p = os.path.join(src, 'gen', n)
    if sha256(p) != h:
        die(f'{p}: not the SHA-256 pinned for @yowasp/clang {CLANG_VERSION}')
    raw = open(p, 'rb').read()
    with tarfile.open(fileobj=io.BytesIO(raw)) as t:
        members = t.getmembers()
    if any(m.type not in (tarfile.REGTYPE, tarfile.DIRTYPE) or m.offset_data - m.offset != 512 for m in members):
        die(f'{p}: entries other than plain files and folders (the cut copies 512-byte headers)')
    files = [m for m in members if m.isfile() and keep_resource(m.name)]
    dirs = set()
    for m in files:
        parts = m.name.split('/')[:-1]
        dirs.update('/'.join(parts[:k]) for k in range(1, len(parts) + 1))
    cut = bytearray()
    for m in members:
        if (m.isdir() and m.name.rstrip('/') in dirs) or m in files:
            size = 0 if m.isdir() else -(-m.size // 512) * 512
            cut += raw[m.offset:m.offset_data + size]
    cut += bytes(1024)
    open(os.path.join(dst, n), 'wb').write(cut)
    return len(cut)


def tree_zip(project, tree, out):
    """The project's files the recipe's tree names ({"root": DIR, "include": [GLOB...], "exclude": [GLOB...]}, the
    globs on paths relative to root, '/' separated; or {"root": DIR, "files": [PATH...]}, the paths listed, with no
    walk through the folders) into out, sorted, with fixed times: the same bytes each run."""
    root = os.path.join(project, tree.get('root', '.'))
    names = []
    if 'files' in tree:
        names = list(tree['files'])
        for rel in names:
            if not os.path.isfile(os.path.join(root, rel)):
                die(f'{rel}: in the recipe\'s tree, but not a file under {root}')
        if len(set(names)) != len(names):
            die('the recipe\'s tree lists a file twice')
    for d, ds, fs in ([] if 'files' in tree else os.walk(root)):
        ds[:] = sorted(x for x in ds if x not in ('.git', '__pycache__', 'node_modules'))
        for f in fs:
            rel = os.path.relpath(os.path.join(d, f), root).replace(os.sep, '/')
            if any(fnmatch.fnmatchcase(rel, g) for g in tree.get('include', ['*'])) and \
                    not any(fnmatch.fnmatchcase(rel, g) for g in tree.get('exclude', [])):
                names.append(rel)
    if not names:
        die(f'{root}: no file the tree of the recipe includes')
    with zipfile.ZipFile(out, 'w') as z:
        for rel in sorted(names):
            zi = zipfile.ZipInfo(rel, ZIP_TIME)
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = 0o644 << 16
            z.writestr(zi, open(os.path.join(root, rel), 'rb').read())
    return len(names)


def licences(out, project, recipe, lock, vasm, tool_licences):
    """licenses/: the texts and THIRD_PARTY.txt, the shell's parts first, then what the recipe adds."""
    L = os.path.join(out, 'licenses')
    shutil.copytree(os.path.join(ROOT, 'licenses', 'clang'), os.path.join(L, 'clang'))
    shutil.copy2(os.path.join(ROOT, 'licenses', 'CPython-LICENSE.txt'), L)
    shutil.copy2(os.path.join(ROOT, 'LICENSE'), os.path.join(L, 'rom-disk-builder-LICENSE.txt'))
    info = lock['info']
    parts = [string.Template(open(os.path.join(SHELL, 'THIRD_PARTY.txt')).read()).substitute(
        pyodide=info.get('version', '?'), python=info.get('python', '?'), clang=CLANG_VERSION,
        vasm_file=vasm['archive'], vasm_version=vasm['version'], vasm_sha256=vasm['archive_sha256'],
        vasm_is=vasm['archive_is']).rstrip() + '\n']
    if recipe.get('packages'):
        parts.append('\nThe Python packages the recipe names (pyodide/: the wheels as Pyodide built them, unmodified)')
        for p in recipe['packages']:
            w = lock['packages'][p]
            kept = []
            with zipfile.ZipFile(os.path.join(out, 'pyodide', w['file_name'])) as z:
                for n in sorted(z.namelist()):
                    if '.dist-info/licenses/' in n and not n.endswith('/'):
                        d = os.path.join(L, p, n.split('.dist-info/licenses/', 1)[1])
                        os.makedirs(os.path.dirname(d), exist_ok=True)
                        open(d, 'wb').write(z.read(n))
                        kept.append(os.path.relpath(d, L))
            parts.append(f'{p} {w["version"]} (pyodide/{w["file_name"]})\n  its licence texts, as the wheel carries '
                         f'them: {", ".join(kept) or "none in the wheel"}.')
    if recipe.get('tools'):
        parts.append("\nThe project's tools as WebAssembly (tools/NAME.wasm: built by the project from their sources)")
        for name, t in sorted(recipe['tools'].items()):
            if name not in tool_licences:
                die(f'the recipe names the tool {name}: give --tool-license {name}=FILE (its licence text)')
            d = os.path.join(L, 'tools', f'{name}-{os.path.basename(tool_licences[name])}')
            os.makedirs(os.path.dirname(d), exist_ok=True)
            shutil.copyfile(tool_licences[name], d)
            parts.append(f'{name} (tools/{name}.wasm): {t.get("what", "")}\n  {t.get("licence", "its licence")}: '
                         f'{os.path.relpath(d, L)}' + (f'. Source: {t["source"]}' if t.get('source') else '') + '.')
    a = recipe.get('about', {})
    files = []
    for rel in recipe.get('licence_files', []):
        if os.path.isabs(rel) or '..' in rel.split('/'):
            die(f'{rel}: licence_files are paths inside the project')
        d = os.path.join(L, 'project', *rel.split('/'))            # (their paths kept: several may be LICENSE)
        os.makedirs(os.path.dirname(d), exist_ok=True)
        shutil.copyfile(os.path.join(project, rel), d)
        files.append(os.path.relpath(d, L))
    parts.append(f'\nThe project (tree.zip: its own files; recipe.json): {a.get("name", "")}'
                 f'\n  {a.get("licence", "its own licence")}' + (f': {", ".join(files)}' if files else '') + '.')
    with open(os.path.join(L, 'THIRD_PARTY.txt'), 'w') as f:
        f.write('\n'.join(parts) + '\n')


def main():
    ap = argparse.ArgumentParser(usage=__doc__)
    for k in ('--project', '--recipe', '--pyodide', '--clang', '--vasm-archive', '--out'):
        ap.add_argument(k, required=True)
    ap.add_argument('--tool', action='append', default=[], help='NAME=FILE.wasm, for each tool the recipe names')
    ap.add_argument('--tool-license', action='append', default=[], help='NAME=FILE, each tool\'s licence text')
    ap.add_argument('--vasm-archive-sha256')
    ap.add_argument('--wheels', help='the folder of the recipe\'s package wheels (default: --pyodide\'s)')
    a = ap.parse_args()
    out = os.path.abspath(a.out)
    if os.path.commonpath([out, os.path.dirname(HERE)]) == os.path.dirname(HERE) and \
            not out.startswith(os.path.join(os.path.dirname(HERE), 'build') + os.sep):
        die('the site goes outside this repository (or into its build/)')
    recipe = json.load(open(a.recipe))
    for link in recipe.get('about', {}).get('links', []):
        if not (isinstance(link, dict) and set(link) == {'text', 'url'} and isinstance(link['text'], str)
                and link['text'] and isinstance(link['url'], str) and link['url'].startswith('https://')):
            die(f'about.links: {link!r}: each is {{"text": "...", "url": "https://..."}}')
    shutil.rmtree(out, ignore_errors=True)
    for d in ('pyodide', 'vasm', 'tools', 'licenses'):
        os.makedirs(os.path.join(out, d))
    for n in PAGE:
        shutil.copy2(os.path.join(SHELL, n), out)
    lock = json.load(open(os.path.join(a.pyodide, 'pyodide-lock.json')))
    for n in PYODIDE:
        shutil.copy2(os.path.join(a.pyodide, n), os.path.join(out, 'pyodide'))
    for p in recipe.get('packages', []):
        info = lock['packages'][p]
        src = os.path.join(a.wheels or a.pyodide, info['file_name'])
        if not os.path.exists(src):
            die(f'{src} missing (from Pyodide {lock["info"].get("version", "")}\'s release or CDN)')
        if sha256(src) != info['sha256']:
            die(f'{src}: not the SHA-256 the lock file gives')
        shutil.copy2(src, os.path.join(out, 'pyodide'))
    given = dict(t.split('=', 1) for t in a.tool)
    for name, info in sorted(recipe.get('tools', {}).items()):
        src = given.get(name) or die(f'the recipe names the tool {name}: give --tool {name}=FILE.wasm')
        if sha256(src) != info['sha256']:
            die(f'{src}: SHA-256 {sha256(src)}, not the one the recipe gives ({info["sha256"]})')
        shutil.copy2(src, os.path.join(out, 'tools', name + '.wasm'))
    vasm = vasm_archive(a.vasm_archive, a.vasm_archive_sha256, out)
    vasm['compiler'] = CLANG_VERSION
    trimmed = clang(a.clang, os.path.join(out, 'clang'))
    vasm['compiler_bytes'] = sum(os.path.getsize(os.path.join(out, 'clang', n)) for n in os.listdir(os.path.join(out, 'clang')))
    json.dump(vasm, open(os.path.join(out, 'vasm.json'), 'w'), indent=1, sort_keys=True)
    shutil.copy2(a.recipe, os.path.join(out, 'recipe.json'))
    licences(out, os.path.abspath(a.project), recipe, lock, vasm, dict(t.split('=', 1) for t in a.tool_license))
    files = tree_zip(os.path.abspath(a.project), recipe['tree'], os.path.join(out, 'tree.zip'))
    open(os.path.join(out, '.nojekyll'), 'w').close()  # (GitHub Pages: the files as they are, no Jekyll)
    man = {}
    for d, _, fs in os.walk(out):
        for f in sorted(fs):
            p = os.path.join(d, f)
            man[os.path.relpath(p, out)] = {'bytes': os.path.getsize(p), 'sha256': sha256(p)}
    with open(os.path.join(out, 'manifest.json'), 'w') as f:
        json.dump({'pyodide': lock['info'], 'files': man}, f, indent=1, sort_keys=True)
    print(f'{out}: {len(man) + 1} files, {sum(v["bytes"] for v in man.values()):,} bytes (tree.zip: {files} files; '
          f'clang\'s resources cut to {trimmed:,} bytes; vasm\'s source: {vasm["archive"]})')


if __name__ == '__main__':
    main()
