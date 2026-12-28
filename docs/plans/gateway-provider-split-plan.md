# 管理后台模型库：添加网关系统与供应商拆分子功能方案

> 状态：已实现（gateways 迁移 + 模型库网关分组）
> 目标：在管理后台「模型库」中支持添加网关系统（首发 Magpie，预留其他 CrewRouter），并把网关内的上游供应商拆分为独立供应商行展示与管理，而不是把整个网关当作一个普通供应商。

## 一、已确认的产品决策

根据本轮确认，方案按以下四点落地：

1. **落库方式**：新增 `gateways` 表作为网关实体；网关内每个上游供应商生成一条 `providers` 行，通过 `gateway_id` 归属到网关，继承网关地址与密钥。模型库按「网关分组头 → 子供应商卡片」展示。
2. **纳入范围**：Magpie 的聊天模型、媒体与检索模型（image / video / embedding / rerank / speech / transcription）以及 Magpie 路由组（`group/<id>` / `auto/...`）全部纳入；三者在网关表单中可按需开关。
3. **同步策略**：添加时先探测并预览，确认后落库；网关支持手动「立即同步」与可选的定时自动同步；上游消失的子供应商/模型采用禁用保留（不自动删除），清理 Key 绑定与 TEAM 授权沿用现有规则。
4. **管理边界**：子供应商继承网关地址、格式、密钥等连接配置（只读，不可单独修改）；可单独启用/禁用、重命名、打标签、编辑模型价格/倍率/TEAM 授权等模型级配置。不支持单独删除子供应商，也不支持对子供应商单独执行模型同步/清理（统一走网关同步）。

## 二、现状关键事实（实现依据）

- `providers`：`id / name / base_url / api_key(加密) / api_keys(JSONB) / format / enabled / grp / models_url / endpoints(JSONB) / key_mode / billing_kind / created_by ...`，路由请求从该表读取配置（`server/routes/gateway/providers.js`、`server/utils/provider-candidates.js`）。
- `models`：`id(UUID) / name / provider(FK providers.id) / upstream_model_id / alias / series / enabled / input_price_per_1k_tokens / output_price_per_1k_tokens / reference_* / model_multiplier / release_date / reasoning / supports_images / output_kind(chat/image)`。
- 请求转发时上游模型名取 `modelConfig.upstream_model_id || modelConfig.id`（`handler-chat.js`、`handler-messages.js`、`handler-responses.js`、`gemini.js`）；URL 由 `upstreamUrl(base, path, defaultVersion)` 拼接（`server/utils/url-validator.js`）：带 `/vN` 后缀直接用，否则补 `/v1`（Gemini 为 `/v1beta`）。
- 管理模型库接口 `GET /api/admin/model-library`（`server/routes/admin-model-library.js`）以 `visible_providers` / `filtered_models` / `provider_stats` 三个 CTE 输出供应商与模型；前端 `public/js/admin-model-library.js` + `public/js/admin-library-console-view.js` 渲染供应商卡片和模型卡片。
- 添加供应商入口：`showAddProviderWizard`（`providers-02-batch-2.js`）→ `showAddProviderModal` / `saveProvider`（`providers-03-proxy.js`）→ `POST /api/admin/providers`。
- 模型同步：`GET /api/admin/providers/:id/fetch-models`、`POST /api/admin/providers/:id/sync-models`、`POST /api/admin/providers/cleanup-stale-models`、`POST /api/admin/providers/:id/cleanup-stale-models`（`server/routes/admin/provider-sync.js`），自动同步调度器 `server/utils/provider-model-sync.js`（`model_sync_enabled` + `model_sync_interval_sec`，每 60s 检查）。
- 价格参考价约定：models.dev 同步把「每百万 USD」除以 1000 写入 `input_price_per_1k_tokens` 等列（实际价仅在本地为 0 时回填）；`routing-group-templates.js` 以 `列值 × 1000` 作为每百万 USD 判断强弱。
- 删除供应商：`DELETE /api/admin/providers/:id`（`provider-accounts.js`）在事务内清理模型、用量引用、价格源后删行；孤儿模型清理在启动迁移执行。
- Magpie 网关接口（`materials/magpie/internal/gateway/gateway.go`、`accounts_list.go`）：
  - `GET /v1/models` 返回聊天模型；`?kind=image,video,embedding,rerank,speech,transcription` 或 `?kind=all` 追加媒体/检索模型；条目字段含 `id`（`provider/model`，路由组为 `group/<id>`、`auto/<model>`）、`owned_by`、`display_name`、`reasoning`、`context_window`、`max_output_tokens`、`modalities`、`native_endpoints`、`kind`（媒体模型）。
  - 携带 `X-Magpie-Drawers: 1` 时聊天列表附带 `magpie_label`、`magpie_by`（上游供应商名或 `routing group`）、`magpie_via` 等；携带 `X-Magpie-Prices: 1` 且为本机/共享（带网关 Key）时附带 `pricing`（OpenRouter 逐 token 字符串）与 `magpie_price`（`{input, output, cache_read, cache_write}`，USD / 百万 token）。
  - 鉴权：本机回环可用任意 Key；跨机需开启局域网共享并使用网关 Key（`Authorization: Bearer <key>`）；`GET /api/hello` 返回 `{"name":"magpie","version":"..."}` 可用于探测。
  - Magpie 网关同时提供 `/v1/chat/completions`、`/v1/responses`、`/v1/messages`、`/v1beta/models/{model}:generateContent`，根地址即可作为所有协议的 base_url。

