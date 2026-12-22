'use strict';

// 路由组响应视图辅助：模板结果与缺项文案码。

const { templatesOf } = require('./routing-group-templates');

const NEED_TEXT = Object.freeze({
  provider: '先接入一个供应商',
  providers: '需要两个供应商的模型：{name} 是唯一一个',
  cheap: '需要一个比 {name} 便宜的模型',
  plan: '需要订阅或 Token 套餐',
});

function templateNeeds() {
  return NEED_TEXT;
}

function templatesFromCatalog(catalog) {
  return templatesOf(catalog || []);
}

module.exports = { templateNeeds, templatesFromCatalog, NEED_TEXT };
