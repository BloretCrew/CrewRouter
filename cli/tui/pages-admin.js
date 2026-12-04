'use strict';
const PAGE_IDS = [
  'home',
  'projects',
  'leaderboard',
  'audit-logs',
  'admin-users',
  'admin-error-logs',
  'prompts',
  'admin-plugins',
  'admin-prompts',
  'admin-models',
  'admin-audit-logs',
  'model-library',
  'admin-model-library',
  'admin-teams',
  'blora-agent',
  'admin-stats',
  'balance',
  'settings',
  'admin-updates',
  'admin-invites',
  'admin-oauth-clients',
  'admin-popups',
  'admin-retention',
  'admin-settings',
  'admin-policy-members',
  'admin-policy-hits',
  'admin-policy-exceptions',
  'admin-policy-clients',
  'admin-policy-notifications',
  'admin-policy-settings',
  'admin-policy-approvals',
  'admin-policies',
  'policy-center',
];
function createAdminPages(runtime) {
  const adminOnly = page => ({ ...page, async load(api) {
    if (runtime.client.isAdmin !== true) return { sections: [{ title: page.label, rows: [{ label: '需要已验证的管理员会话。请使用管理员密码登录并重新打开此页面。' }] }], actions: [] };
    return page.load(api);
  } });
  return PAGE_IDS.map(id => require(`./pages-admin/${id}`)(runtime, adminOnly));
}
module.exports = { createAdminPages };