## 三、数据模型

新增迁移 `server/db/migrations/gateways.js`（幂等），并注册到 `STARTUP_MIGRATIONS`：

```sql
CREATE TABLE IF NOT EXISTS gateways (
  id VARCHAR(100) PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  type VARCHAR(32) NOT NULL DEFAULT 'magpie',      -- magpie | crewrouter（预留）
  base_url VARCHAR(500) NOT NULL,                   -- 规范化为根地址（去掉 /v1 等尾部路径）
  api_key TEXT NOT NULL DEFAULT '',                 -- encryptSecret 加密
  options JSONB NOT NULL DEFAULT '{}'::jsonb,       -- { include_chat, include_media, include_groups }
  model_sync_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  model_sync_interval_sec INTEGER NOT NULL DEFAULT 21600,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_sync_at TIMESTAMPTZ,
  last_sync_ok BOOLEAN,
  last_sync_result JSONB,
  last_sync_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE providers ADD COLUMN IF NOT EXISTS gateway_id VARCHAR(100) REFERENCES gateways(id) ON DELETE SET NULL;
ALTER TABLE providers ADD COLUMN IF NOT EXISTS gateway_provider_key VARCHAR(200) NOT NULL DEFAULT ''; -- 上游供应商 id（magpie 的 owned_by）或 'group' 哨兵
ALTER TABLE providers ADD COLUMN IF NOT EXISTS gateway_kind VARCHAR(16) NOT NULL DEFAULT '';           -- '' | provider | group
CREATE UNIQUE INDEX IF NOT EXISTS idx_providers_gateway_key
  ON providers (gateway_id, gateway_provider_key) WHERE gateway_id IS NOT NULL;

ALTER TABLE models ADD COLUMN IF NOT EXISTS model_kind VARCHAR(16) NOT NULL DEFAULT 'chat'; -- chat/image/video/embedding/rerank/speech/transcription
```

