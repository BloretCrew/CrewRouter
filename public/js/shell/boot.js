/* CrewRouter 统一单壳启动编排
 *
 * 执行时机：defer 脚本末尾（DOMContentLoaded 之前）。
 * 任务：
 *   1. 调用 CrewShell.bootInitial()：挂载导航、惰性实例化当前作用域控制器（其构造函数自行 init）；
 *   2. 控制器就绪后同步一次跨作用域 hash（如控制台实例加载完后发现 URL 指向 admin hash）；
 *   3. 补齐单壳内配置表单模块（agent-web、request-quota、benchmark-ranking、masking）在子树后挂载时的事件绑定；
 *   4. 暴露 window.CrewShell 供测试与外部入口调用。
 */
(function () {
  'use strict';
  if (window.__crShellBooted) return;
  window.__crShellBooted = true;

  const shell = window.CrewShell;
  if (!shell) return;

  // 补齐设置页配置表单的事件绑定（幂等）
  function rebindConfigForms() {
    try {
      const scope = shell.scope;
      if (scope === 'team') {
        window.CrewRouterRequestQuotaConfig?.rebind?.();
        window.CrewRouterAgentWebConfig?.rebind?.();
        window.CrewRouterBenchmarkRankingConfig?.rebind?.();
      }
      // masking-config 的 bind 幂等（data-cr-masking-bound 标记）
      window.CrewRouterMaskingConfig?.bind?.();
    } catch (e) {
      console.warn('[CrewShell] rebind config forms failed:', e);
    }
  }

  window.addEventListener('crewrouter:page', () => {
    rebindConfigForms();
    window.CrewShellNav?.syncNavigation?.();
  });

  document.addEventListener('DOMContentLoaded', () => {
    // 非激活控制器异步 init() 完成时若自己修改了 hash，统一由 CrewShell 校正
    shell.bootInitial().catch(err => {
      console.error('[CrewShell] boot failed:', err);
    });
  });
})();
