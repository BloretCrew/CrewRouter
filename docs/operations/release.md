# Release

当前测试版为 `27.0.0-beta.5`（Python 包版本按 PEP 440 标记为 `27.0.0b5`）。GitHub Release 由 `v*` 标签触发，提供 Linux、macOS 和 Windows CLI 二进制；npm 包 `@bloret-crew/blora-agent@27.0.0-beta.5` 安装时下载对应版本的 Release 资产。Python SDK 版本随本仓库发布，wheel 可从 `sdks/python` 构建；推送 `py-v*` 标签后由 `Python SDK` 工作流经 PyPI Trusted Publishing 发布。

`SDK package` 在 `sdk-v*` 标签（或 main 上的手动 publish）下发布 `@bloret-crew/blora-agent-sdk`，只更新 `beta`。该包自带 `blora-connector` 可执行文件；`@bloret-crew/blora-connector` 仅作为过渡转发包在 beta.5 发布一次，随后弃用。connector 的 pack、干净安装和 `blora-connector status` smoke 使用同一工作流先产出的 SDK tarball，因此不依赖 npm 上尚未发布的同版本 SDK。SDK 不携带也不下载完整 CLI 二进制：用户通过安装器 `@bloret-crew/blora-agent`、`binaryPath`、`BLORA_BIN` 或 `PATH` 提供兼容的 `blora`。Linux x64、arm64 的 restricted worker 保留在 SDK 主包中，供 embedded 模式使用；它不能替代完整 CLI。connector 按 [连接器协议](../protocols/connector.md) 使用 `POST /api/connectors/pair`、`Authorization: Bearer crc_...` 和 `wss://<host>/api/connectors/ws`。

`Python SDK` 在 `py-v*` 标签下通过 PyPI Trusted Publishing 发布相同平台的 `py3-none-*` wheel 与不含 CLI 的 sdist。sdist 不下载二进制；不匹配的平台可使用 `binary_path`、`BLORA_BIN` 或 `PATH`。Node 使用 `binaryPath`、`BLORA_BIN` 或 `PATH`。这两条发布线要求 Rust、npm 和 PEP 440 版本对应，且经过原生架构和干净安装的 stdio 验收。

| 目标 | 最低平台要求（SDK 打包目标） |
| --- | --- |
| Linux x64 | glibc 2.39，非 musl |
| macOS x64 / arm64 | 分别为 macOS 10.15 / 11 |
| Windows x64 | 原生 x64，Windows runner 验证 |

Node SDK 最低 Node.js 18.17，Python wheel 不依赖 CPython ABI，最低 Python 3.9。完整 CLI 与 worker 分开计量；本地 Linux 剥离符号后的验证产物约为 15 MB（npm CLI tarball / Python wheel），解包后的 CLI 约为 51 MB；发布构建各平台的实际大小以 CI 工件为准。

浏览器入口连接同源的[应用后端](../protocols/browser-sdk.md)，不连接本机 daemon。CLI 安装器 `@bloret-crew/blora-agent` 的 GitHub 下载行为不影响 SDK 包分发。

发布物须满足 GPL-3.0-or-later：平台包应提供 `LICENSE` 和对应源码的精确 Git 提交（npm CLI README / wheel `blora_agent/_cli/release.json`）。发布前确认提交公开可获取，并保留构建所需的 `Cargo.lock`、源码和工作流构建指令。未完成目标矩阵或 registry 发布前，不宣称旧版或所有平台已安装即用。

升级：打开已有 `state.sqlite` 时会按 `schema_migrations` 补齐数据库结构；备份先运行 `blora backup`。