说明：
- `providers.gateway_id` 使用 `ON DELETE SET NULL`，但删除网关走应用层事务级联清理（见第五节），不依赖数据库级联删子供应商，避免绕过模型/TEAM/Key 绑定清理。
- 每个网关固定产生一组子供应商：每个上游 `owned_by` 一条（`gateway_kind='provider'`）；如果包含路由组，再生成一条 `gateway_kind='group'`、`gateway_provider_key='group'` 的子供应商（名称为「<网关名称> · 路由组」），路由组模型都挂在这条子供应商下。
- 子供应商的 `id` 仍为 UUID；`created_by` 为 NULL（系统供应商，参与前沿 TEAM 自动授权与模型库系统视图）。`format` 固定 `openai`，`endpoints` 同时写入 `responses / anthropic / gemini` 三个同地址附加端点，实现各客户端协议原生直通 Magpie（Magpie 自身负责协议转换）。

## 四、网关适配器与 Magpie 解析

新增 `server/utils/gateway-adapters/`（接口 + `magpie.js`，为将来的 `crewrouter.js` 预留同一接口）：

```js
adapter = {
  probe(gateway)            // 校验地址/密钥/类型，返回 { ok, version }
  fetchCatalog(gateway)     // 返回规范化条目数组
  buildChildDefaults(gateway) // base_url / format / endpoints / api_key 等继承值
}
```

规范化条目结构：

```js
{
  upstream_provider: 'openai' | 'group',   // 用于拆分子供应商
  kind: 'provider' | 'group',
  upstream_model_id: 'openai/gpt-5' | 'group/<id>',
  name: 'GPT-5',                           // display_name，回退为上游 id
  model_kind: 'chat' | 'image' | ...,
  reasoning: true|false|null,
  supports_images: true|false|null,
  context_length, max_output_tokens,       // 暂存 options/结果，不新增列（见非目标）
  price_usd_per_million: { input, output, cached_read }, // 来自 magpie_price
  native_endpoints: ['/v1/chat/completions', ...],
}
```

Magpie 拉取细节：
- 聊天模型请求 `GET <root>/v1/models`，附加请求头 `Authorization: Bearer <key>`、`X-Magpie-Drawers: 1`、`X-Magpie-Prices: 1`。
- 媒体与检索模型请求 `GET <root>/v1/models?kind=image,video,embedding,rerank,speech,transcription`，附加相同请求头（并带 `X-Magpie-Videomakers: 1`、`X-Magpie-Serving: 1` 兼容旧版本返回）。
- 路由组：聊天列表中 `id` 以 `group/` 或 `auto/` 开头的条目归入 `group` 子供应商（不依赖 `magpie_by`，避免旧版本或头部缺失漏判）。
- 价格：优先取 `magpie_price`（USD/百万），按现有 models.dev 约定除以 1000 写入 `reference_input_price_per_1k_tokens` / `reference_output_price_per_1k_tokens` / `reference_cached_output_price_per_1k_tokens`；实际价列仅在当前为 0 时回填，管理员已设价格不覆盖。
- 元数据：`reasoning` → `models.reasoning`；`modalities.input` 含 `image` → `models.supports_images`；`kind` → `models.model_kind`（`image` 同时把 `output_kind` 置为 `image`，其余媒体/检索类型保持 `chat` 仅在 `model_kind` 区分）；名称优先 `display_name`。
- 拉取失败、返回非 JSON 或列表为空时整次同步零改动，仅记录 `last_sync_error`。
- 类型探测：`GET <root>/api/hello` 返回 `name === 'magpie'` 视为 Magpie；否则提示类型不匹配（其他 CrewRouter 类型预留，未实现前禁用选择）。

## 五、网关创建、同步与生命周期

### 5.1 添加向导（预览 → 确认）

