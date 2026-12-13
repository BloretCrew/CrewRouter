<img src="../ico.png" width="128" alt="CrewRouter" align="left" />
<div align="center">
  <h1>CrewRouter</h1>
  <p>自托管的 AI 模型 API 网关</p>
  <p>简体中文 · <a href="../README.md">English</a></p>
</div>
<br clear="all" />

<div align="center">

[![Build & Release](https://github.com/BloretCrew/CrewRouter/actions/workflows/build-docker.yml/badge.svg)](https://github.com/BloretCrew/CrewRouter/actions/workflows/build-docker.yml)
![仓库大小](https://img.shields.io/github/repo-size/BloretCrew/CrewRouter?style=social&label=%E4%BB%93%E5%BA%93%E5%A4%A7%E5%B0%8F)
![星标数](https://img.shields.io/github/stars/BloretCrew/CrewRouter?style=social&label=%E6%98%9F%E6%A0%87)
![许可证](https://img.shields.io/github/license/BloretCrew/CrewRouter?label=License)
[![最新版本](https://img.shields.io/github/v/release/BloretCrew/CrewRouter?label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC)](https://github.com/BloretCrew/CrewRouter/releases)
![Docker](https://img.shields.io/badge/Docker-detritalw%2Fcrewrouter-2496ED?logo=docker&logoColor=white)

[演示站](https://crewrouter.bloret.net/) · [部署](../docs/deployment.md) · [API](../docs/API.md) · [GitHub Releases](https://github.com/BloretCrew/CrewRouter/releases)

</div>

---

CrewRouter 是为团队精心打造的 AI 模型网关。供应商与用户之间相互隔离设计，用户可访问，但不可控制。它同时适用于个人使用。

CrewRouter 接受 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages，以及 Gemini `generateContent` 和 Interactions 请求，并将请求转发给配置的上游。模型别名和路由规则可在实例中配置。

## 部署

### Docker Compose

```bash
cp .env.example .env
# 编辑 .env，设置数据库凭据和 CR_SESSION_SECRET
docker compose up -d
```

启动后访问 `http://localhost:20003` 完成初始化。镜像发布在 [Docker Hub](https://hub.docker.com/r/detritalw/crewrouter)。升级时拉取新镜像并重新运行 `docker compose up -d`；Docker 部署不支持从管理界面更新。

### 发布包

从 [GitHub Releases](https://github.com/BloretCrew/CrewRouter/releases) 下载 `crewrouter-direct` 压缩包，解压并运行：

```bash
cd crewrouter-direct
./start.sh
```

首次启动会提示配置数据库。此部署方式可从管理界面检查和安装更新，详见[部署文档](../docs/deployment.md)。

### 从源码运行

需要 Node.js 20 或更高版本，以及 PostgreSQL 14 或更高版本。

```bash
npm install
cp config.example.json config.json
# 编辑 config.json，填写数据库连接信息和 app.sessionSecret
npm run init-db
npm start
```

服务默认使用 `20003` 端口。开发时可以运行 `npm run dev`。

## 调用 API

在控制台创建 API Key 并配置好模型后，将客户端的 API 地址设为 CrewRouter 地址。以下示例使用 OpenAI Chat Completions 接口：

```bash
curl https://your-host/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4.1",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'
```

Claude Code、Codex、Cursor、OpenCode、Gemini CLI、Cherry Studio 等客户端可通过相应的 API 地址和认证配置连接。具体支持的请求字段取决于 API 协议和上游模型。

## 版本和配置

首次初始化时选择 `personal` 或 `team`。选择保存在数据库中，初始化后不能通过界面或环境变量切换。也可以在首次启动前设置 `CR_EDITION=personal` 或 `CR_EDITION=team`。Personal 版不提供团队管理接口；服务端会检查接口权限。

Desktop Local 是本机运行模式，与服务端的 Personal/Team 版本无关。PassPort 登录需要配置应用自己的 ID 和 Secret；未配置时登录不可用。配置方式见 [Desktop README](../CrewRouter-Desktop/README.md)。

配置可写入 `config.json`，Docker 部署也可以使用环境变量。常用设置：

| 配置 | 说明 |
|------|------|
| `app.port` / `CR_APP_PORT` | 监听端口，默认 `20003` |
| `app.sessionSecret` / `CR_SESSION_SECRET` | Session 密钥，部署时请设置为随机值 |
| `database.*` / `CR_DB_*` | PostgreSQL 连接参数 |
| `CR_ENABLE_KEY_SCRIPTS` | 允许运行供应商密钥刷新脚本，默认关闭 |
| `CR_ENABLE_CUSTOM_QUOTA_SCRIPTS` | 允许运行自定义额度查询脚本，默认关闭 |

启用脚本前，请检查其代码、请求地址以及会发送的数据。其他配置项见 [`config.example.json`](../config.example.json) 和[部署文档](../docs/deployment.md)。

自托管实例不会在管理员授权前发送统计数据。授权后发送匿名聚合的使用统计，不包含用户名、IP、API 密钥或请求正文。可在管理界面关闭；演示模式不会上报。配置说明见[部署文档](../docs/deployment.md)。

## CLI 和 SDK

仓库包含 `cr` 命令行工具和 TUI。在本地开发环境中运行 `npm link` 后可使用：

```bash
npm link
cr
```

Node/TypeScript SDK 的 beta 版本可从 npm 安装：

```bash
npm install @bloret-crew/crewrouter-sdk@beta
```

用法见 [CLI 文档](../docs/cli.md)和 [SDK 文档](../docs/sdk/README.md)。

## 文档

- [部署](../docs/deployment.md)
- [API 概览](../docs/API.md) · [API 参考](../docs/api/reference.md)
- [架构](../docs/ARCHITECTURE.md)
- [集成](../docs/integration-guide.md)
- [CLI](../docs/cli.md) · [SDK](../docs/sdk/README.md)
- [27.0 Beta 发布说明](../docs/release-27.0-beta.md)
- [插件安全](../docs/plugin-security.md)
- [模型归因](../docs/lm-detector.md)

## 开发

```bash
npm install
npm run dev
npm run test:cli
```

数据库测试应使用独立配置和数据库，不要连接生产实例。测试脚本和前置条件见 [`package.json`](../package.json)。

## 许可证

CrewRouter 使用 [GNU GPL v3.0](../LICENSE)。界面使用的 [Fluent UI System Icons](https://github.com/microsoft/fluentui-system-icons) 由 Microsoft 按 MIT License 发布。

## 星标历史

<a href="https://www.star-history.com/?repos=BloretCrew%2FCrewRouter&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=BloretCrew/CrewRouter&type=date&theme=dark&legend=top-left&sealed_token=gDkqatDM5Ka6TX7FpWQMrcOXfNeET4bgBmkENnA7yEBWsOIy2qQqiWZwxph9Ef7FB14DjI78qHbm8FgyMZbeYnv5aVqd__pUj32lYzFtF-4yZ8kSe4ce9xeKhuzIxfi0UD771HT8j-BywaTEI2IprhWPnprvfdiYImjrIGHQ_IOYdVc2qx9KROMEJzEG" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=BloretCrew/CrewRouter&type=date&legend=top-left&sealed_token=gDkqatDM5Ka6TX7FpWQMrcOXfNeET4bgBmkENnA7yEBWsOIy2qQqiWZwxph9Ef7FB14DjI78qHbm8FgyMZbeYnv5aVqd__pUj32lYzFtF-4yZ8kSe4ce9xeKhuzIxfi0UD771HT8j-BywaTEI2IprhWPnprvfdiYImjrIGHQ_IOYdVc2qx9KROMEJzEG" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=BloretCrew/CrewRouter&type=date&legend=top-left&sealed_token=gDkqatDM5Ka6TX7FpWQMrcOXfNeET4bgBmkENnA7yEBWsOIy2qQqiWZwxph9Ef7FB14DjI78qHbm8FgyMZbeYnv5aVqd__pUj32lYzFtF-4yZ8kSe4ce9xeKhuzIxfi0UD771HT8j-BywaTEI2IprhWPnprvfdiYImjrIGHQ_IOYdVc2qx9KROMEJzEG" />
 </picture>
</a>

## 相关链接

[CrewRouter - Github](https://github.com/BloretCrew/CrewRouter) [CrewRouter](https://crewrouter.bloret.net/) [QQ Discuss](https://qm.qq.com/q/kEt8fb41wc) [LinuxDo](https://linux.do/)