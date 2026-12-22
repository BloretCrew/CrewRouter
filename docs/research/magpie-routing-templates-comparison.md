# magpie 路由组模板（Routing recipes）机制研究

> 对照对象：`materials/magpie/internal/provider/grouptemplate.go` 及相关实现。
> 目标：讲清 Routing 页面的六个模板（硬难题给强模型/便宜优先/永不卡住/计划优先/最快优先/均匀分担）分别是如何从“用户自己的模型”里自动生成的，以及 CrewRouter 可以借鉴什么。

---

## 一、结论摘要

magpie 的六个模板**不是写死的模型清单，也不是人工配置的预设**。它们是一套「**用模型目录的价格、发布日期和 id 命名特征，现场推算出强/便宜模型，再拼成 Group 结构（成员 + 策略 + 规则 + 分类器）**」的规则引擎：

1. 每次打开 Routing 页（`GET /api/groups` 内嵌 `templates` 字段）都基于用户当前已接入的模型重新计算六个模板；模板生成的组没有成员时不可用，并明确告诉用户缺什么（`Need*`）。
2. 「哪个是强模型、哪个是便宜模型」完全由 `rating` 推断：
   - 强模型：已知厂商（`MakerPrice` 命中）> 厂商目录价 ≥ $10/M 输出的旗舰 > 非小模型 > 发布更新 > 价格更贵；超过 $100/M（`tooDear`）的排除。
   - 便宜模型：价格 ≤ 强模型 1/4，或更便宜且 id 带 `mini/flash/haiku/...` 等小模型词；已知厂商优先、`tiny` 词（nano/lite/tiny 或 ≤15B）靠后、发布更新及更贵者优先。
   - 非聊天模型（embed/image/tts/whisper/...）用正则剔除。
3. 每个模板再按自身语义组合成具体 Group：
   - `smart`：成员 `[强, 便宜]`，一条规则 `Compact → 便宜`，按需 `Images → 强`，加两条意图规则 `IntentHard → 强`、`IntentEasy → 便宜`，并自动挑选分类器（有决策 API 用 Jev，否则选最便宜的非推理小模型）。
   - `thrifty`：成员 `[便宜1, 另一供应商的便宜2(可选), 强]`，规则 `Effort=high → 强`，按需 `Images → 强`。
   - `steady`：每家供应商最强的模型，最多 3 家，按序依次尝试。
   - `plan`：同上，但把 `BillingKind()==plan`（订阅或 Token 套餐）的供应商排在按量付费之前；若没有任何计划供应商则不可用并提示 `NeedPlan`。
   - `fast`：同 `steady` 的成员，但组 `Routing=Fastest`（按最近首 token 延迟与生成速度排序）。
   - `even`：取「最强模型」这个具体模型，在所有提供它的供应商里（最多 4 家）各取一份，`Routing=Rotate` 轮流使用。
4. 模板是**可跟随的**：从模板添加的组带 `Template` 字段，之后每次 `buildGroupsIn` 重建组时会用 `followTemplate` 重新按当前模型重算成员/策略/规则/分类器；用户一旦手动修改这些项（成员、路由、规则、分类器、权重等），组就变成用户自己的（`followsAfter` 用 `picksOf` 对比决定），重命名/备注不算修改。若模板当前无法生成，保留旧选择，不会变空。
5. 前端呈现：用户还没有自己的组时，页面顶部以卡片展示六个模板（可用卡片显示成员箭头链 + Add/Edit first，不可用卡片置灰并显示缺什么）；已有组后模板收进「Templates」菜单。点击 Add 直接保存为一个带 `Template` 标记的新组（id 冲突自动加编号，绝不覆盖已有组）。

---

## 二、判定依据细节

### 2.1 模型强弱 / 便宜的评分（`rated` / `strongest` / `cheapest`）

- `templateModels()` / `ratedIn()` 遍历所有被提供且非 Group、非 `nonChat` 的模型：
  - 输出价 `out` 优先取 `MakerPrice(model)`（厂商自己的目录价，这样订阅/转售副本按模型本来的定价称重），其次取该 provider 实际配置的价格（不含时段费率窗口）。
  - `maker`：模型是否由某个已知 preset 厂商生产（避免把来路不明 relay 的模型当成旗舰）。
  - `small/tiny`：按模型 id 的词法判断（`mini/nano/flash/haiku/lite/small/air/turbo/fast/instant/tiny/highspeed` 及 `8b`、`15b` 之类的参数量后缀）。
