#!/bin/sh
set -eu

: "${BLORA_HOME:=/data/home}"
: "${XDG_CONFIG_HOME:=$BLORA_HOME/.config}"
: "${HOME:=$BLORA_HOME}"
: "${BLORA_CONNECTOR_CONFIG:=$XDG_CONFIG_HOME/blora/connector.json}"
export BLORA_HOME XDG_CONFIG_HOME HOME BLORA_CONNECTOR_CONFIG

mkdir -p "$BLORA_HOME" "$XDG_CONFIG_HOME/blora" /workspace

if [ ! -s "$BLORA_CONNECTOR_CONFIG" ]; then
  if [ -z "${CR_PAIR_CODE:-}" ]; then
    echo "cloud-agent: missing $BLORA_CONNECTOR_CONFIG and CR_PAIR_CODE" >&2
    exit 2
  fi
  /usr/local/bin/blora --home "$BLORA_HOME" connect pair \
    --server "${CR_SERVER:-https://router.bloret.net}" \
    --code "$CR_PAIR_CODE" \
    --name "${CR_WORKER_NAME:-Cloud Sandbox}"
fi

exec /usr/local/bin/blora --home "$BLORA_HOME" daemon start \
  --bind 127.0.0.1:0 \
  --workspace /workspace
