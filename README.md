<div align="center">
  <img src="ico.png" width="96" alt="CrewRouter" />

  # CrewRouter

  自托管的 AI 模型 API 网关

  [部署](docs/deployment.md) · [API](docs/API.md) · [命令行](docs/cli.md) · [GitHub Releases](https://github.com/BloretCrew/CrewRouter/releases)

  [![Build & Release](https://github.com/BloretCrew/CrewRouter/actions/workflows/build-docker.yml/badge.svg)](https://github.com/BloretCrew/CrewRouter/actions/workflows/build-docker.yml)
  [![最新版本](https://img.shields.io/github/v/release/BloretCrew/CrewRouter?label=release)](https://github.com/BloretCrew/CrewRouter/releases)
  [![许可证](https://img.shields.io/github/license/BloretCrew/CrewRouter)](LICENSE)
</div>

CrewRouter 将多个模型供应商接入一个 API 网关。客户端使用网关地址和 API Key 调用模型，供应商凭据保存在 CrewRouter 中。支持 OpenAI、Anthropic 和 Gemini API 格式，并可将请求转换为其他受支持的上游格式。

CrewRouter 适用于个人自托管，也提供团队管理功能。项目目前处于 **27.0 Beta** 阶段。

## 功能

- **统一模型入口**：连接 OpenAI、Anthropic、Gemini、DeepSeek 等供应商。
- **协议转换与路由**：兼容 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 和 Gemini API；支持模型别名、上游映射及路由规则。
- **密钥与访问管理**：创建客户端 API Key，配置可用模型、权限和限额；客户端无需接触上游密钥。
- **用量与成本统计**：查看请求、Token、延迟和费用，并按模型、Key 等维度筛选。
- **团队功能**：提供团队、用户组、权限和计费管理；具体能力取决于实例版本。
- **附加能力**：包括 Playground、Fusion 多模型请求、CLI/TUI、OAuth、插件及会话分析等。

可使用任何兼容上述 API 格式的客户端，例如 Claude Code、Codex、Cursor、OpenCode、Gemini CLI 和 Cherry Studio。通常只需将客户端的 `base_url` 指向 CrewRouter，并使用在控制台创建的 Key。

```bash
curl https://your-host/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4.1",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'
```

## 部署

### Docker Compose

```bash
cp .env.example .env
# 编辑 .env，设置数据库凭据和 CR_SESSION_SECRET 等必需配置
docker compose up -d
```

首次启动后访问 `http://localhost:20003`，并按页面提示完成初始化。镜像为 [`detritalw/crewrouter`](https://hub.docker.com/r/detritalw/crewrouter)；升级时拉取新镜像后重新运行 `docker compose up -d`。Docker 部署不支持在管理界面内一键更新。

### 发布包

从 [GitHub Releases](https://github.com/BloretCrew/CrewRouter/releases) 下载 `crewrouter-direct` 安装包，解压后运行：

```bash
./start.sh
```

首次运行会引导配置数据库并启动服务。该部署方式支持从管理界面检查和安装更新。更多说明见[部署指南](docs/deployment.md)。

### 从源码运行

需要 **Node.js 20 或更高版本**及 **PostgreSQL 14 或更高版本**。

```bash
npm install
cp config.example.json config.json
# 编辑 config.json，设置数据库连接和 app.sessionSecret
npm run init-db
npm start
```

默认端口为 `20003`，可在配置中修改。开发模式可运行 `npm run dev`。

## 版本与登录

首次初始化实例时需要选择 `personal` 或 `team`，选择会写入数据库并固定。也可在首次启动前设置 `CR_EDITION=personal` 或 `CR_EDITION=team`。界面上的版本标识仅展示实例状态，不能用来切换版本。Personal 版保留核心网关和个人功能；团队管理能力需要 Team 版。版本选择不是许可或安全边界，服务端仍会检查接口权限。

Desktop Local 与服务端版本是不同概念：Desktop Local 使用本机数据；服务端则按实例版本显示 Personal 或 Team。通过 PassPort 登录 Server 或 Desktop Local 时，需要配置自己的应用 ID 和 Secret。未配置时登录功能保持关闭。参阅 [Desktop 配置说明](CrewRouter-Desktop/README.md)。

## 配置与数据

配置可通过 `config.json` 或 Docker 环境变量设置。常用项：

| 配置 | 用途 |
|------|------|
| `app.port` / `CR_APP_PORT` | 服务监听端口，默认 `20003` |
| `app.sessionSecret` / `CR_SESSION_SECRET` | 会话签名密钥；生产环境请设置为随机值 |
| `database.*` / `CR_DB_*` | PostgreSQL 连接信息 |
| `CR_ENABLE_KEY_SCRIPTS` | 是否允许执行供应商密钥刷新脚本，默认关闭 |
| `CR_ENABLE_CUSTOM_QUOTA_SCRIPTS` | 是否允许执行自定义额度查询脚本，默认关闭 |

启用脚本前，请审阅脚本内容、请求地址及其可能发送的凭据。完整配置项见 [`config.example.json`](config.example.json) 和[部署指南](docs/deployment.md)。

自托管实例默认不会上报统计数据。只有管理员授权后才会发送匿名聚合的用量统计；不包含用户名、IP、密钥或请求正文。可在管理后台关闭上报，`demo: true` 时不上报。详情及字段配置见[部署指南](docs/deployment.md)。

## CLI 与 SDK

仓库包含 `cr` 命令行工具和交互式 TUI。开发环境可通过 `npm link` 安装命令：

```bash
npm link
cr
```

Node/TypeScript SDK 已发布至 npm `beta` dist-tag：

```bash
npm install @bloret-crew/crewrouter-sdk@beta
```

安装及用法见 [CLI 文档](docs/cli.md)和 [SDK 文档](docs/sdk/README.md)。

## 文档

- [部署指南](docs/deployment.md)：直接运行、Docker、配置与更新
- [API 概览](docs/API.md) · [API 参考](docs/api/reference.md)
- [架构说明](docs/ARCHITECTURE.md)
- [集成指南](docs/integration-guide.md)
- [SDK 文档](docs/sdk/README.md)
- [27.0 Beta 发布说明](docs/release-27.0-beta.md)
- [插件安全说明](docs/plugin-security.md)
- [模型归因说明](docs/lm-detector.md)

## 开发

```bash
npm install
npm run dev
npm run test:cli
```

运行数据库测试时，请使用独立的测试数据库和配置，不要连接生产实例。测试前置条件和各测试命令见 [`package.json`](package.json)。

## 许可证

CrewRouter 以 [GNU GPL v3.0](LICENSE) 发布。界面使用 [Fluent UI System Icons](https://github.com/microsoft/fluentui-system-icons)，图标项目由 Microsoft 按 MIT License 发布。
