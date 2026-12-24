"""The sample's step 2: src/main.s (with build/data.s) assembled by vasm, packed by zx0, and its SHA-1 written by
sum.py run as a Python process of its own (in the browser: the shim's nested run)."""
import subprocess
import sys

subprocess.run(['tools/bin/vasmm68k_mot', '-quiet', '-Fbin', '-o', 'build/out.bin', 'src/main.s'], check=True)
subprocess.run(['tools/bin/zx0', '-f', 'build/out.bin', 'build/out.zx0'], check=True, stdout=subprocess.DEVNULL)
r = subprocess.run([sys.executable, 'sum.py', 'build/out.zx0'], capture_output=True, text=True, check=True)
open('build/out.sha1', 'w').write(r.stdout)
print('asm:', r.stdout.strip())
