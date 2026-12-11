#!/usr/bin/env python3
"""Stamp a new version on every CSS/JS URL so browsers never use stale files after a deploy.

GitHub Pages lets browsers cache files for 10 minutes; changing the URL (?v=...) forces a fresh download.
Run before each commit:  python3 tools/bump-version.py
"""
import re, time, pathlib

root = pathlib.Path(__file__).resolve().parent.parent
v = time.strftime('%Y%m%d%H%M%S')

def stamp(text):
    # href/src of local css/js, and ES module imports of local .js files
    text = re.sub(r'((?:href|src)="(?:css|js|vendor)/[^"?]+\.(?:css|js))(\?v=\w+)?"', rf'\1?v={v}"', text)
    text = re.sub(r"(from '\./[\w-]+\.js)(\?v=\w+)?'", rf"\1?v={v}'", text)
    return text

for p in [root / 'index.html', *sorted((root / 'js').glob('*.js'))]:
    p.write_text(stamp(p.read_text()))

sw = root / 'sw.js'
s = sw.read_text()
s = re.sub(r"const VERSION = '\w+';", f"const VERSION = '{v}';", s)
sw.write_text(s)
print('version', v)
