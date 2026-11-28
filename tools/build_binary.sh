#!/bin/sh
# Build the single-file TaskLight CLI binary from this checkout.
#
# Usage: tools/build_binary.sh
#
# Output: dist/tasklight, a one-file executable for this host's platform
# (Linux on the build machine's Python 3.12). The binary needs no checkout,
# no node_modules and no PYTHONPATH at run time: templates, extension
# manifests, schemas and README.md ride along as bundle data.
#
# The spec (tools/tasklight.spec) and the routing entry point
# (tools/tasklight_entry.py) are repo files, so this script reproduces the
# build from a clean checkout in one command. The build-only virtual
# environment is created on demand and reused on later runs.
set -eu

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
cd "$repo_root"

if [ ! -x .venv-build/bin/python ] && [ ! -x .venv-build/Scripts/python.exe ]; then
    python3 -m venv .venv-build
    .venv-build/bin/python -m pip install --disable-pip-version-check pyinstaller
fi

.venv-build/bin/python -m PyInstaller --noconfirm --clean \
    --distpath dist --workpath build/pyinstaller tools/tasklight.spec

echo "Binary: dist/tasklight"
