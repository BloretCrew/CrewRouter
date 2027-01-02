// 示例插件·二期能力 前端脚本
(function () {
  'use strict';

  const PLUGIN_ID = 'example-capabilities';

  if (!window.CrewPluginRegistry) window.CrewPluginRegistry = {};

  function bannerHtml(message) {
    return '<div>'
      + '<span><span data-fluent-icon="puzzle-piece-20-regular" data-fluent-size="20" aria-hidden="true"></span></span><span>' + message + '</span></div>';
  }

  window.CrewPluginRegistry[PLUGIN_ID] = {
    pages: {
      renderPage(container, helpers) {
        container.innerHTML = ''
          + '<div class="section-header"><div>'
          + '<h2><span data-fluent-icon="puzzle-piece-20-regular" data-fluent-size="20" aria-hidden="true"></span> 二期能力演示</h2>'
          + '<p>由插件 example-capabilities 注册，演示第二期完整能力面（provider 格式 / API Key / 计费 / 统计维度 / 定时任务）。</p>'
          + '</div></div>'
          + '<div class="blora-card blora-stack" data-size="sm">'
          + '  <div id="capOverview">加载中…</div>'
          + '</div>'
          + '<div class="blora-card blora-stack" data-size="sm">'
          + '<b>本插件演示的能力：</b>'
          + '<ul>'
          + '  <li>provider:registerFormats —— 注册 mock 上游格式与 openai→mock 协议转换器</li>'
          + '  <li>provider:select —— 干预同组供应商排序（test 优先）</li>'
          + '  <li>apikey:validate / apikey:created —— Key 自定义校验与创建回调</li>'
          + '  <li>billing:calculate —— 按 config.costRatio 调整计费</li>'
          + '  <li>stats:record —— 用量记录附加统计维度（统计页「插件维度」卡片）</li>'
          + '  <li>cron —— 每 5 分钟定时任务写入 KV</li>'
          + '</ul>'
          + '</div>';

        helpers.fetchJSON('/api/plugins/' + PLUGIN_ID + '/overview').then((d) => {
          const el = container.querySelector('#capOverview');
          el.innerHTML = '<span data-fluent-icon="clock-20-regular" data-fluent-size="20" aria-hidden="true"></span> 定时任务已执行 <b>' + d.cronTicks + '</b> 次，最近一次：' + helpers.esc(d.lastTick || '-')
            + '<br>最近一次 Key 校验：' + helpers.esc(d.lastValidateAt || '-');
        }).catch((e) => {
          container.querySelector('#capOverview').textContent = '调用失败：' + e.message;
        });
      }
    },
    slots: {
      renderStatsBanner(container, helpers) {
        container.innerHTML = bannerHtml('二期能力插件已启用 — 可在下方「插件维度」卡片查看由 stats:record 写入的统计元数据');
      }
    }
  };
})();
