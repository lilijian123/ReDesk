#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export REDESK_PYTHON="${REDESK_PYTHON:-$PWD/.venv-linux/bin/python}"
exec ./frontend/node_modules/.bin/tauri dev --no-dev-server --no-watch "$@"
