#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export REDESK_PYTHON="${REDESK_PYTHON:-$PWD/.venv-linux/bin/python}"
export TAURI_FRONTEND_PATH="$PWD/frontend"
exec ./frontend/node_modules/.bin/tauri dev "$@"
