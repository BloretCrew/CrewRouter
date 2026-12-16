# MCP

Blora 支持多个 MCP 服务器，工具、resources 和 prompts 都可从模型侧访问。

## 配置

配置按以下顺序合并，同名服务器由先出现的来源覆盖后续来源。

1. `BLORA_MCP_CONFIG` 指向的文件
2. `<workspace>/.blora/mcp.json`
3. `$BLORA_HOME/mcp.json`（默认 `~/.blora/mcp.json`）
4. 仅当没有加载任何 server 配置时，兼容旧配置 `BLORA_MCP_COMMAND`

```json
{
  "servers": {
    "github": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {"GITHUB_TOKEN": "${GITHUB_TOKEN}"},
      "cwd": ".",
      "enabled": true,
      "read_only": false,
      "policy": "ask",
      "tools": {"list_issues": "allow", "delete_issue": "deny"},
      "effects": {"list_issues": "read", "create_issue": "write", "send_message": "external"},
      "timeout_secs": 30
    },
    "remote": {
      "transport": "http",
      "url": "https://example.com/mcp",
      "headers": {"Authorization": "Bearer ${MCP_TOKEN}"}
    }
  }
}
```

`${ENV}` 会从进程环境展开；token 不写入事件或日志。`enabled=false` 跳过该服务器。未填 `transport` 时默认 stdio。`effects` 中操作者明确标为 `read` 的工具可用于 Plan/read-only run。显式 `read_only=true` 仍会把该服务工具全部作为只读能力供 Plan 模式使用，服务需连接成功且工具名必须出现在其目录中。Plan 模式不会因服务自身声明而信任工具。

配置文件必须是普通文件，路径祖先不能是符号链接。格式错误或文件不可读会以不包含路径和原始配置片段的诊断出现在 MCP 服务状态 API 的 `error` 字段中，不会静默显示为“未配置”。多来源仍按上述顺序逐服务合并，同名配置整体由优先级更高的来源替换。Runtime 按规范化 workspace 缓存 manager 与连接集，并对配置源内容计算 fingerprint。下一次 run 或状态查询发现配置变化时会替换缓存，已经运行的 run 继续使用它开始时持有的 manager。

服务连接是惰性的，模型请求工具目录、执行资源/提示查询或调用状态 API 时才会启动连接。状态 API 与相同 workspace 的 run 共用 manager 和已打开的连接。配置 `policy` 可为该服务的工具设置 `allow`、`ask`、`deny` 默认策略，省略时为 `inherit`。`tools` 可按服务声明的短工具名覆盖默认策略。`effects` 由操作者按短工具名声明 `read`、`write` 或 `external`，未知工具默认为 `write`。`read` 可在 Plan/read-only run 中使用，`write` 与 `external` 继续走高影响审批规则。此字段是本地配置的信任声明，不采信服务器自报的副作用标签；服务级 `read_only=true` 仍把目录中的全部工具声明为只读。无效策略值或工具名会使该 server 配置进入错误状态。

## 工具命名

- 多服务器：`mcp__{server}__{tool}`
- 只有一个兼容服务器 `default`（来自 `BLORA_MCP_COMMAND`）：保留旧的 `mcp__{tool}`

MCP 工具默认**不**直接进入声明。模型调用 `tool_search`（可按 `source="mcp"` 过滤），命中的工具写入 `session_tools`，下一轮请求才带上完整 schema。设置 `BLORA_TOOL_SEARCH=0` 可恢复一次性声明。

## Resources 与 Prompts

- `mcp_list_resources` / `mcp_read_resource`：列出和读取服务器资源；文本内容直接返回，二进制 blob 返回大小说明。
- `mcp_list_prompts` / `mcp_get_prompt`：列出和渲染 prompt 消息。

这四个工具用于目录与资源查询。显式 server `deny` 阻止其 MCP 工具和资源/prompt 操作，`ask` 在执行前等待交互批准。通用 permission rule 中的 deny 仍优先；配置 `allow` 不会绕过通用 deny。`allow` 在 Auto 模式下让该 server/tool 跳过默认 MCP 高影响审批。资源与 prompt 操作带有 `server` 参数时按指定服务器策略授权。省略 server 列出所有服务器时，deny 优先，其次 ask；只有所有受影响服务器都显式 allow 时才按 allow 处理。Plan 模式始终拒绝非只读 MCP tool，即使显式 allow。`read_only=true` 是操作者声明，Plan 模式允许目录中已确认的只读 server 工具，Auto 模式下这些工具不触发高影响审批。

## 传输

- **stdio**：行分隔 JSON-RPC；请求超时后终止该进程，之后调用重新连接；响应上限为 4 MiB。
- **HTTP**：JSON-RPC POST，支持 JSON 或 `text/event-stream` 响应；`Mcp-Session-Id` 会保留并在后续请求中回传。初始化后会异步建立 `Accept: text/event-stream` 的 GET 通道，接收 JSON-RPC server message，并处理 `endpoint` event 提供的 client POST URI。GET EOF 或传输错误后按 250ms 到 5s 退避重连。连接 reader 对 manager/client drop 有 stop 信号并被 join，不留后台线程。GET 不受支持时继续使用 POST 通道。SSE 接收队列有界，消息过量时丢弃新到消息。
- 服务端以 HTTP 404/410 结束 session 后，下一次 RPC 会重新 initialize，并最多重发该 RPC 一次。其他传输错误不自动重放请求，避免重复执行有副作用的工具。请求/响应有大小和 timeout 限制。
- 发往 HTTP server 的 JSON-RPC notification 遇到 session expiry 或传输失败时返回错误、清除旧连接状态，后续操作重新 initialize；notification 本身不自动重发。MCP server 未提供 Blora 可依赖的 notification replay/ack 机制，因此调用方不能把已发 notification 视为对端已处理，也不应在无法判断副作用时盲目重试。SSE GET 的 session expiry、其他 transport failure、invalid/oversized 消息和客户端队列 drop 有独立内存计数；`sse_dropped_messages` 只表示本地有界接收队列未能接收，不代表服务端事件丢失或可重放。
- 每个调用都可以通过 `.blora/permissions.json` 的工具规则限制 server 名称，例如 `mcp__github`，以及单工具名称。deny 优先于 ask，Auto 模式下未分类为只读的 server 工具仍需高影响操作审批。
- `GET /api/mcp/servers` 会连接已配置服务并查询工具目录以返回连接状态和工具数，调用本身可能启动 stdio 子进程。错误消息会省略服务端正文和凭据。

`GET /api/mcp/metrics?session=...` 返回 workspace 范围的聚合指标。MCP 调用失败按工具结果、JSON-RPC 和传输/HTTP 状态分类，并累计调用耗时。`agent_messages` 包含队列状态、delivery latency 和 delivery retry 数。retry 数从 canonical `subagent.resume_failed` event 中带有 `message_id` 的唤醒失败记录计算，同一消息首次失败不算重试，后续失败才计入。`agent_runs` 按关联 Agent session 的终态 run 汇总总时长与样本数。

## 手动验证

```sh
BLORA_MCP_CONFIG=/tmp/mcp.json cargo run -p blora-cli -- run --provider openai "list mcp tools"
```

仓库内 `scripts/fake_mcp_server.py` 提供 tools/resources/prompts 的最小实现：

```json
{"servers":{"fake":{"command":"python3","args":["scripts/fake_mcp_server.py"]}}}
```
