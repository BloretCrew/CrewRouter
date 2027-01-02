/* CrewNav — 用户控制台与管理后台统一的侧边栏导航清单与标题来源（无构建）
 *
 * 分组结构与分类标题两端共用同一份配置：
 * - 管理视角（/admin）：工作与管理（用户/策略/模型库/统计/错误/审计/提示词/插件/商店）、系统设置；
 *   底部统一提供「用户控制台」入口（替代原来不一致的文案，内部含「返回用户控制台」i18n）。
 * - 个人视角（/console）：我的使用（模型库/快捷指令/我的上游/API Key/统计/项目/排行榜/积分）、
 *   记录与工具（操作日志/提示词/会话/Blora Agent/套件）、设置（安全与策略/用户设置），
 *   底部「管理后台」入口（仅管理员可见）。
 * 标题（#pageTitle 与移动端标题）统一由 titleFor(pageId) 提供，避免两份 titles 映射漂移。
 */
(function (global) {
  'use strict';

  const TITLES = {
    // 个人视角
    dashboard: '控制台',
    home: '模型库',
    modelLibrary: '模型库',
    shortcuts: '快捷指令',
    routingGroups: '快捷指令',
    myUpstream: '我的上游',
    myProviders: '我的上游',
    myTeamModels: '我的上游',
    apiKeys: 'API Key 与用量',
    stats: '统计信息',
    projectWork: '项目工作',
    leaderboard: '排行榜',
    balance: '积分',
    auditLogs: '操作日志',
    prompts: '提示词',
    sessions: '会话',
    bloraAgent: 'Blora Agent',
    bloraGroups: '群聊',
    suites: '套件',
    policyCenter: '安全与策略',
    settings: '用户设置',
    // 管理视角
    adminUsers: '用户管理',
    adminPolicies: '策略',
    adminModelLibrary: '模型库',
    adminStats: '统计信息',
    adminGateway: '网关运行台',
    adminErrorLogs: '调用错误',
    adminAuditLogs: '操作日志',
    adminPrompts: '提示词',
    adminPlugins: '插件管理',
    adminSettings: '系统设置',
    adminModels: '模型管理',
    adminProviders: '供应商管理',
    adminTeams: 'Team 管理',
    adminUserGroups: 'Team 管理'
  };

  const item = (page, icon, label, extra = {}) => ({ page, icon, label, ...extra });

  const NAV = {
    admin: {
      badge: '管理员',
      drawerTitle: '主导航',
      sections: [
        {
          label: '',
          items: [
            item('adminUsers', 'people-20-regular', '用户管理', { capability: 'multiUser' }),
            item('adminPolicies', 'shield-20-regular', '策略', { capability: 'teamPolicies' }),
            item('adminModelLibrary', 'library-20-regular', '模型库'),
            item('adminStats', 'data-bar-vertical-20-regular', '统计信息', { capability: 'adminStats' }),
            item('adminGateway', 'pulse-20-regular', '网关运行台'),
            item('adminErrorLogs', 'warning-20-regular', '调用错误'),
            item('adminAuditLogs', 'clipboard-task-list-ltr-20-regular', '操作日志', { capability: 'teamAuditLogs' }),
            item('adminPrompts', 'text-quote-20-regular', '提示词'),
            item('adminPlugins', 'puzzle-piece-20-regular', '插件管理'),
            { externalHref: 'https://crewrouter.bloret.net/store', icon: 'shopping-bag-20-regular', label: '插件商店', externalWindow: true }
          ]
        },
        {
          label: '系统',
          items: [item('adminSettings', 'settings-20-regular', '系统设置')]
        },
        {
          label: '',
          items: [
            { internalHref: '/console', icon: 'arrow-left-20-regular', label: '返回用户控制台' }
          ]
        }
      ]
    },

    personal: {
      badge: '',
      drawerTitle: '主导航',
      sections: [
        {
          label: '使用',
          items: [
            item('modelLibrary', 'library-20-regular', '模型库'),
            item('shortcuts', 'navigation-20-regular', '快捷指令'),
            item('myUpstream', 'server-20-regular', '我的上游', { capability: 'personalProviders' }),
            item('apiKeys', 'key-20-regular', 'API Key 与用量'),
            item('stats', 'data-bar-vertical-20-regular', '统计信息'),
            item('projectWork', 'folder-20-regular', '项目工作', { capability: 'projects' }),
            item('leaderboard', 'ribbon-20-regular', '排行榜'),
            item('balance', 'money-20-regular', '积分')
          ]
        },
        {
          label: '记录与工具',
          items: [
            item('auditLogs', 'clipboard-task-list-ltr-20-regular', '操作日志', { capability: 'auditLogs' }),
            item('prompts', 'text-quote-20-regular', '提示词', { attrs: 'id="promptsNav" style="display: none;"' }),
            item('sessions', 'chat-20-regular', '会话'),
            item('bloraAgent', 'sparkle-20-regular', 'Blora Agent', { rawLabel: 'Blora Agent' }),
            item('bloraGroups', 'people-team-20-regular', '群聊'),
            item('suites', 'cube-20-regular', '套件')
          ]
        },
        {
          label: '设置',
          items: [
            item('policyCenter', 'shield-20-regular', '安全与策略', { capability: 'teamPolicies' }),
            item('settings', 'settings-20-regular', '用户设置')
          ]
        },
        {
          label: '',
          items: [
            { internalHref: '/admin', icon: 'shield-20-regular', label: '管理后台', className: 'admin-link', attrs: 'id="adminLink" style="display: none;"' }
          ]
        }
      ]
    }
  };

  const tr = key => (typeof global.t === 'function' ? global.t(key) : key);

  function titleFor(pageId, host) {
    if (!pageId) return '';
    if (pageId === 'myUpstream' && host) {
      const ed = host.instance?.edition || host._instance?.edition;
      const rt = host.instance?.runtime || host._instance?.runtime;
      if (ed === 'personal' || rt === 'desktop-local') return tr('供应商管理');
    }
    const key = TITLES[pageId] || pageId;
    return key === pageId ? pageId : tr(key);
  }

  global.CrewNav = { TITLES, NAV, titleFor };
})(typeof window !== 'undefined' ? window : globalThis);
