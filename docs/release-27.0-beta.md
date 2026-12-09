# CrewRouter 27.0 Beta

> 27.0 Beta 是预发布测试版，正式版之前的包、镜像和应用均可能变更。面向用户显示 `27.0 Beta`；机器可读的当前版本为 `27.0.0-beta.6`。

beta.1、beta.3、beta.4、beta.5、beta.6 均已发布 GitHub Pre-release。beta.2 的 tag workflow 曾失败。beta.5 从当前主分支构建；服务端与四个平台 Desktop 资产来自同一个 tag commit，npm SDK/CLI beta 包由该次构建的候选产物发布。beta.6 从当前主分支构建；服务端、四个平台 Desktop 资产和 npm 候选包由同一个 tag workflow 生成，npm 包随后经手动 publish job 进入 `beta` 标签。SDK 与 CLI 不创建单独的 GitHub Release，npm 包使用 `@bloret-crew` 组织作用域。

## 发布项

| 组件 | 版本 | 分发渠道 |
|---|---:|---|
| CrewRouter 主服务 | 27.0.0-beta.6 | 本页服务端安装包；OCI 镜像暂不在此次发布流程中构建或推送 |
| CrewRouter Desktop | 27.0.0-beta.6 | 本页 Linux AppImage、Windows NSIS 安装程序、macOS Apple Silicon/Intel DMG |
| CrewRouter SDK（TypeScript） | 27.0.0-beta.6 | npm `@bloret-crew/crewrouter-sdk`（`beta` 标签） |
| CrewRouter CLI | 27.0.0-beta.6 | npm `@bloret-crew/crewrouter`（`beta` 标签） |

## 发布门禁

创建 Pre-release 前，必须在同一个 tag / commit 上通过服务端、SDK、CLI 和 Desktop 自动化测试；Windows/macOS/Linux 平台包全部构建完成；npm 打包清单与干净目录安装 smoke 通过；Desktop Remote URL DNS 全量地址校验与隔离回归通过。任何失败都停止 release，而不是创建不完整的发布页。

GitHub workflow 生成所有资产的 SHA-256 清单并将其一并附加。Pre-release 仅包含已构建和校验的真实文件，不把 Actions 的短期 workflow artifact 当作正式发布资产。

## Beta 使用限制

- Desktop 远程连接默认拒绝回环、私网、链路本地及保留网络目标；仅明确的 Local 流程开放 loopback。DNS 在连接前验证，本 Beta 暂不承诺防止恶意 DNS 重绑定造成校验和实际连接目标不一致；仅在可信网络试用。
- Desktop 安装包不得包含 PassPort 共享 Client Secret。公共客户端 PKCE／安全中转尚未完成前，不承诺开箱 Local 登录；Local 只允许受控开发/内部测试配置。建议 Beta 试用者用 Remote 模式连接已有 CrewRouter 服务。
- SDK 与 CLI 不提供单独的 GitHub Release，只通过 npm 分发。beta.5 已由 tag workflow 的候选产物经单独的手动 publish job 发布到 `beta`；`latest` 保持指向 `27.0.0-beta.1`，后续稳定版发布时再迁移该标签。beta.6 已按同样的候选与手动 publish 流程发布。
- 测试版不得覆盖 `latest` / `saas-latest` 或既有稳定版。升级前备份配置和数据库，测试环境与正式数据严格隔离。

## 完成前检查清单

- [x] beta.1 GitHub Pre-release 和 npm `beta` 包已存在（历史发布）。
- [x] beta.3 GitHub tag workflow 构建并创建 Pre-release；server 与四个平台 Desktop 资产来自同一 commit 并附 SHA-256。
- [x] beta.4 manifests、lockfiles、user-agent、OpenAPI version 和 release gates 已统一为同一个 candidate version。
- [x] beta.4 tag workflow 创建 GitHub Pre-release 和同 SHA 服务端/Desktop 资产。
- [x] beta.4 SDK 与 CLI 版本发布到 npm `beta`，未移动 `latest`。
- [x] beta.5 manifests、lockfiles、user-agent、OpenAPI version 和 release gates 已统一为同一个 candidate version。
- [x] beta.5 tag workflow 完成四平台构建并通过全部发布 gate。
- [x] beta.5 npm 候选包经手动 publish job 发布到 `beta`，`latest` 保持指向 beta.1。
- [x] beta.6 manifests、lockfiles、user-agent、OpenAPI version 和 release gates 已统一为同一个 candidate version。
- [x] beta.6 tag workflow 完成四平台构建并通过全部发布 gate。
- [x] beta.6 npm 候选包经手动 publish job 发布到 `beta`，`latest` 保持指向 beta.1。
