#!/usr/bin/env bash
# M-23: Check that root package.json version matches all pyproject.toml versions.
# Exit non-zero if any mismatch is found.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

python3 - "$REPO_ROOT" <<'PYTHON'
import json
from pathlib import Path
import sys
import tomllib

root = Path(sys.argv[1])
version = json.loads((root / 'package.json').read_bytes())['version']
for path in sorted((root / 'packages').glob('*/pyproject.toml')):
    project = tomllib.loads(path.read_text(encoding='utf-8')).get('project')
    if project is None:
        continue
    observed = project.get('version')
    if version != observed:
        sys.exit(f"Version mismatch in {path}: {observed!r}, expected {version}")
    print(f"{path.parent.name}: {version}")
PYTHON
