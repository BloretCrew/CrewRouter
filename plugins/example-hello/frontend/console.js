// 示例插件前端脚本：向 CrewPluginRegistry 注册页面与插槽渲染函数
(function () {
  'use strict';

  const PLUGIN_ID = 'example-hello';

  function bannerHtml(message) {
    return '<div>'
      + '<span><span data-fluent-icon="puzzle-piece-20-regular" data-fluent-size="20" aria-hidden="true"></span></span><span>' + message + '</span></div>';
  }

  if (!window.CrewPluginRegistry) window.CrewPluginRegistry = {};

  window.CrewPluginRegistry[PLUGIN_ID] = {
    pages: {
      renderPage(container, helpers) {
        container.innerHTML = ''
          + '<div class="section-header"><div>'
          + '<h2><span data-fluent-icon="puzzle-piece-20-regular" data-fluent-size="20" aria-hidden="true"></span> 插件示例</h2>'
          + '<p>由插件 example-hello 注册的完整页面，演示插件系统的页面、API、存储与钩子能力。</p>'
          + '</div></div>'
          + '<div class="blora-card blora-stack" data-size="sm">'
          + '  <div id="exHelloMsg">加载中…</div>'
          + '  <button id="exHelloBtn" type="button" class="blora-button" data-variant="primary" data-size="sm">调用插件自有 API（+1 访问）</button>'
          + '  <span id="exHelloCount"></span>'
          + '</div>'
          + '<div class="blora-card blora-stack" data-size="sm">'
          + '本页演示的能力：控制台自定义页面（A1）、插件自有 HTTP API（B4）、KV 存储（G1）。'
          + '统计页顶部的横幅来自插槽（A3/E1）；网关请求日志见服务端 <code>[plugin:example-hello]</code>（C2/C4）。'
          + '</div>';

        const msgEl = container.querySelector('#exHelloMsg');
        const countEl = container.querySelector('#exHelloCount');
        helpers.fetchJSON('/api/plugins/' + PLUGIN_ID + '/hello').then((d) => {
          msgEl.textContent = d.message || JSON.stringify(d);
        }).catch((e) => { msgEl.textContent = '调用失败：' + e.message; });

        container.querySelector('#exHelloBtn').addEventListener('click', () => {
          helpers.fetchJSON('/api/plugins/' + PLUGIN_ID + '/visit', { method: 'POST' }).then((d) => {
            countEl.textContent = '累计访问：' + d.visits;
          }).catch((e) => { countEl.textContent = '失败：' + e.message; });
        });
      }
    },
    slots: {
      renderStatsBanner(container, helpers) {
        helpers.fetchJSON('/api/plugins/' + PLUGIN_ID + '/hello').then((d) => {
          container.innerHTML = bannerHtml('示例插件已启用 — ' + helpers.esc(d.message || ''));
        }).catch(() => { container.innerHTML = ''; });
      },
      // 模型库徽章插槽：返回徽章描述对象（也可调用 helpers.registerModelPill）
      renderModelLibraryPill(container, helpers) {
        return {
          id: 'exampleVersion',
          label: '示例插件',
          desc: '示例插件版本信息（由插件插槽提供）',
          fluentIcon: 'puzzle-piece-20-regular',
          val: '…',
          load: async () => {
            const d = await helpers.fetchJSON('/api/plugins/' + PLUGIN_ID + '/hello');
            return { val: d.version || '1.0.0', title: d.message || 'example-hello' };
          },
          onClick: () => {
            document.querySelector('.nav-item[data-page^="plugin_example"]')?.click();
          }
        };
      }
    }
  };
})();
