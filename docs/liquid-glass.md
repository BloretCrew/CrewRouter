# 晶液与内置主题

CrewRouter 内置皮肤默认为「晶液」，以 [BloraPanel main@6b5366c](https://github.com/BloretCrew/BloraPanel/tree/6b5366c3b6c699334417601278e1dde8661963ec/web/src/theme) 显式开启的 `liquid` 为视觉基准。保留 CrewRouter 的产品导航、桌面页面、移动端底栏和组件交互，不移植 BloraPanel 的桌面窗口管理、Dock 或工作区。迁移前的代码差异见[对齐方案](liquid-glass-alignment-plan.md)。上游及第三方许可见 [`public/assets/theme-notices.txt`](../public/assets/theme-notices.txt)。

## 使用

- 控制台「用户设置 → 界面设置」、管理后台「系统设置 → 外观」可切换七套配色、入口图标材质和性能优先。默认冰蓝、磨砂、性能优先关闭；绯红使用上游的瓷白/石墨雾壁纸及独立的明暗强调色。暗色、亮色和跟随系统由原有 `theme.js` 管理，不与配色混用。插件主题继续由 `plugin-runtime.js` 管理。
- 「主题壁纸」用同一个斜切 SVG 和实际明暗令牌生成七款预览，选中态与主题配色保持一致；「原壁纸」只显示六张原插画，保留独立选择；「自定义」只显示上传和图片地址。自定义图片不经过壁纸画布。Web 外观按当前 origin 保存；Electron 自带启动页/设置页保存自己的外观，不覆盖远程实例配置。
- 已移除旧玻璃强度滑块、预览和单独的效果开关。`crewrouter-liquid-appearance` v3 保留旧壁纸及配色；旧 0% 强度、减弱效果或减弱动效会迁入性能优先，其余百分比不再使用。系统减少透明度独立关闭实时透镜。
- 性能优先按 BloraPanel 的主开关和「细项设置」组织：窗口与常驻栏、临时浮层（着色表面 / 实时模糊）、选中指示器、界面过渡动效和阴影可单独配置。常驻栏预烘焙仅采样主题壁纸，自定义或原壁纸使用可读实色。Safari/Firefox 等不支持 SVG backdrop 时保持轻模糊或实色；窄屏默认仅对移动导航的小表面启用实时透镜。

## 文件与职责

| 路径 | 职责 |
| --- | --- |
| `public/js/theme-runtime.js` | 内置主题注册、样式互斥、持久化、设置入口、切换和生命周期 |
| `public/js/liquid-optics.js` | 上游光学配方、尺寸/曲线、位移图缓存、SVG 滤镜结构与原位更新 |
| `public/js/liquid-switch.js` | Blora 开关的按下、拖动预览和释放行为；仍由原生 input/Blora 发业务事件 |
| `public/js/liquid-glass.js` | 晶液偏好、壁纸、CrewRouter DOM 适配、弹层发现、水滴、兼容 API |
| `public/css/liquid-glass.css` / `liquid-material.css` | 七色盘、材质及组件皮肤、令牌桥接、降级规则；后者在页面样式后加载 |
| `public/css/liquid-glass-pages.css` / `auth-shell.css` / `mobile-tabbar.css` | 公开页、认证壳和移动导航布局和对应材质；继续用现有 DOM |
| `CrewRouter-Desktop/scripts/prepare-theme-assets.js` | 复制 Web 主题源到打包的 Tauri 静态渲染目录。Remote 仍由目标服务供页，不注入 |

真实透镜用于浮动控制层，以及当前页可见的一级背景板块。非 `.content-section` 的一级玻璃板块使用 `data-liquid-surface="panel"`，由同一注册逻辑和性能选项接管。模型库介绍栏、范围卡和供应商额度外壳共用同一配方。表格行、额度小卡和内部工具栏不再叠加独立滤镜；离屏板块注销透镜。登录卡和通知沿用自己的光学配方。玻璃面为 `backdrop-filter: var(--lens, var(--g-fallback))`；遮罩只着色；不在有过滤器的祖先上再叠光学滤镜。登录卡采用 `window` 配方，普通菜单为连续 `menu` 配方；大面板必要时才进行四边分区。水滴的填充在文字下，`.ind-rim` 在文字上；移动 TabBar 仍使用原有 `--tab-index` 手势系统。

Desktop（Tauri）的严格晶液重写只通过 `src/renderer/desktop-liquid.css`（在 `liquid-material.css` 之后加载的 `.lg-desktop` 作用域覆盖层）和 `liquid-chrome.js` 校准归档 `themes/skins/liquid` 的最终参数（`--g-depth`、`--g-tint-menu` 浅 `.58`、`--g-fallback-menu`、同心圆角 `28→20→12`、平涂 accent、可拖水滴设置侧栏与归档线稿图标），不修改本表的 Web 全局样式。在 WebKit（WKWebView / WebKitGTK）下实时 SVG 折射不启用，按规范退回归档官方 `--g-fallback` 模糊材质。详见 [Tauri 架构说明](tauri-desktop.md)。

业务页面可以继续使用 `.lg-page` / `.lg-scope`、`--lg-*` 桥接令牌，以及 `window.CrewRouterLiquid.scan()`（例如挂载动态弹窗或通知卡之后）、`toast()` 和 `setAppearance()`。不要增加 document 级 `childList` 观察器：它容易与 Blora 组件重新渲染互相触发。自定义浮层优先在打开/关闭时用现有组件事件接入；面板尺寸取实际 `::part(panel)` 或内容节点，而不是满屏宿主。

## 添加新内置主题

1. 增加独立样式文件和启动脚本；在通用主题入口按 `theme-runtime.js → 各主题注册脚本 → start()` 排列，使用 `media="not all"` 预加载非默认皮肤样式。可登记多个样式表，不要把未来皮肤写进晶液 CSS。新样式用 `:root[data-skin="your-id"]` 约束全局规则，并提供自身的语义色及与现有 `--blora-*` / 页面令牌的映射。
2. 注册主题。`mount` 同步装配；异步工作需要检查 `scope.signal.aborted`。离开时运行时自动禁用旧样式、终止 `listen` 监听、`observe` 观察器和 `frame`/`later` 并执行清理函数。临时 DOM、样式属性、动画状态都由创建它的主题负责撤销。

   ```js
   window.CrewRouterThemes.register('example', {
     label: '示例主题',
     sheets: [...document.querySelectorAll('link[data-crewrouter-skin="example"]')],
     mount(scope) {
       // 示例：事件触发时更新该皮肤独有的外观。
       scope.listen(document, 'crewrouter:skin', updateExample);
       scope.cleanup(() => removeExampleDecorations());
     },
   });
   ```

3. 内置注册表拥有自己的选择键 `crewrouter-builtin-skin`。已注册两个或更多主题时，`[data-skin-picker]` 自动显示；未知/已撤下的 id 回退晶液。运行时通过 `CrewRouterThemes.activate(id)` 切换，并发布 `crewrouter:skin` 事件。不要接管系统明暗、改写插件主题选择或在主进程开放额外 IPC。将共享资源同步加入桌面资产清单、全部 Web 入口及服务端 OAuth 模板。
4. 如需新增主题选项，使用主题自己的偏好与设置宿主。样式文件按页面加载顺序验收；切换时确认没有残留滤镜、壁纸、定时器或行内材质。只有一个生产皮肤是有意设计；测试会临时注册第二皮肤验证切换，而不发布半成品主题。

## 控制台加载与组件兼容

- `/console` 和 `/admin` 共用同一份 Blora 2.1.0 运行时。`scripts/flatten-blora-css.js` 保留层级地展开 vendor CSS 的 `@import`，避免两端首屏分批请求 93 个子样式；`--check` 可验证生成物。Chart.js 固定为本地 4.4.1，只在统计页需要时加载。
- `console-startup.js` 提前发起身份请求；`console-startup.css` 先保证体积轻量的样式就位，随后直接展示真实侧栏、页头与当前页面分区，并按自上而下的顺序错峰淡入，不等待全部脚本执行完毕或使用全屏遮罩。加载期间只显示顶部细进度条，身份请求返回后再补齐真实数据，加载阶段不计算壁纸栅格和折射。内容数据请求仍由各入口控制，不把身份或业务数据跨页落盘。
- `blora-select` 和 `blora-dropdown` 保留原有选项、事件和键盘操作，晶液只接管材质和浮层定位：外壳不画第二层边框、背景或焦点；支持 Popover API 时将菜单提升到浏览器顶层，避开玻璃祖先和滚动容器，并根据视口翻转、限高。无 Popover API 则保留原组件定位。选中项只有对勾和强调文字，实心色块只表示当前悬浮或键盘焦点。
- 原生单选 `<select>` 在支持 Popover API 时共用同一菜单材质，原元素继续持有值、表单校验、标签和 `input/change` 事件。原生多选、列表框、显式 `data-native-select` 保持浏览器实现；传统自绘菜单使用统一菜单材质，可通过 `data-liquid-surface="menu"` 补充登记。模型库筛选器显式提供空值的「全部」标签，避免 Blora 将空值误画成无文本。
- 统计胶囊（`.cr-health-pill`）用小面透镜、菜单着色和浮层阴影，不再堆旧边框或高饱和模糊。胶囊与筛选栏嵌在已有玻璃的大板块内时用轻填充而不叠第二层实时滤镜。

## 验证

使用隔离 demo 配置/端口，不连接生产数据库。先分别运行：

```sh
node scripts/verify-blora-correction-browser.js --server
node scripts/verify-blora-correction-browser.js --chrome
```

再执行：

```sh
node scripts/test-liquid-theme-browser.js
node scripts/test-liquid-wallpaper-browser.js
node scripts/test-liquid-controls-browser.js
node scripts/test-liquid-mobile-motion-browser.js
# 需要本机可解析 playwright；端口应与隔离 demo 一致
BLORA_TEST_URL=http://127.0.0.1:18571 node scripts/test-liquid-library-surfaces.js
BLORA_TEST_URL=http://127.0.0.1:18571 node scripts/test-liquid-startup-appearance.js
npm --prefix CrewRouter-Desktop run syntax
xvfb-run -a npm --prefix CrewRouter-Desktop run test:electron:launcher
```

新主题测试包括有效光学参数、滤镜拓扑、保留 `feImage` 节点、旧偏好、七色盘、真实指针开关与性能优先细项、透明度降级、热切换清理、390px 移动底栏和刷新持久化。无头 Chromium 的计算样式检查和 Electron 交互检查不能替代真机 Safari/Android GPU 帧率或逐像素视觉签收。
