"""The sample's helper: the SHA-1 of a file, printed."""
import hashlib
import sys

print(hashlib.sha1(open(sys.argv[1], 'rb').read()).hexdigest(), sys.argv[1])
