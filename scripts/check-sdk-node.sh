#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$ROOT"
if [ -z "${BLORA_BIN:-}" ]; then
  cargo build -p blora-cli --quiet
  BLORA_BIN="$ROOT/target/debug/blora"
fi
BLORA_BIN="$BLORA_BIN" BLORA_DAEMON_BIN="${BLORA_DAEMON_BIN:-$BLORA_BIN}" node --test sdks/node/test/*.test.js
(cd sdks/node && npm pack --dry-run)
(cd npm/blora-agent && npm test && npm pack --dry-run)
