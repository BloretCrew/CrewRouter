# 模型归因引擎

模型归因使用 [Ikaleio/lm-detector](https://github.com/Ikaleio/lm-detector)，固定提交 `6140828b5d2831af20851305f1dbd5758d2b041a`，本地算法版本为 `lm-detector-shared-v2-crewrouter.1`。

- 浏览器手动模式和服务端任务使用相同的上游共享检测器、位置特征排名及绑定校准数据；内置兜底候选库包含 83 个模型，自动同步后使用上游最新候选集。
- 完整置信度要求三条有效回答；一至两条有效回答仅提供未校准排名。不符合上游数字序列特征的回答不生成排名。
- 结果仍是候选库内的闭集比较，不能证明模型身份或认定供应商造假。
- 保留现有授权目标、固定 Key、三次请求预算、费用确认、扣费、取消和历史接口。已有任务保留原算法版本，不重新解释历史结果。
- 每个探针遇到网络异常、无效 JSON、HTTP 408/425/429 或 5xx（且无已知用量）等瞬态失败时，会在同一探针的预留费用内自动重试，最多 3 次尝试（间隔 1 秒、2 秒）；授权/配置类 4xx、内容拒绝、截断、超时或取消不重试。重试不新增请求预算与扣费记录，已知用量不会因重发被丢弃。
- 不接入上游站点代理，不上传手动回答，不启用额外收费的分词器探测。运行时不需要 Bun、Python 或联网下载模型资源。
- 发布资源包含精简候选元数据、共享检测器及 MIT 许可证，不发布原始回答 JSONL 或采集记录。检测器本身包含上游训练生成的参考特征向量。

## 自动更新指纹库

服务端启动后会自动检查上游官方 npm 数据包 `lmfpd-data`（由上游 `publish-data.yml` 在参考数据变化时自动发布），默认每 5 分钟轮询一次，可在管理后台「设置 → 模型与榜单 → 模型指纹库自动更新」调整间隔（1–1440 分钟）或关闭，也可用环境变量 `CR_MODEL_TRACE_BANK_AUTO_UPDATE=0` 关闭（适合离线、桌面和完全自托管环境）。

- 只从白名单官方 HTTPS 源下载：`registry.npmjs.org`、`cdn.jsdelivr.net`、`cdn.jsdmirror.com`；拒绝私网地址、凭据和非 HTTPS 地址。
- 下载前校验 registry 提供的 sha512 完整性，安全解压 tarball（拒绝符号链接、路径穿越，限制条目数、单文件与总大小），合并 zstd 分片并校验未压缩检测器 SHA-256、schema、模型数量/顺序/response_count 绑定以及当前内置适配器的兼容性。
- 校验通过后写入 `model_trace_banks` 并原子切换活动版本，无需重启；服务端任务、浏览器手动归因和版本化资源接口立即使用新版本。下载或校验失败时保留当前版本并记录失败原因。
- 多版本存储：内置静态资源作为 `bundled` 兜底，不依赖数据库；保留最近 5 个下载版本及被待处理/运行中任务引用的版本；管理员可回滚到历史版本或 `bundled`。
- 新任务创建时固定活动版本快照，任务执行全程使用该版本；版本切换不影响运行中任务或已打开页面。浏览器先请求 `/api/user/model-trace/bank` 获取活动版本与资源基址，再从带版本号的 `/api/user/model-trace/assets/<version>/...` 加载同一版本资源并校验哈希。
- 多实例部署使用 PostgreSQL advisory lock 选出单个同步实例，其他实例通过活动版本指针感知切换。
- 自动更新只替换数据（候选元数据 + 检测器二进制），不下载或执行远端 JavaScript；上游算法代码或 `detector_schema` 变更需要随 CrewRouter 发布升级，同步器会保留最后兼容版本并在管理端提示。
- 管理接口：`GET /api/admin/model-trace/bank/status`、`POST /api/admin/model-trace/bank/check`、`PUT /api/admin/model-trace/bank/config`、`POST /api/admin/model-trace/bank/activate`，均受管理员鉴权、CSRF 校验和审计日志保护。
- 数据层资源上限为检测器 32MB、候选元数据 256KB、tarball 32MB、解压总量 32MB、最多 64 个条目与 32 个分片；Node 22+ 使用原生 zstd，Node 20 使用纯 JS `fzstd` 回退。

内置 `public/vendor/modeltrace/` 继续作为兜底和发布完整性基准，其 `metadata.json` 记录固定上游提交、算法版本与各文件 SHA-256。

## 更新资源

内置资源仍通过固定提交离线重建：

在上游仓库检出固定提交，然后执行：

```sh
node scripts/sync-lm-detector.js /path/to/lm-detector
npm run test:model-trace
```

资源生成脚本使用已有的 esbuild。修改上游版本时，应同步调整脚本、服务端加载器与发布校验器中的提交及算法版本，并重新验证候选库与检测器匹配。所有发布资源均记录 SHA-256，发布和服务端加载时校验；浏览器同时核对候选库与检测器摘要。

运行时自动更新则从官方 `lmfpd-data` npm 包同步数据层；可用 `npm run test:model-trace-bank` 运行离线 fixture、任务版本固定、服务启动与管理端接口测试。为兼容既有路由和桌面打包，内置静态资源目录继续使用 `public/vendor/modeltrace`，接口继续使用 `/api/model-trace` 与 `/api/user/model-trace`。
