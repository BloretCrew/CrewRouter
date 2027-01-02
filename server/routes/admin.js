'use strict';

// 管理端 路由入口：中间件与子路由挂载；实现按领域放在 ./admin/*。

const express = require('express');
const router = express.Router();
const { cleanupOrphanedModels, purgeModelsCompletely, requireTeamAdminEdition } = require('./admin/shared');
router.use(require('./admin-model-library'));
router.use(['/users', '/users/:id', '/teams', '/teams/:id', '/teams/:id/rules', '/teams/:id/rules/:ruleId', '/user-groups', '/user-groups/:id', '/user-groups/:id/rules', '/user-group-rules/:id', '/audit-logs', '/stats/multi', '/stats/multi/filters', '/stats', '/message-stats', '/usage-logs', '/usage-logs/export', '/usage-logs/:id'], (req, res, next) => {
  if (/^\/api\/admin\/stats\/provider-quota(?:\/history|\/cycles(?:\/[^/]+(?:\/(?:intervals|requests|export))?)?)?\/?$/.test(req.originalUrl.split('?')[0])) return next();
  return requireTeamAdminEdition(req, res, next);
});
router.use(require('./admin/users'));
router.use(require('./admin/models'));
router.use(require('./admin/stats-quota'));
router.use(require('./admin/stats'));
router.use(require('./admin/usage-logs'));
router.use(require('./admin/providers'));
router.use(require('./admin/provider-quota-script'));
router.use(require('./admin/provider-accounts'));
router.use(require('./admin/provider-sync'));
router.use(require('./admin/gateways'));
router.use(require('./admin/gateway-console'));
router.use(require('./admin/provider-proxy-pool'));
router.use(require('./admin/settings'));
router.use(require('./admin/masking'));
router.use(require('./admin/account-settings'));
router.use(require('./admin/cloud-agent-host'));
router.use(require('./admin/github-login'));
router.use(require('./admin/github-actions-oidc'));
router.use(require('./admin/claude-login'));
router.use(require('./admin/federated-login'));
router.use(require('./admin/agent-web'));
router.use(require('./admin/benchmark-ranking-settings'));
router.use(require('./admin/model-trace-bank'));
router.use(require('./admin/retention'));
router.use(require('./admin/feishu'));
router.use(require('./admin/redemption'));
router.use(require('./admin/products'));
router.use(require('./admin/imports'));
router.use(require('./admin/user-groups'));
router.use(require('./admin/script-fix'));
router.use(require('./admin/fusion'));
router.use(require('./admin/uptime'));
router.use(require('./admin/provider-tags'));
router.use(require('./admin/traffic'));
// 挂载工具方法，供启动迁移等调用
router.cleanupOrphanedModels = cleanupOrphanedModels;
router.purgeModelsCompletely = purgeModelsCompletely;
router.use(require('./admin/audit-logs'));
module.exports = router;
