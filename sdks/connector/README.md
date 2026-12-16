# @bloret-crew/blora-connector

> **Deprecated.** Install `@bloret-crew/blora-agent-sdk` and use its bundled
> `blora-connector` binary. This package forwards to the SDK CLI and will stop
> receiving releases after `27.0.0-beta.5`.

## Install

```bash
npm install -g @bloret-crew/blora-agent-sdk@beta
```

## Quick Start

1. Start your local Blora Daemon (the connector never auto-starts it):

```bash
blora daemon start --background
```

2. Generate a pairing code in the CrewRouter Web UI, then pair this machine:

```bash
blora-connector pair --server https://crew.example.com --code <PAIRING_CODE> --name my-workstation
```

3. Start the connector:

```bash
blora-connector start
```

## Commands

- `blora-connector pair --server <https://...> --code <code> [--name <name>]` — Exchange a CrewRouter pairing code for a connector token and save config (`0600`).
- `blora-connector start` — Attach to the local Daemon and connect outbound to CrewRouter with exponential backoff + jitter on reconnect.
- `blora-connector status` — Show pairing status (token prefix only) and check local Daemon reachability.
- `blora-connector doctor` — Verify Node.js version, config permissions, token presence, WebSocket URL, and Daemon capabilities.
- `blora-connector logout` — Remove local connector credentials (`~/.config/blora/connector.json`).

See the [SDK README](https://github.com/BloretCrew/Blora-Agent/blob/main/sdks/node/README.md) and the
[connector protocol](https://github.com/BloretCrew/Blora-Agent/blob/main/docs/protocols/connector.md)
for full documentation.

## License

GPL-3.0-or-later. See `LICENSE`.