# 模型卡片图标剩余任务

> 基线日期：2026-12-20
> 范围：模型卡片上的模型系列图标、平台图标、匿名模型图标，以及相关接口和选择器中的图标一致性。

## 当前基线

- `models` 共 1793 个模型，当前规则可解析 1775 个具体图标，18 个回退到 `/icons/series/generic-model.svg`。
- 18 个待处理模型分为四类：
  - OpenCode 目录可确认的 4 个：`cat-jam-free`、`exo-free`、`fledge-alpha-free`、`space-bunny-free`。
  - InferX 可确认的 1 个：`Agents-A1`。
  - 匿名模型 3 个：`stealth/ox-alpha`、`stealth/space-bunny-alpha`、`stealth/union-alpha`。
  - 平台自有或公开目录无法确认的 10 个：OpenLux、astrdark、xiaorongtech、新疆幻城、狼小嗷等平台模型。
- 已准备 6 个平台/系列图标素材：`openlux.svg`、`astrdark.png`、`xiaorongtech.svg`、`hcnsec.png`、`laolibuhuifei.ico`、`inferx.svg`，并已接入共享规则（2026-12-28 核对）。
- 模型卡片榜单已接入 Artificial Analysis 与 Arena 的来源图标、颜色区分、虚线下划线排名、悬停玻璃气泡及完整信息展示；本轮不重复实现榜单功能。

## 1. 补全模型级映射

- [x] 在 `public/js/model-series-rules.js` 中为 4 个 OpenCode 目录模型增加精确映射，解析到 `/icons/series/opencode.svg`。
- [x] 为 `Agents-A1` 增加 InferX 映射，解析到 `/icons/series/inferx.svg`。
- [x] 为 `stealth/*` 增加独立匿名模型图标 `/icons/series/anonymous-model.svg`，保持匿名语义，不映射到 OpenRouter 或其他真实厂商。
- [x] 保持解析优先级：模型系列图标、已有显式系列图标、平台级图标、模型自身 `icon_url`、最终通用兜底。

## 2. 补全平台级兜底规则

- [x] OpenLux：按供应商名称或域名解析到 `/icons/series/openlux.svg`。
- [x] `api.astrdark.cyou`：按供应商名称或域名解析到 `/icons/series/astrdark.png`。
- [x] `xiaorongtech`：按供应商名称或域名解析到 `/icons/series/xiaorongtech.svg`。
- [x] 新疆幻城 / `api.iamhc.cn` / `api.hcnsec.cn`：按供应商名称或域名解析到 `/icons/series/hcnsec.png`。
- [x] 狼小嗷 / `ai.laolibuhuifei.com`：按供应商名称或域名解析到 `/icons/series/laolibuhuifei.ico`。
- [x] 检查平台规则是否覆盖所有已知无系列模型，同时确保不会把未知供应商或匿名模型错误映射到无关品牌。

## 3. 规范化图标素材

- [x] 将 `inferx.svg` 的 `currentColor` 改为固定可见颜色，并补充适合深浅主题的底板。
- [x] 新增 `anonymous-model.svg`，确保与通用占位图有明显视觉区分。
- [x] 检查新增 SVG 的 `viewBox`、尺寸、外部引用和固定颜色。
- [x] 验证 `.ico`、`.png`、`.svg` 在 20px 模型卡片图标尺寸下清晰可见。
- [x] 确保所有新图标文件位于 `public/icons/series/` 并随仓库提交。

## 4. 统一前后端和各页面入口

- [x] 服务端继续通过共享规则为接口响应补充 `series_icon_url`。
- [x] 检查接口是否完整保留 `upstream_model_id`、`provider_name`、`provider_base_url`、`series`、`icon_url` 等模型身份字段。
- [x] 检查并修复以下页面与选择器的图标呈现：
  - 用户端模型库 `console#modelLibrary`
  - 管理端模型库 `admin#adminModelLibrary`
  - 管理端模型管理 `admin#adminModels`
  - API Key 模型选择器
  - Playground 模型选择器
  - Team 模型管理
  - 使用日志、错误日志、统计排行榜和模型归因弹窗
- [x] 排查 Blora 选择器缓存路径，避免通用图标被缓存后覆盖修正后的具体图标。

## 5. 验证与回归测试

- [x] 运行现有测试：

```bash
node server/scripts/test-model-series.js
node server/scripts/test-model-identity.js
node server/scripts/test-model-identity-data.js
node server/scripts/test-admin-model-library.js
```

- [x] 在 `server/scripts/test-model-series.js` 中补充本次新增映射、平台兜底、匿名图标和图标资源存在性的覆盖。
- [x] 通过真实浏览器检查各模型卡片：
  - 18 个当前通用图标模型全部解析为具体图标。
  - 所有模型卡片 `<img>` 均加载成功，`naturalWidth > 0`。
  - 当前已知模型通用图标数量降为 0，未知未来模型仍能回退到通用图标。
  - 新增图标 URL 全部返回 HTTP 200。
  - 榜单来源图标、系列图标、颜色区分、排名虚线下划线、悬停玻璃气泡、完整信息和去掉 `max` 标记均正常。

## 6. 整理并提交 Git

- [x] 检查此前未提交的模型卡片和图标相关修改，确认没有夹带无关变更。
- [x] 将 `public/js/model-series-rules.js` 和新增图标文件加入提交。
- [x] 排除运行生成的 `.blora/` 目录。
- [x] 运行 `git diff --check` 后提交，提交说明使用简体中文或仓库既有风格。

## 完成标准

- 已知 18 个模型全部显示具体图标；通用图标仅用于未来无法识别系列且所属平台也未知的模型。
- 用户端、管理端、选择器、日志、统计和模型归因中的模型图标解析一致。
- 所有相关测试和真实浏览器验收通过，工作区无待提交的本轮任务改动。
