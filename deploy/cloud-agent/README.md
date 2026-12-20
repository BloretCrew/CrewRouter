# Cloud agent worker

Runs one isolated Blora daemon in a Podman container and connects it to
CrewRouter as a normal connector. CrewRouter stays on its own server; the agent
tools execute only inside this container and its `/workspace` volume.

## Provision

On the CrewRouter server:

```sh
node server/scripts/provision-cloud-worker.js \
  --user-id 1 \
  --name "云端沙箱" \
  --provider-out /root/.config/blora/cloud-agent-crewrouter.json \
  --code-out /root/.config/blora/cloud-agent-pairing-code
```

This creates a scoped API key for the worker's model calls and a one-time
connector pairing code. Both files are `0600`; the command does not print the
secrets. Copy them to the worker host and restrict access.

## Run

On the worker host:

```sh
CR_PROVIDER_CONFIG=/root/.config/blora/cloud-agent-crewrouter.json \
CR_PAIR_CODE="$(cat /root/.config/blora/cloud-agent-pairing-code)" \
  sh deploy/cloud-agent/run-worker.sh
```

The first start pairs the connector and writes
`/var/lib/cr-cloud-agent/home/.config/blora/connector.json`. Later starts reuse
it. The container runs with a read-only root filesystem, no host mounts other
than the agent home and workspace, dropped capabilities, `no-new-privileges`,
an independent host UID/GID mapping per worker, a 0700 host directory tree,
768 MiB memory and one CPU.

## Modes and workspace quota

CrewRouter provisions two modes:

- `light`: enables network tools (`BLORA_NETWORK=1`) and writes a Blora user
  permission rule file (`/data/home/permissions.json`) that denies local
  file, shell, execution, automation and MCP/plugin tools. Deny rules still
  apply in `bypassPermissions`.
- `sandbox`: writes an empty rule file so file and command tools are allowed.

`workspace_quota_mb > 0` enforces the workspace cap with an XFS project quota
on the worker host; `0` means unlimited. The host must have an XFS filesystem
mounted with `prjquota`/`pquota`, the `xfs_quota` tool installed, and project
IDs `1000000 + userId` left free. Provisioning fails with an explicit error if
the quota cannot be applied. Provisioning also removes stale connector and
provider secret files and teardown deletes them from the worker host.

For a non-root SSH host user (for example `detrital@detrital-cloud`), set
`CR_CLOUD_AGENT_ROOTLESS=1` and point `CR_CLOUD_AGENT_ROOT` at a directory the
user owns. Rootless workers use `podman --userns=keep-id` instead of per-worker
host UID maps and cannot apply XFS project quota, so set the workspace quota to
`0` (unlimited) on such hosts.

## Run as a service

Install the scripts under `/opt/cr-cloud-agent`, then:

```sh
install -m 0644 deploy/cloud-agent/cr-cloud-agent.service /etc/systemd/system/
install -d -m 0755 /etc
cat > /etc/cr-cloud-agent.env <<'EOF'
CR_PROVIDER_CONFIG=/root/.config/blora/cloud-agent-crewrouter.json
CR_PAIR_CODE=REPLACE_WITH_ONE_TIME_CODE
CR_SERVER=https://router.bloret.net
CR_WORKER_NAME=云端沙箱
WORKER_ROOT=/var/lib/cr-cloud-agent
BLORA_BIN=/opt/cr-cloud-agent/blora
EOF
chmod 0600 /etc/cr-cloud-agent.env
systemctl daemon-reload
systemctl enable --now cr-cloud-agent.service
```

Prebuild the image before enabling the service, or place the `blora` binary at
`BLORA_BIN` so the first start can build it. Remove `CR_PAIR_CODE` from the
environment file after the connector config has been written.


## Limits and security

- The container shares the host kernel. Use a dedicated host or a microVM
  runtime when users are not mutually trusted.
- The agent can read its own home, including the connector and provider
  credentials. Use a scoped, revocable API key and a dedicated connector; do not
  reuse a personal OAuth token. Teardown removes the connector and provider
  files from disk, but the agent still shares its UID inside its own container.
- Run one worker per trust boundary. Do not share a workspace between users.
  Each worker maps container uid 1000 to a distinct host uid range so host
  directories are not mutually readable.
- The agent has network access by default. Add egress filtering before exposing
  this to untrusted users.

## 管理后台向导

管理员可在「系统设置 → Blora Agent → 云端沙箱宿主」完成宿主配置：输入 SSH 主机、探测系统与 Podman、确认主机密钥指纹、保存配置、构建 Worker 镜像、验证容器运行环境，并可一键重建已启用用户的 Worker。宿主配置保存在 `settings.cloud_agent_host`，保存后立即生效；未保存时继续使用 `CR_CLOUD_AGENT_*` 环境变量。