- `strongest` 排序（stable）：`maker` 优先 → 输出价 ≥ `frontierOut`(10) 的旗舰优先 → 非 small 优先 → `Released` 更新优先 → 输出价更贵优先；`out > tooDear`(100) 的模型（如按分钟长时间思考的 pro 模型）剔除。
- `cheapest(ms, strong)`：排除强模型自身；当两者都有价格时要求 `m.out <= strong.out/4` 或（`m.out < strong.out` 且 m 是 small 而强模型不是）；没有价格时退化为「小模型相对非小模型」。随后排序：maker 优先 → 非 tiny 优先 → 发布更新优先 → 输出价更贵优先（即便宜模型里“最能打的”）。
- 分类器 `classifierFor`：有可用决策模型 `OfferedDeciders` 直接用（如 TypeSafe Jev）；否则在所有 priced 且 `!Reasoning && !tiny` 的模型里挑输出价最低的；若它比模板的便宜模型还贵，则退回用便宜模型本身。
- 整个 `Templates()` 调用只排序一次（`templateRanks` 缓存 `strong` 与 `cheap`），避免每次加载 Routing 页重复排序全目录（注释提到约 1MB 开销）。

### 2.2 计划 vs 按量付费（`billing.go` 的 `BillingKind`）

- 用户显式设置的 `Provider.Billing`（`plan`/`payg`）优先。
- 其次按内建知识推断：
  - 有登录账号（`Account != nil`）→ `plan`。
  - `planPresets`（kimi-code、qwen-token-plan、opencode-go、clinepass 等）→ `plan`。
  - `unsaidPresets`（minimax、modelscope、nvidia、longcat 等）或 decision 类 preset → 未知（空）。
  - 否则看其所在 Region 名称是否含 `Plan` / `Pay as you go`；同名端点混用或 `plansMixed()` 时返回 `mixed`。
- 模板 `plan` 只有在存在 `BillingKind()==plan` 的候选时才可生成，否则 `need=plan`。

### 2.3 各模板生成的 Group 字段对照

| 模板 | 成员 | Routing | Rules | Classifier |
| --- | --- | --- | --- | --- |
| `smart` | `[强, 便宜]` | `order` | `compact → 便宜`；仅当强模型看得见图而便宜模型不行时加 `images → 强`；`intent=hard → 强`；`intent=easy → 便宜` | `classifierFor(...)` |
| `thrifty` | `[便宜, 另一供应商便宜(可选), 强]` | `order` | `effort=high → 强`；按需 `images → 强` | 无 |
| `steady` | 每个 provider 最强（≤3 家） | `order` | 无 | 无 |
| `plan` | 同 `steady`，`plan` 供应商排在前面 | `order` | 无 | 无 |
| `fast` | 同 `steady` | `fastest`（`Fastest` 策略） | 无 | 无 |
| `even` | 「最强模型」在提供它的各 provider（≤4 家）各一份 | `rotate`（`Rotate` 策略） | 无 | 无 |

`thrifty` 特意选「另一供应商的另一款便宜模型」夹在中间：同一模型换一家通常照样失败；没有才退而选另一供应商同款。

### 2.4 模板跟随（`Group.Template` / `followTemplate` / `followsAfter`）

- `AddTemplate` 保存时设置 `g.Template = kind`，名字/id 冲突通过 `freeGroupName` 编号。
- 每次 `buildGroupsIn` 读取组时，若 `g.Template` 非空且合法则调用 `followTemplate`：按当前 `ratedIn(entries)` 重算 `Members/Routing/Rules/Classifiers`，并清空所有「用户自己改出来的字段」（`Match/Placed/Off/Fast/Ultra/Standard/Weights/Caps/EffortMaps`）。
- 模板当前生成失败（`t.Why != ""` 或空成员）时直接返回原组，保证组不会变空。
- 保存路径的 `followsAfter`：若用户提交的保存没有显式 `template`，沿用已保存的；只有提交的 picks（成员/策略/规则/分类器等，由 `picksOf` 序列化比对）与当前模板推算结果一致时继续保持跟随；改了就永久变为用户自有（“magpie 的默认不覆盖用户自己的选择”）。
- 规则与 Group 中其他很多字段（如 `Group.Placed/ Match`）兼容，且模板生成的规则自带继承能力。

