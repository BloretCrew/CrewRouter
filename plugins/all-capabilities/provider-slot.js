// 全能力示例插件 · 管理端供应商编辑表单插槽渲染脚本
// 对应 plugin.json 中 slots: [{ page: 'admin-providers', position: 'form', render: 'renderProviderFormSlot', entry: 'provider-slot.js' }]
// 容器位于供应商编辑弹窗底部，可用于展示插件提供的供应商配置说明或扩展字段入口。
(function () {
  'use strict';
  var PLUGIN_ID = 'all-capabilities';

  window.CrewPluginRegistry = window.CrewPluginRegistry || {};
  window.CrewPluginRegistry[PLUGIN_ID] = window.CrewPluginRegistry[PLUGIN_ID] || {};
  window.CrewPluginRegistry[PLUGIN_ID].slots = window.CrewPluginRegistry[PLUGIN_ID].slots || {};

  window.CrewPluginRegistry[PLUGIN_ID].slots.renderProviderFormSlot = function (container, helpers) {
    var esc = (helpers && helpers.esc) || function (s) { return String(s == null ? '' : s); };
    container.innerHTML =
      '<div style="border:1px dashed var(--border);border-radius:10px;padding:10px 12px;' +
      'margin-top:12px;background:var(--card);font-size:12px;color:var(--muted-foreground);">' +
      '<strong style="color:var(--foreground);">' + esc('插件供应商扩展插槽') + '</strong>' +
      '<div style="margin-top:4px;">' +
      esc('此区域由插件前端脚本（slots[].entry）渲染。上方「API 格式 / 密钥模式 / 模型列表来源 / 价格目录解析 / 代理策略」中带插件来源的选项即来自插件注册的供应商扩展。') +
      '</div>' +
      '</div>';
  };
})();
