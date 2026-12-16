# Intelligent UI 与 Codex 的交互呈现机制

问题是：回答里的界面是谁生成的，什么时候可见，用户操作又交给谁？这三个问题能区分看起来相似、实际实现不同的功能。

**结论：** OpenAI 为 ChatGPT 公开介绍的是模型组合原生组件、编译器逐步呈现。给定的 Codex 源码里，最接近的可视化实现是 `inline_visualization`：回答引用一个文件，TUI 将它变成可点击链接，浏览器在隔离框架里运行交互内容。需要用户回答的问题则有独立协议。不能据此声称 Codex 桌面端和 ChatGPT 共用或不共用某个编译器。

## 证据范围

- [OpenAI：GPT‑6 and Intelligent UI for everyone](https://openai.com/index/gpt-6-for-everyone/) 的 **How Intelligent UI works** 说明：模型根据问题决定内容、布局、视觉和交互，使用可流式输出的原生组件库；编译器在生成期间处理界面。训练评价包括清晰度、实用性和完整性，纯文字也是有效选择。文章另述边推理边回答，这是输出时序能力，不等于界面编译。
- [OpenAI 帮助中心发布说明](https://help.openai.com/en/articles/6825453-chatgpt-release-notes) 2026-10-07 条目将此次发布限定在 ChatGPT 的 Chat 页，明确说本次不改变 Work 和 Codex 使用的模型。它没有断言 Codex 此后不能拥有类似功能，也没有给出可照抄的组件协议或编译器源码。
- 本地按名称及变体检索，没有定位到同名实现。以下 Codex 路径均相对 `materials/codex/codex-rs/`，行号针对本地快照；该目录不是独立 Git 检出，不能用外层仓库提交号代表上游版本。开发者站点的 Codex 页面本次返回 403，未把它们当作已核实证据。以下是静态阅读，未运行 Codex 或对桌面端做黑盒验证。

## 用一次回答追踪源码

假设用户问“月支出从 8 千改成 1 万，储蓄能支撑几个月？”正文可以直接给两个结果。若需要反复试算，可提供互动计算器。假设会话可视化目录中已有 `savings.html`，助手回答单独一行：

```text
::codex-inline-vis{file="savings.html"}
```

这是**消费端源码接受的格式**，不是已公布的模型 API。仅有这行文字不会创建文件。下面按执行阶段说明。

1. **流式抵达。** `tui/src/streaming/controller.rs:150` 接收增量，提交完整源片段、同步稳定行队列，并刷新仍可变化的预览。`tui/src/streaming/render.rs:134` 对含指令的已提交内容走全文重绘路径，而不是永远在尾部追加。`tui/src/inline_visualization_tests.rs:524` 把文件名从中间切断，断言半条指令不显示，结束后保留原始指令而显示浏览器链接。流式的是回答与引用，不是 HTML 控件树。
2. **识别引用。** `tui/src/inline_visualization.rs:185` 先找 Markdown 代码块范围，逐行跳过代码示例。`:295` 支持上面的 `file` 格式，也支持 `visualize` 内容引用，其中 JSON 的 `path` 必须是绝对路径。已识别但未闭合的指令暂时隐藏；已闭合却无效、缺上下文或缺文件时明确提示本设备不可用。用户消息不会按助手指令改写，见 `tui/src/inline_visualization_tests.rs:587`。
3. **解析资源。** `tui/src/inline_visualization.rs:82` 优先采用唯一符合形状的已授权可视化线程目录，否则从线程 UUID 时间推导 `$CODEX_HOME/visualizations/YYYY/MM/DD/<thread-id>`。`:116` 要求剥去线程目录后只剩一个普通 `.html` 文件名，规范化后再检查目录包含关系。`tui/src/inline_visualization.rs:32` 和 `tui/src/inline_visualization/viewer.rs:24` 限制为不超过 2 MiB 的普通文件，按 UTF-8 读取。
4. **生成查看页。** `tui/src/inline_visualization/viewer.rs:19` 使用独立查看目录、文档缓存和临时文件替换。`:64` 把片段嵌入带样式和运行时的页面，再转义为外层 iframe 的 `srcdoc`。`tui/assets/inline_visualization/visualize.html:310` 和 `:383` 提供标签页和轮播行为。`:16` 的 CSP（位于 `viewer.rs`）限制资源类型与来源；iframe 允许脚本但不给同源权限。它允许若干外部 CDN 和内联脚本，并非无脚本或完全离线。
5. **交给浏览器。** `tui/src/inline_visualization.rs:167` 先生成随机网页占位链接并保存映射，`tui/src/markdown.rs:136` 只把表内目标换成本地查看页链接。模型文本本身不获得任意文件链接的同等待遇。试算器里的滑块可以只更新浏览器本地状态；这条路径没有证明滑块值会自动传回模型。
6. **重放。** `core/src/realtime_history/presentation.rs:83` 在代码围栏外发现引用后按出现顺序标记 `InlineVisualization { index }`，不是读取或执行 HTML。`core/src/realtime_history_tests.rs:293` 检查去重和代码块。`tui/src/inline_visualization_tests.rs:315`、`:360`、`:450` 分别覆盖查看页更新、消息回放、资源稍后可用。引用能恢复不等于当时的文件内容永远不变，也不等于浏览器交互状态已持久化。

## 用户操作什么时候回到模型？

- **必须取得答案再继续该工具调用。** `core/src/tools/handlers/request_user_input_spec.rs:105` 归一化问题，拒绝缺失或空选项，并开放其他答案。题数、选项数的描述指引不等于全部由程序强制。`core/src/tools/handlers/request_user_input.rs:60` 检查调用场景；只有 Plan 标记 `is_blocking`，但处理器仍等待响应。`app-server-protocol/src/protocol/common.rs:1969` 的 `item/tool/requestUserInput` 和 `app-server/src/bespoke_event_handling.rs:1666` 承担客户端往返。`tui/src/bottom_pane/request_user_input/mod.rs:731` 管理导航、补充文本与提交。
- **可以继续工作的追问。** `core/src/tools/spec_plan.rs:1292` 做能力筛选；`core/src/tools/handlers/request_user_input_async.rs:104` 发出条目开始与完成事件，不在原调用等待用户。`tui/src/chatwidget/questions.rs:147` 走普通发送或排队路径。读 `tui/src/chatwidget/tests/questions_tests.rs:29`、`:196`、`:355` 可对照草稿、排队、重连。不能把同步工具的布尔标志直接当成异步协议。
- **外部服务需要表单。** `tui/src/bottom_pane/mcp_server_elicitation.rs:510` 把 MCP schema 映射到有限的原生字段，包括文本、布尔、数字、单选；多选在该解析路径不受支持。`tui/src/chatwidget/tool_requests.rs:350` 对不能表示的请求按类型回退或拒绝。另一路 `core/src/mcp_tool_call.rs:2216` 提取 MCP App 资源元数据，`features/src/lib.rs:1883` 的开关默认关闭。资源引用、原生表单和任意页面编排是三件事。
- **仅改变回答风格。** `tui/src/terminal_visualization_instructions.rs:4` 是教模型何时使用 ASCII 表格、树和时间线的提示；`features/src/lib.rs:2304` 默认关闭。它不是 HTML 查看器开关，也不是原生组件编译器。

## 对 Blora 的建议（非现有实现）

先实现同一条回答在不同客户端都能读懂，再决定是否需要通用组件语言。

1. **保留可独立阅读的答案。** `crates/blora-events/src/payload.rs:141` 已有文本增量和最终消息。例子里的两个结果应写在正文里；无浏览器、断线、产物过期都不应让答案消失。
2. **把交互内容与消息关联。** `crates/blora-events/src/payload.rs:420` 已有产物创建、更新、删除和展示事件。现有 `ArtifactPresented` 仅带 ID；如果要求精确回放，建议另记消息关联、版本和纯文本摘要，而不是只取最新路径。用 `crates/blora-events/src/envelope.rs:68` 的事件 ID 去重、序号排序。Web 可以显示隔离预览，TUI 显示摘要和受控打开入口，远程客户端不接收宿主机绝对路径。
3. **区分试算、提交和授权。** 拖滑块只做本地计算；“采用此预算”走结构化回答；“修改配置”必须重新经过服务端权限判断。复用 `crates/blora-events/src/payload.rs:522` 的问题结构和 `:216` 的审批语义，不让 HTML 直接调用工具。不要直接复制允许外部脚本的策略。
4. **若目标是原生渐进 UI，另做小规模验证。** 先用只读对比项和单选项验证稳定块 ID、版本、完整字段校验和文本降级。只更新尚未稳定的块，未完成的操作不能点击。比较首条有用信息出现时间、重连后的重复次数和错误提交次数，而不是统计生成了多少卡片。

建议首批验收：在文件名中间切流；代码示例与用户粘贴不触发；文件缺失、超限、越界都保留正文；重复事件只出现一次；历史版本不悄悄换成新版；本地试算不产生模型请求；提交失败保留输入；回放不重发操作。