1. 模型库「添加供应商」菜单新增「添加网关系统」入口（或在向导首步加入「网关系统」分组：Magpie 可选，「其他 CrewRouter」置灰标注即将支持）。
2. 表单：名称、类型（magpie）、网关地址、网关 Key（加密保存）、纳入范围（聊天 / 媒体与检索 / 路由组，默认全选）、启用定时同步与间隔。
3. 「检测并预览」调用 `POST /api/admin/gateways/preview`（不落库）：探测 `/api/hello` + 拉取目录，返回将要创建的子供应商列表（上游供应商 id/名称、模型数、示例模型、类型分布）以及按子供应商勾选的开关。
4. 确认提交 `POST /api/admin/gateways`：服务端再次拉取目录并校验（防预览后被篡改），单事务内：
   - 写入 `gateways`；
   - 为每个选中的上游供应商 `INSERT providers`（继承 `base_url=根地址`、`api_key=加密网关 Key`、`format='openai'`、`endpoints` 附加 responses/anthropic/gemini 同址端点、`gateway_id/gateway_provider_key/gateway_kind`、`model_sync_enabled=false`）；
   - 写入各子供应商的模型（UUID 主键、`upstream_model_id` 为网关完整模型 id、`provider=子供应商 id`、启用、回填价格/元数据、补 series），新模型加入前沿 TEAM（沿用 `addModelsToFrontierTeams`）。
5. 网关更新（`PUT /api/admin/gateways/:id`）：修改名称/地址/密钥/范围/同步配置时，若地址或密钥变化，在同一事务内批量更新所有子供应商的 `base_url/api_key/endpoints` 并加密保存；子供应商启停状态、标签、模型级编辑不受影响。

### 5.2 同步（手动 + 定时）

新增 `server/utils/gateway-sync.js`：
- `syncGateway(gatewayId)`：
  - 读取网关配置并记录指纹（地址/密钥/options），拉取目录（事务外网络操作）；
  - 事务内 `SELECT ... FOR UPDATE` 校验指纹，按 `(gateway_id, gateway_provider_key)` 匹配现有子供应商：
    - 新上游供应商 → 自动创建子供应商；
    - 已有子供应商 → 同步模型：新增上游模型自动启用 + 前沿 TEAM；上游消失的模型禁用保留并清理 Key 绑定与 `team_models`（沿用 `clearDisabledModelBindings`）；已存在模型的参考价/元数据刷新，实际价仅 0 值回填；
    - 上游消失的子供应商 → 禁用该子供应商（其模型保持现状或一并禁用，方案取：子供应商 `enabled=false`，不删模型、不清标签/授权，重新出现时自动恢复 `enabled=true`）；
  - 同步结果写入 `gateways.last_sync_*`。
- 手动：`POST /api/admin/gateways/:id/sync`（审计动作新增 `ADMIN_GATEWAY_SYNC`），返回新增/启用/禁用/子供应商变更统计。
- 定时：`startGatewaySyncScheduler` 仿 `provider-model-sync`（60s tick、防重入、按 `model_sync_interval_sec` 到期筛选），在 `server/index.js` 启动并加入停止列表。
- 互斥与并发：同一网关定时与手动同时触发时以指纹 + 时间戳判断并发跳过；前端按钮同步中禁用。
- 现有按供应商的 `fetch-models / sync-models / cleanup-stale-models` 及批量同步/清理接口遇到 `gateway_id IS NOT NULL` 的子供应商时直接拒绝或跳过（返回提示「由网关统一同步」），避免把整个网关的模型列表错误写进单个子供应商。

### 5.3 生命周期与约束

- 删除网关（`DELETE /api/admin/gateways/:id`）：事务内对该网关所有子供应商复用现有删除清理逻辑（`purgeModelsCompletely`、用量引用置空、价格源清理、删 providers 行），再删网关；随后失效相关缓存/审计。
- 禁止单独删除子供应商：`DELETE /api/admin/providers/:id` 对 `gateway_id` 非空的供应商返回 409，提示到网关操作。
- 子供应商编辑：`POST /api/admin/providers` 若为网关子供应商，忽略/拒绝修改 `base_url / api_key / api_keys / format / endpoints / models_url / key_mode / quota_*` 等继承与连接字段（保留现有赋值或返回 400 并提示）；允许修改 `name / enabled / notes / billing_kind`、标签、模型编辑与批量操作。
- 网关启停：`enabled=false` 时请求链路按子供应商 `enabled` 决定（可联动把所有子供应商停用，或请求时检查网关状态；方案取：保存网关启停时同步设置子供应商 `enabled`，恢复时按原状态恢复，失败重试可再点同步）。实现时在网关表保留 `enabled`，并在读取子供应商时保持以 `providers.enabled` 为准，网关停用/启用事务内批量切换子供应商。
- 模型自动同步调度器（`provider-model-sync.js`）查询增加 `AND gateway_id IS NULL`；网关子供应商自身的 `model_sync_enabled` 不生效。
- 模型库、用户端模型库、路由组、TEAM 授权、计费、测试、归因等复用现有 `providers/models` 体系，无需改动数据形状；用户端仅把子供应商当普通供应商展示（后续可选加网关徽标）。