### 2.5 与调度/策略的衔接

- `fastest` 依赖网关保留的近期速度数据（TTFT/TPS 衰减平均）。

---

## 三、CrewRouter 现状与可借鉴价值

CrewRouter 当前：
- `providers` 表有 `grp`（同组内加权轮询选择，`server/utils/provider-selector.js` 的 `selectHealthyWeighted`）、`endpoints` 回退（`key-fallback.js`）；模型表 `models` 只有输入/输出/缓存价格、倍率、`billing_mode` 字段，**没有「订阅/套餐 vs 按量付费」标记、没有发布日期、没有推理/视觉能力标记**。
- 路由选择是单一策略（同组加权轮询 + 冷却时间），没有「命名路由组 / 条件规则 / 分类器 / 多策略」这些概念。

值得借鉴（按性价比排序）：

1. **模型强弱/便宜的推导规则**：即使不做完整 Group，也可复用这套「按输出价 + 小模型词 + 参数量」判断来在管理端自动标注「旗舰/轻量」模型，或给自动选型/排序提供依据。CrewRouter 已有 `output_price_per_1k_tokens`，可直接映射 `out`。
2. **Template 式的“一键建组”**：CrewRouter 若要引入路由组，可先落地 `steady/plan/fast/even` 这四种纯「成员+策略」的模板，成本低、不依赖分类器；`smart/thrifty` 依赖规则与分类器，可后置。
3. **plan 优先的 billing 判定**：为 provider 增加「订阅/套餐 vs 按量」字段或从套餐供应商名称推断，即可实现“已付费额度先用”。这是很实用的运营诉求。
4. **跟随模板但尊重用户修改**：`Template` 标记 + `picksOf` 比对 + 保存时区分「自动推算」与「用户编辑」的设计，避免自动更新覆盖用户定制。简单说就是“默认策略不覆盖用户显式设置”。
5. **不可用模板的显式缺项提示（Need*）**：`NeedProvider/NeedProviders/NeedCheap/NeedPlan`，以及卡片置灰与缺什么说明，对引导用户补全配置很友好。
6. `even` 模板「同一最强模型跨多供应商/账号轮流用」对多账号聚合有直接价值，可对应 CrewRouter 的 provider 多账号/多 key 轮流。

不建议照搬：`smart` 的意图分类器需要额外的分类模型调用链路、`Turn` 级规则锁定与规则命中的完整基础设施；`thrifty` 需要 `Effort` 字段与 `compact` 识别，属于较高投入，可在有规则引擎后再补。

---

## 四、关键源码索引

- `internal/provider/grouptemplate.go`：模板定义（`TemplateSmart/Thrifty/Steady/Plan/Fast/Even`）、`rated`/`strongest`/`cheapest`、`templateOf`/`templatesOf`、`AddTemplate`、`followTemplate`、`followsAfter`、`picksOf`。
- `internal/provider/billing.go`：`BillingKind`、`planPresets`、`unsaidPresets`、`regionBilling`。
- `internal/provider/models.go`：`MakerPrice`（厂商目录价，决定强弱称重）。
- `internal/provider/group.go`：`Group` 字段（`Template`、`Rules`、`Classifier`、`Routing` 等）、`buildGroupsIn`。
- `internal/routes/strategies.go` / `fastest.go` / `round.go`：`Fastest`、`Rotate` 等策略实现。
- `internal/gui/groups.go`：`GET /api/groups` 返回 `templates`；`groups/save` 的 `template` 处理。
- `internal/gui/assets/plugins/routing/client.js`：`TPL` 名称与说明文案、`templateCards`、`templateButton`、`addTemplate`、`editTemplate`。
- `internal/provider/grouptemplate_test.go` / `grouptemplate_follow_test.go` / `grouptemplate_rank_test.go`：模板生成与跟随的测试断言。
