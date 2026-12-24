"""The sample's step 3: four parts of build/out.bin packed by zx0 in a concurrent.futures pool, each into files
of temporary names (in the browser the pooled calls run in the engine's workers, and the step runs twice). Each
part's packing is kept in build/zcache by its data's SHA-1 (the recipe's persist: in the browser it is kept
between visits), so a part packed before is not packed again."""
import concurrent.futures as cf
import hashlib
import os
import subprocess

data = open('build/out.bin', 'rb').read()
os.makedirs('build/parts', exist_ok=True)
os.makedirs('build/zcache', exist_ok=True)


def pack(i):
    raw = data[i::4] * (8 + i)
    kept = f'build/zcache/{hashlib.sha1(raw).hexdigest()}.zx0'
    if not os.path.exists(kept):
        tag = f'{os.getpid()}-{os.urandom(3).hex()}'
        src, dst = f'build/parts/{i}.{tag}.raw', f'build/parts/{i}.{tag}.zx0'
        open(src, 'wb').write(raw)
        try:
            subprocess.run(['tools/bin/zx0', '-f', src, dst], check=True, stdout=subprocess.DEVNULL)
        finally:
            os.remove(src)
        os.replace(dst, kept)
    return open(kept, 'rb').read()


with cf.ThreadPoolExecutor(4) as ex:
    parts = list(ex.map(pack, range(4)))
open('build/parts.bin', 'wb').write(b''.join(len(p).to_bytes(4, 'big') + p for p in parts))
print('pack:', [len(p) for p in parts])
