#!/usr/bin/env python3
"""Local numeric projection shared with the optional reviewer."""
from pathlib import Path
import json,sys
sys.path.insert(0,str(Path.home()/'.local/state/wb-headless'))
from reviewer import snapshot
print(json.dumps(snapshot(),indent=2))
