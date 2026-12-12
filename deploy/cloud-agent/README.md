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
768 MiB memory and one CPU.

## Limits and security

- The container shares the host kernel. Use a dedicated host or a microVM
  runtime when users are not mutually trusted.
- The agent can read its own home, including the connector and provider
  credentials. Use a scoped, revocable API key and a dedicated connector; do not
  reuse a personal OAuth token.
- Run one worker per trust boundary. Do not share a workspace between users.
- The agent has network access by default. Add egress filtering before exposing
  this to untrusted users.
