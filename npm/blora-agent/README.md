# @bloret-crew/blora-agent

Blora Agent CLI installer and built-in CrewRouter connector for Linux, macOS, and Windows.

## Install

```bash
npm install -g @bloret-crew/blora-agent
blora --help
```

The package downloads the matching `blora` executable from the GitHub release for the package version. Set `BLORA_SKIP_BINARY_DOWNLOAD=1` when creating a package archive without downloading a binary.

## CrewRouter Connector Quickstart

Install a single package and use only the `blora` command:

```bash
npm install -g @bloret-crew/blora-agent
blora daemon start --background
blora connect pair --server https://crew.example.com --code <PAIRING_CODE> --name my-workstation
blora connect start --background
```

### Connector Commands

- `blora connect pair --server <url> --code <code> [--name <name>]` — Pair with CrewRouter and save credentials (`0600`). Does not auto-connect by default.
- `blora connect start [--background]` — Attach to the local loopback daemon and connect outbound to CrewRouter with exponential backoff + jitter on reconnect.
- `blora connect stop` — Gracefully stop the background connector process.
- `blora connect status` — Show pairing config, background process PID/log status, and local daemon reachability.
- `blora connect doctor` — Verify Node.js version, `0600` config permissions, token presence, WebSocket URL, and local daemon capabilities.
- `blora connect logout` — Remove local connector credentials (`~/.config/blora/connector.json`).

`blora-connector` is retained as a compatibility alias for `blora connect`.

### Security Model

- The local daemon remains bound to loopback only (`127.0.0.1` / `[::1]`).
- Connector `crc_` tokens are stored in `~/.config/blora/connector.json` (`0600`) and kept separate from the daemon control token.
- Revoking or rotating a connector token disconnects immediately without reconnecting.
- Disconnecting denies pending approvals/inputs and marks interrupted runs as `interrupted` without automatic replay.

Blora Agent is a local-first Code, Work, and Agent harness. See the [main repository](https://github.com/BloretCrew/Blora-Agent) for configuration, providers, security, and usage.

## License

GPL-3.0-or-later. The full license is included in this package and in the repository.
