# Blora Design 正式接入记录（Tauri 版）

## 版本与来源

启动页使用官方 npm 包 `@bloret-crew/blora-design@2.1.0` 发布产物，不使用 CDN，也不引入 1.x 的 `blora-btn` / UMD `blora.js`。

## 资源准备与加载方式

Tauri 通过 `frontendDist`（`src/renderer`）以 `http://tauri.localhost`（Linux/Windows）或 `tauri://localhost`（macOS）同源提供静态页面，运行时无法直接读取项目根目录的 `node_modules`。因此由 `npm run prepare:renderer` 中的 `scripts/prepare-blora-assets.js` 把官方包 `dist` 下的全部 CSS 及 `blora.global.js`、`icons-full.global.js` 复制到 `src/renderer/vendor/blora-design/`（该目录不入库，打包时随 `frontendDist` 一起进入安装包），页面通过相对路径 `vendor/blora-design/...` 直接 `<link>` 加载。

`test/renderer.test.js` 会校验 vendor 文件与官方包逐字节一致，并检查 `index.html` 引用的资源存在。

## 晶液覆盖

视觉层按 `BloraDesign3-ARCHIVE` 的 `liquid` skin 重写：主题 token 与玻璃材质来自生产晶液引擎（`theme-assets/`，由 `prepare-theme-assets.js` 从主仓 `public/` 同步），Desktop 启动页专属差异只放在 `src/renderer/desktop-liquid.css`（在 `liquid-material.css` 之后加载），不改动上游晶液引擎源码。

## 可验证性

不依赖外网即可获得全部 CSS/JS；本地冒烟测试通过 `CREWROUTER_DESKTOP_SMOKE=1` 在真实 WebKitGTK 中检查桥与首屏渲染。
