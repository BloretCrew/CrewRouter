#!/bin/sh
set -eu

: "${BLORA_HOME:=/data/home}"
: "${XDG_CONFIG_HOME:=$BLORA_HOME/.config}"
: "${HOME:=$BLORA_HOME}"
: "${BLORA_CONNECTOR_CONFIG:=$XDG_CONFIG_HOME/blora/connector.json}"
# 会话级交互终端需要 daemon 显式声明 terminal.pty；置 0 可关闭。
: "${BLORA_CONNECTOR_PTY:=1}"
export BLORA_HOME XDG_CONFIG_HOME HOME BLORA_CONNECTOR_CONFIG BLORA_CONNECTOR_PTY

mkdir -p "$BLORA_HOME" "$XDG_CONFIG_HOME/blora" /workspace

if [ ! -s "$BLORA_CONNECTOR_CONFIG" ]; then
  if [ -z "${CR_PAIR_CODE:-}" ]; then
    echo "cloud-agent: missing $BLORA_CONNECTOR_CONFIG and CR_PAIR_CODE" >&2
    exit 2
  fi
  pair_json=$(curl -fsS -X POST "${CR_SERVER:-https://router.bloret.net}/api/connectors/pair" \
    -H 'Content-Type: application/json' \
    --data "{\"code\":\"${CR_PAIR_CODE}\",\"name\":\"${CR_WORKER_NAME:-Cloud Sandbox}\",\"platform\":\"podman\",\"version\":\"cr-cloud-agent\"}")
  connector_id=$(printf '%s' "$pair_json" | jq -er '.connectorId')
  connector_token=$(printf '%s' "$pair_json" | jq -er '.token')
  connector_ws=$(printf '%s' "$pair_json" | jq -er '.wsUrl')
  paired_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  umask 077
  jq -n \
    --arg server "${CR_SERVER:-https://router.bloret.net}" \
    --arg ws "$connector_ws" \
    --arg id "$connector_id" \
    --arg name "${CR_WORKER_NAME:-Cloud Sandbox}" \
    --arg token "$connector_token" \
    --arg at "$paired_at" \
    '{server:$server,wsUrl:$ws,connectorId:$id,name:$name,token:$token,pairedAt:$at}' \
    > "$BLORA_CONNECTOR_CONFIG"
  chmod 600 "$BLORA_CONNECTOR_CONFIG"
fi

# detached 运行时 stdin 是关闭的，daemon 读到 EOF 会立刻优雅退出，容器随之停止。
# 用 FIFO 保持 stdin 常开，并让 daemon 直接充当 PID 1：daemon 退出时容器也退出。
fifo=/tmp/blora-stdin
rm -f "$fifo"
mkfifo "$fifo"
sleep infinity > "$fifo" &

exec /usr/local/bin/blora --home "$BLORA_HOME" daemon start \
  --bind 127.0.0.1:0 \
  --workspace /workspace < "$fifo"