## 六、请求转发链路

- 子供应商 `base_url` = 网关根地址（如 `http://127.0.0.1:3425`），`format='openai'`，附加端点补 `responses / anthropic / gemini`（同 URL、不同 format）：
  - OpenAI Chat → `root/v1/chat/completions`；Responses → `root/v1/responses`；Anthropic → `root/v1/messages`；Gemini → `root/v1beta/models/<model>:generateContent`，均由 `upstreamUrl` 默认版本规则得出，与 Magpie 路由一致。
  - 请求时携带 `Authorization: Bearer <网关 Key>`（Anthropic/Gemini 由现有 `buildAuthHeaders` 决定；跨机访问 Magpie 使用网关 Key，本机回环亦可）。请求上游模型名即 `upstream_model_id`（如 `openai/gpt-5`、`group/<id>`），Magpie 按 `provider/model` 与 `group/` 解析。
- 子供应商走 `getProviderForRequest` / `readProviderCandidates`，`grp` 默认留空；多 Key、代理、请求头等保持默认，子供应商继承网关 Key 后再做单 Key 加密保存即可。

## 七、后台 API 一览

新增 `server/routes/admin/gateways.js`（挂载到 `server/routes/admin.js`）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/admin/gateways/preview` | 检测并预览子供应商/模型（不落库） |
| POST | `/api/admin/gateways` | 创建网关及子供应商、模型（事务） |
| GET | `/api/admin/gateways` | 网关列表（含子供应商数、模型数、同步状态；Key 仅返回 `has_key`） |
| GET | `/api/admin/gateways/:id` | 网关详情（含子供应商列表） |
| PUT | `/api/admin/gateways/:id` | 更新网关（名称/地址/Key/范围/同步配置，联动子供应商） |
| POST | `/api/admin/gateways/:id/sync` | 立即同步 |
| DELETE | `/api/admin/gateways/:id` | 删除网关及子供应商 |
| POST | `/api/admin/gateways/:id/toggle` | 启停网关（联动子供应商） |

改造现有接口：
- `GET /api/admin/model-library`：`visible_providers` 增加 `gateway_id / gateway_name / gateway_type / gateway_provider_key / gateway_kind`；响应新增 `gateways` 数组（含未展开模型数）。筛选参数可选新增 `gateway`。
- `GET /api/admin/providers`（`usage-logs.js` 中的列表）与详情：附带网关字段与 `gateway_locked` 标记。
- `POST /api/admin/providers`：对网关子供应商校验锁定字段。
- `DELETE /api/admin/providers/:id`、`provider-sync.js` 各接口：网关子供应商保护/跳过。

## 八、前端交互

1. **模型库页头部**：在「添加供应商」处提供下拉/二分入口：「添加供应商」与「添加网关系统」；「添加网关系统」打开网关向导。
2. **网关添加向导**（新文件 `public/js/admin/gateway-editor.js`，随 admin.html 加载）：
   - 类型选择：Magpie（可用）、其他 CrewRouter（置灰，预留）；
   - 基本信息：名称、网关地址、网关 Key、纳入范围复选框、定时同步开关与间隔；
   - 「检测并预览」按钮 → 展示上游供应商列表（勾选要纳入的子供应商、显示模型数量与示例），失败显示明确错误；
   - 保存成功后刷新模型库并提示可立即同步。
3. **模型库供应商目录**（`admin-model-library.js` + `admin-library-console-view.js`）：
   - 将同一 `gateway_id` 的子供应商聚合在「网关分组头」下：头部展示网关名称、类型、地址、启用开关、操作菜单（编辑网关 / 立即同步 / 启停 / 删除网关）；子供应商卡片沿用现有样式，名称旁保留上游供应商 id（`gateway_provider_key`）。
   - 供应商筛选下拉中按现有结构列出子供应商；如加入 `gateway` 筛选则在筛选栏显示网关选项（可选实现）。
   - 子供应商的「同步模型」按钮替换为「由网关同步」（点击触发网关同步或禁用提示）；「编辑」打开供应商编辑器时继承字段只读并显示「来自网关 <名称>」。
4. **供应商管理面板**：子供应商显示网关徽标；编辑时锁定继承字段；删除按钮置灰并提示。
5. **i18n**：新增文案补入 `lang/zh.json`、`lang/en.json` 及 `public/js/admin-library-i18n.js`（如适用）。

## 九、实施阶段建议

- **P0 数据与后端核心**：gateways 迁移；适配器接口与 Magpie 适配器；网关 CRUD/预览/同步/启停/删除接口；预览与同步拉取（含媒体与路由组）；子供应商保护与模型同步调度器排除；`/api/admin/model-library` 返回网关分组信息。
- **P1 前端**：模型库入口与网关向导、网关分组头与操作菜单、子供应商只读继承字段展示与锁定。
- **P2 完善**：定时同步调度器接入 `server/index.js`、审计动作与前端文案、供应商管理面板徽标、筛选/统计细节。
- **后续预留**：其他 CrewRouter 适配器（需 CrewRouter 侧提供按上游供应商拆分的模型目录；当前 `/v1/models` 仅返回 `owned_by: crewrouter`，届时在适配器内实现即可，不阻塞本方案）。

## 十、验证计划

- 单元/接口测试：
  - `server/scripts/test-gateway-magpie-adapter.js`：用本地伪造 Magpie HTTP 服务覆盖 `X-Magpie-Drawers/Prices` 头、`?kind=` 媒体与检索、`group/` 路由组、价格/元数据映射、错误与空列表。
  - `server/scripts/test-gateway-sync.js`：预览、创建、增量同步（新增/禁用模型与子供应商、绑定清理）、手动/定时、指纹并发、删除级联、子供应商锁定字段拒绝、现有 provider-sync 接口跳过网关子供应商。
  - 现有 `test-admin-model-library.js`、`test-provider-model-sync*`、`test-provider-sync-atomicity.js` 等回归。
- 浏览器测试：新增 `scripts/test-admin-gateway-wizard-browser.js`（模拟 Magpie 接口，验证预览→确认→模型库网关分组头→子供应商卡片→同步/编辑/删除）；更新模型库相关 UI 测试。
- 验证命令沿用 `docs/admin-model-library.md` 的清单，并确认 `node --test` 相关脚本通过后提交。

## 十一、非目标与待确认小项

- 不把网关内的配额、账号（`/v1/magpie/accounts`、`/v1/magpie/quotas`）拆成 CrewRouter 的供应商额度卡片；现有 Magpie 额度查询模式保持不动。
- 不新增 `context_window / max_output_tokens` 等模型元数据列（现有表无对应列），仅在同步结果中暂存/展示，避免扩大迁移面；如需展示可后续加列。
- 是否需要在网关停用时联动禁用全部子供应商（方案默认联动，保存网关启停时事务内批量切换子供应商 `enabled`）。
- 价格参考价按现有 models.dev 同步约定保存（上游 USD/百万 ÷ 1000 写入每千 token 参考价列），不做实时汇率换算写入模型价，自动倍率模块保持独立。
