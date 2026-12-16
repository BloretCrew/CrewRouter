#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$ROOT"
if [ -z "${BLORA_BIN:-}" ]; then
  cargo build -p blora-cli --quiet
  BLORA_BIN="$ROOT/target/debug/blora"
fi
PYTHON=${PYTHON:-python3}
BLORA_BIN="$BLORA_BIN" PYTHONPATH="$ROOT/sdks/python" \
  "$PYTHON" -m unittest discover -s sdks/python/tests -v
wheel_dir=$(mktemp -d)
trap 'rm -rf "$wheel_dir"' EXIT
"$PYTHON" -m pip wheel --no-deps --wheel-dir "$wheel_dir" "$ROOT/sdks/python"
"$PYTHON" - "$wheel_dir"/blora_agent_sdk-*.whl <<'PY'
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1]) as wheel:
    assert {"blora_agent/py.typed", "blora_agent/__init__.pyi", "blora_agent/local.pyi"} <= set(wheel.namelist())
    assert not any(name.startswith("blora_agent/_cli/") for name in wheel.namelist())
PY
