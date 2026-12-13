<img src="ico.png" width="128" alt="CrewRouter" align="left" />
<div align="center">
  <h1>CrewRouter</h1>
  <p>A self-hosted API gateway for AI models</p>
  <p>English · <a href="README/README.zh-CN.md">简体中文</a></p>
</div>
<br clear="all" />

<div align="center">

[![Build & Release](https://github.com/BloretCrew/CrewRouter/actions/workflows/build-docker.yml/badge.svg)](https://github.com/BloretCrew/CrewRouter/actions/workflows/build-docker.yml)
![Repository size](https://img.shields.io/github/repo-size/BloretCrew/CrewRouter?style=social&label=Repository%20size)
![Stars](https://img.shields.io/github/stars/BloretCrew/CrewRouter?style=social&label=Stars)
![License](https://img.shields.io/github/license/BloretCrew/CrewRouter?label=License)
[![Latest version](https://img.shields.io/github/v/release/BloretCrew/CrewRouter?label=Latest%20version)](https://github.com/BloretCrew/CrewRouter/releases)
![Docker](https://img.shields.io/badge/Docker-detritalw%2Fcrewrouter-2496ED?logo=docker&logoColor=white)

[Demo](https://crewrouter.bloret.net/) · [Deployment](docs/deployment.md) · [API](docs/API.md) · [GitHub Releases](https://github.com/BloretCrew/CrewRouter/releases)

</div>

---

CrewRouter is an AI model gateway built for teams. Provider configuration is separate from user access: users can call models but cannot manage providers. It can also be used for personal deployments.

CrewRouter accepts OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Gemini `generateContent` and Interactions requests, then forwards them to configured upstream providers. Model aliases and routing rules can be configured per instance.

## Deployment

### Docker Compose

```bash
cp .env.example .env
# Edit .env and set the database credentials and CR_SESSION_SECRET
docker compose up -d
```

After startup, open `http://localhost:20003` to complete the initial setup. The image is published on [Docker Hub](https://hub.docker.com/r/detritalw/crewrouter). To upgrade, pull the new image and run `docker compose up -d` again. Docker deployments cannot be updated from the admin interface.

### Release package

Download the `crewrouter-direct` archive from [GitHub Releases](https://github.com/BloretCrew/CrewRouter/releases), extract it, and run:

```bash
cd crewrouter-direct
./start.sh
```

On first launch, the script prompts you to configure the database. This deployment method supports checking for and installing updates from the admin interface. See the [deployment guide](docs/deployment.md) for details.

### Run from source

Requires Node.js 20 or later and PostgreSQL 14 or later.

```bash
npm install
cp config.example.json config.json
# Edit config.json and set the database connection and app.sessionSecret
npm run init-db
npm start
```

The default port is `20003`. For development, run `npm run dev`.

## API usage

Create an API Key in the console and configure a model. Then set the client's API URL to your CrewRouter instance. This example uses the OpenAI Chat Completions API:

```bash
curl https://your-host/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4.1",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'
```

Claude Code, Codex, Cursor, OpenCode, Gemini CLI, Cherry Studio, and other clients can connect using their API URL and authentication settings. Supported request fields depend on the API protocol and upstream model.

## Editions and configuration

During initial setup, select `personal` or `team`. The selection is stored in the database and cannot be changed through the UI or environment variables after initialization. You can set `CR_EDITION=personal` or `CR_EDITION=team` before the first startup. The Personal edition does not provide team-management APIs; the server enforces access checks.

Desktop Local is a local runtime and is separate from the server's Personal or Team edition. PassPort sign-in requires an application-specific ID and Secret; sign-in remains unavailable until they are configured. See the [Desktop README](CrewRouter-Desktop/README.md) for configuration.

Configuration can be set in `config.json` or, for Docker deployments, with environment variables. Common settings:

| Setting | Description |
|---------|-------------|
| `app.port` / `CR_APP_PORT` | Listening port; defaults to `20003` |
| `app.sessionSecret` / `CR_SESSION_SECRET` | Session secret; set a random value before deployment |
| `database.*` / `CR_DB_*` | PostgreSQL connection settings |
| `CR_ENABLE_KEY_SCRIPTS` | Allow provider key refresh scripts; disabled by default |
| `CR_ENABLE_CUSTOM_QUOTA_SCRIPTS` | Allow custom quota scripts; disabled by default |

Review scripts, request destinations, and any data they send before enabling them. See [`config.example.json`](config.example.json) and the [deployment guide](docs/deployment.md) for other settings.

A self-hosted instance does not send usage statistics until an administrator authorizes it. Once enabled, it sends aggregated usage data without usernames, IP addresses, API keys, or request contents. Reporting can be disabled in the admin interface; demo mode does not report statistics. See the [deployment guide](docs/deployment.md) for configuration details.

## CLI and SDK

The repository includes the `cr` command-line tool and TUI. In a development checkout, run `npm link` to install the command:

```bash
npm link
cr
```

The beta Node/TypeScript SDK is available on npm:

```bash
npm install @bloret-crew/crewrouter-sdk@beta
```

See the [CLI documentation](docs/cli.md) and [SDK documentation](docs/sdk/README.md).

## Documentation

- [Deployment](docs/deployment.md)
- [API overview](docs/API.md) · [API reference](docs/api/reference.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Integration](docs/integration-guide.md)
- [CLI](docs/cli.md) · [SDK](docs/sdk/README.md)
- [27.0 Beta release notes](docs/release-27.0-beta.md)
- [Plugin security](docs/plugin-security.md)
- [Model attribution](docs/lm-detector.md)

## Development

```bash
npm install
npm run dev
npm run test:cli
```

Use a separate configuration and database for database tests; do not connect them to a production instance. See [`package.json`](package.json) for test scripts and prerequisites.

## License

CrewRouter is licensed under [GNU GPL v3.0](LICENSE). The interface uses [Fluent UI System Icons](https://github.com/microsoft/fluentui-system-icons), published by Microsoft under the MIT License.

## Star history

<a href="https://www.star-history.com/?repos=BloretCrew%2FCrewRouter&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=BloretCrew/CrewRouter&type=date&theme=dark&legend=top-left&sealed_token=gDkqatDM5Ka6TX7FpWQMrcOXfNeET4bgBmkENnA7yEBWsOIy2qQqiWZwxph9Ef7FB14DjI78qHbm8FgyMZbeYnv5aVqd__pUj32lYzFtF-4yZ8kSe4ce9xeKhuzIxfi0UD771HT8j-BywaTEI2IprhWPnprvfdiYImjrIGHQ_IOYdVc2qx9KROMEJzEG" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=BloretCrew/CrewRouter&type=date&legend=top-left&sealed_token=gDkqatDM5Ka6TX7FpWQMrcOXfNeET4bgBmkENnA7yEBWsOIy2qQqiWZwxph9Ef7FB14DjI78qHbm8FgyMZbeYnv5aVqd__pUj32lYzFtF-4yZ8kSe4ce9xeKhuzIxfi0UD771HT8j-BywaTEI2IprhWPnprvfdiYImjrIGHQ_IOYdVc2qx9KROMEJzEG" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=BloretCrew/CrewRouter&type=date&legend=top-left&sealed_token=gDkqatDM5Ka6TX7FpWQMrcOXfNeET4bgBmkENnA7yEBWsOIy2qQqiWZwxph9Ef7FB14DjI78qHbm8FgyMZbeYnv5aVqd__pUj32lYzFtF-4yZ8kSe4ce9xeKhuzIxfi0UD771HT8j-BywaTEI2IprhWPnprvfdiYImjrIGHQ_IOYdVc2qx9KROMEJzEG" />
 </picture>
</a>

## Links

[CrewRouter on GitHub](https://github.com/BloretCrew/CrewRouter) · [Website](https://crewrouter.bloret.net/) · [QQ group](https://qm.qq.com/q/kEt8fb41wc) · [LinuxDo](https://linux.do/)
