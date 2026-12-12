#!/bin/sh
set -eu

# Build and run one isolated Blora cloud agent worker on this host.
# Run as root on the worker machine (podman is used without a socket).
#
# Required on first start:
#   CR_PAIR_CODE      one-time code from server/scripts/provision-cloud-worker.js
# Optional:
#   CR_PROVIDER_CONFIG  path to the crewrouter.json written by the provisioner
#   CR_SERVER           default https://router.bloret.net
#   CR_WORKER_NAME      default 云端沙箱
#   BLORA_BIN           default /root/work/Blora-Agent/target/debug/blora
#   WORKER_ROOT         default /var/lib/cr-cloud-agent

WORKER_ROOT=${WORKER_ROOT:-/var/lib/cr-cloud-agent}
BLORA_BIN=${BLORA_BIN:-/root/work/Blora-Agent/target/debug/blora}
IMAGE=${IMAGE:-cr-cloud-agent:local}
NAME=${NAME:-cr-cloud-agent}
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

mkdir -p "$WORKER_ROOT/home/.config/blora" "$WORKER_ROOT/workspace"
chown -R 1000:1000 "$WORKER_ROOT/home" "$WORKER_ROOT/workspace"
chmod 700 "$WORKER_ROOT/home/.config" 2>/dev/null || true

if [ -n "${CR_PROVIDER_CONFIG:-}" ]; then
  install -m 0600 -o 1000 -g 1000 "$CR_PROVIDER_CONFIG" \
    "$WORKER_ROOT/home/.config/blora/crewrouter.json"
fi

if ! podman image exists "$IMAGE"; then
  [ -x "$BLORA_BIN" ] || { echo "blora binary not found: $BLORA_BIN" >&2; exit 1; }
  BUILD_DIR=$(mktemp -d)
  trap 'rm -rf "$BUILD_DIR"' EXIT
  cp "$SCRIPT_DIR/Containerfile" "$SCRIPT_DIR/entrypoint.sh" "$BUILD_DIR/"
  cp "$BLORA_BIN" "$BUILD_DIR/blora"
  podman build -t "$IMAGE" -f "$BUILD_DIR/Containerfile" "$BUILD_DIR"
fi

podman rm -f "$NAME" >/dev/null 2>&1 || true

exec podman run --rm --name "$NAME" \
  --user 1000:1000 \
  --read-only \
  --tmpfs /tmp:rw,size=256m \
  --tmpfs /run:rw,size=64m \
  --volume "$WORKER_ROOT/home:/data/home:rw,Z" \
  --volume "$WORKER_ROOT/workspace:/workspace:rw,Z" \
  --env HOME=/data/home \
  --env BLORA_HOME=/data/home \
  --env XDG_CONFIG_HOME=/data/home/.config \
  --env BLORA_CONNECTOR_CONFIG=/data/home/.config/blora/connector.json \
  --env CR_SERVER="${CR_SERVER:-https://router.bloret.net}" \
  --env CR_WORKER_NAME="${CR_WORKER_NAME:-云端沙箱}" \
  --env CR_PAIR_CODE="${CR_PAIR_CODE:-}" \
  --memory=768m \
  --cpus=1 \
  --pids-limit=256 \
  --cap-drop=ALL \
  --security-opt no-new-privileges \
  "$IMAGE"
