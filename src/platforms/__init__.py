import sys

if sys.platform.startswith('linux'):
    from . import linux as system
else:
    from . import common as system
