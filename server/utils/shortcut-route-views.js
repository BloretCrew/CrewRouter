'use strict';

// 路由组响应视图辅助：模板结果与缺项文案码。

const { templatesOf } = require('./shortcut-route-templates');

const NEED_TEXT = Object.freeze({
  provider: '请先接入至少一个供应商',
  providers: '需要至少两家供应商的模型：目前只有 {name} 提供',
  cheap: '需要一个价格低于 {name} 的模型',
  plan: '需要至少一个订阅或 Token 套餐供应商',
});

function templateNeeds() {
  return NEED_TEXT;
}

function templatesFromCatalog(catalog) {
  return templatesOf(catalog || []);
}

module.exports = { templateNeeds, templatesFromCatalog, NEED_TEXT };
