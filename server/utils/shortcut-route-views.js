'use strict';

// 模板视图辅助：完整模板库（模型路由 + 自动化 + 集成 + 运维）与缺项文案码。

const { allTemplates } = require('./shortcut-templates');

const NEED_TEXT = Object.freeze({
  provider: '请先接入至少一个供应商',
  providers: '需要至少两家供应商的模型：目前只有 {name} 提供',
  cheap: '需要一个价格低于 {name} 的模型',
  plan: '需要至少一个订阅或 Token 套餐供应商',
  model: '需要至少一个可用模型',
});

function templateNeeds() {
  return NEED_TEXT;
}

function templatesFromCatalog(catalog) {
  return allTemplates(catalog || []);
}

module.exports = { templateNeeds, templatesFromCatalog, NEED_TEXT };
