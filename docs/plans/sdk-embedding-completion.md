# SDK 本地嵌入与多宿主接入计划

## 目标与已确认决策

目标是让应用项目能够接入完整 Blora Agent，而不是把 Agent 限定为用户预先安装并单独操作的 CLI，同时保留连接已经运行的本机 Blora daemon 的路径。

已确认的要求：

- 支持 Node/TypeScript、Python、浏览器应用和 Rust 宿主。
- Node/Python 的完整 SDK 优先采用 SDK 托管配套 CLI 子进程的方式；本轮没有获准将 Rust GPL runtime 通过 N-API/PyO3 链接进宿主进程。
- Agent 至少要提供流式对话、取消、完整文件/进程工具能力、审批回调和可持久化会话/恢复。
- Node/Python 托管 CLI 与连接现有 daemon 是两种不同的运行模式，不自动发现 daemon、不自动切换。新统一入口必须显式选择模式。
- 保留现有 Node `Agent.start()`、`DaemonAgent.connect()`、remote gateway、restricted worker 和 SDK stdio 协议；本机连接功能不能被替换或移除。
- Python 本轮需要既能启动托管 Agent，也能显式连接本机 daemon。
- 浏览器 Agent 运行在用户自己的后端；浏览器 SDK 只调用应用后端，不运行本机二进制、不直连本机 daemon、不持有模型密钥或 daemon bearer。
- Provider 保持通用，不将 SDK 改成 Anthropic 专用。

## 当前架构事实

- `crates/blora-sdk` 已提供 Rust 宿主可直接调用的进程内 Agent facade；核心运行时包含本地工具、审批、事件流、取消以及内存/SQLite 存储。
- Node/Python 完整 SDK 通过 `blora sdk --stdio` JSON-RPC 使用完整 Rust runtime，支持版本锁定的 npm CLI 平台包与 Python 平台 wheel，并保留手动提供 CLI 的路径。
- Node 已有 HTTP/SSE daemon 和 remote gateway client，以及 Linux x64/arm64 的受限 worker。该 worker 没有完整 harness 的文件/shell/SQLite 能力，不能作为完整 SDK 的替代物。
- Python 本机 daemon client 与托管 stdio 相互独立。浏览器同源客户端可搭配 Node 应用后端适配器；SDK-only gateway 仍是受限、只读 Plan 的专用接口。
- SDK 包分发不依赖 CLI 安装器的下载行为。Python sdist 不携带或下载原生 CLI。

## 已完成

截至 2026-11-29：

- **P0**：从 `HEAD` 导出隔离基线，仅加入涉及的 Rust SDK 改动构建 CLI 和执行 Rust 测试；Node/Python 检查脚本使用该 CLI。原工作树其他改动和已有 worktree 未重置或合并。
- **P1**：采用精确版本的 npm optional dependencies；校验匹配平台、可执行权限、CLI 版本和 stdio 协议，缺失时保留覆盖项。Linux x64 npm tarball 已完成离线干净安装，验证流式对话、文件/进程工具、审批和 SQLite 恢复。
- **P2**：采用 `py3-none` 平台 wheel 与无二进制 sdist；Linux x64 wheel 已离线安装并通过真实 CLI smoke。Python daemon 覆盖输入、审批、取消、游标补放、HTTP 错误、限制和类型声明。
- **P3**：同源浏览器客户端与 Node 应用后端已实现并验证真实 Fetch/SSE 和 Chromium npm 打包产物。适配器负责身份隔离、CSRF、请求幂等、按请求取消、审批拒绝默认值和中断后人工核查。见[浏览器协议](../protocols/browser-sdk.md)。
- **P4**：修正 Rust 自定义 Store 文档，并加入 stdio 握手、Linux 安装产物与浏览器契约验收。原生发布矩阵覆盖 Linux x64、macOS x64/arm64、Windows x64，使用实际安装后的 SDK；受限 worker 独立保留。

## 发布前待验收

- 在 GitHub Actions 确认 macOS x64/arm64、Windows x64 原生 runner 与发布构建通过；这些平台不能用 Linux 本地结果代替。
- 维护者配置 npm Trusted Publisher，使用与 Rust 版本对应且尚未发布的新版本；确认源码链接可用后再推送发布标签。PyPI 同样需要未发布的版本。发布前不宣称全平台已安装即用。
- Rust crates.io 独立发布不在本轮进行：先解决工作区内部依赖的版本化与拓扑发布；现可用固定提交的 Git 依赖。

## 关键文件

- Node：`sdks/node/index.js`、`index.d.ts`、`local.js`、`package.json`、`browser.js`、`browser.d.ts`、`test/`、`scripts/`。
- Python：`sdks/python/blora_agent/client.py`、`local.py`、`__init__.py` 与 `.pyi` 类型声明、`pyproject.toml`、`tests/`。
- Runtime/protocol：`crates/blora-sdk/`、`crates/blora-sdk-protocol/src/lib.rs`、`crates/blora-cli/src/main.rs`、`crates/blora-server/src/sdk.rs`。
- 发布/文档：`.github/workflows/sdk-package.yml`、`pypi.yml`、`sdk.yml`、`release.yml`、`scripts/check-sdk-node.sh`、`scripts/check-sdk-python.sh`、`docs/protocols/sdk-protocol.md`、`docs/protocols/local-api.md`、`docs/operations/release.md`、两个 SDK README。

## 建议验收命令

```sh
BLORA_BIN="$PWD/target/debug/blora" BLORA_DAEMON_BIN="$PWD/target/debug/blora" node --test sdks/node/test/*.test.js
BLORA_BIN="$PWD/target/debug/blora" PYTHONPATH="$PWD/sdks/python" python3 -m unittest discover -s sdks/python/tests -v
(cd sdks/node && npm pack --dry-run)
python3 -m pip wheel --no-deps --wheel-dir target/python-wheel sdks/python
cargo test -p blora-sdk -p blora-sdk-protocol -p blora-agent-worker
```

项目级 Cargo 检查必须在干净工作树或隔离合并基线上执行。浏览器真实后端和打包产物验收由 `SDK conformance` 执行，平台包由 `Full CLI SDK artifacts` 验收。
