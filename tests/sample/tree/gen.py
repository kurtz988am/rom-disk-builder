"""The sample's step 1: inputs/original.dat -> build/data.s (each byte XOR $5A, as dc.b lines)."""
import os
import sys

src, dst = sys.argv[1], sys.argv[2]
data = open(src, 'rb').read()
os.makedirs(os.path.dirname(dst), exist_ok=True)
with open(dst, 'w') as f:
    f.write('; made by gen.py\n')
    for i in range(0, len(data), 16):
        f.write('\tdc.b\t' + ','.join('$%02x' % (b ^ 0x5A) for b in data[i:i + 16]) + '\n')
print(f'gen: {len(data)} bytes -> {dst}')
