/**
 * 操作日志工具
 *
 * 记录用户/管理员在系统中的每一次写操作（POST/PUT/DELETE/PATCH），
 * 精确到人、时间、IP、操作类型与目标。
 *
 * 用法：
 *   1. 路由级自动记录：在需要审计的路由上挂载 `auditMiddleware()`，
 *      它会在响应结束后按 HTTP 方法+路径自动生成一条日志。
 *   2. 业务级显式记录：在关键业务点（如 Co-Key 成员变更、登录）调用
 *      `logAction(...)` 补充结构化详情。
 *
 * 日志写入采用 fire-and-forget，失败仅记 Logger.warn，不影响业务流程。
 */
const { pool } = require('../models/database');
const Logger = require('../logger');
const { enqueueOperationLogEvent } = require('./outbox');

const OUTBOX_ENABLED = process.env.OUTBOX_ENABLED === 'true';

/**
 * 操作类型枚举（用于 operation_logs.action）
 * 命名约定：resource.verb，例如 api_key.create
 */
const ACTIONS = {
  // 认证
  AUTH_LOGIN: 'auth.login',
  AUTH_REGISTER: 'auth.register',
  AUTH_LOGIN_2FA: 'auth.login_2fa',
  AUTH_LOGOUT: 'auth.logout',
  AUTH_BIND_FEISHU: 'auth.bind_feishu',
  AUTH_BIND_GITHUB: 'auth.bind_github',
  AUTH_BIND_CLAUDE: 'auth.bind_claude',
  AUTH_BIND_PASSPORT: 'auth.bind_passport',
  AUTH_BIND_GOOGLE: 'auth.bind_google',
  AUTH_BIND_APPLE: 'auth.bind_apple',
  AUTH_BIND_X: 'auth.bind_x',
  AUTH_BIND_OPENAI: 'auth.bind_openai',
  AUTH_BIND_LINUXDO: 'auth.bind_linuxdo',
  AUTH_BIND_DISCORD: 'auth.bind_discord',
  AUTH_BIND_MICROSOFT: 'auth.bind_microsoft',
  AUTH_BIND_QQ: 'auth.bind_qq',
  AUTH_BIND_WECHAT: 'auth.bind_wechat',
  AUTH_BIND_DINGTALK: 'auth.bind_dingtalk',
  AUTH_UNBIND_FEISHU: 'auth.unbind_feishu',
  AUTH_UNBIND_GITHUB: 'auth.unbind_github',
  AUTH_UNBIND_CLAUDE: 'auth.unbind_claude',
  AUTH_UNBIND_PASSPORT: 'auth.unbind_passport',
  AUTH_UNBIND_GOOGLE: 'auth.unbind_google',
  AUTH_UNBIND_APPLE: 'auth.unbind_apple',
  AUTH_UNBIND_X: 'auth.unbind_x',
  AUTH_UNBIND_OPENAI: 'auth.unbind_openai',
  AUTH_UNBIND_LINUXDO: 'auth.unbind_linuxdo',
  AUTH_UNBIND_DISCORD: 'auth.unbind_discord',
  AUTH_UNBIND_MICROSOFT: 'auth.unbind_microsoft',
  AUTH_UNBIND_QQ: 'auth.unbind_qq',
  AUTH_UNBIND_WECHAT: 'auth.unbind_wechat',
  AUTH_UNBIND_DINGTALK: 'auth.unbind_dingtalk',
  AUTH_SET_PASSWORD: 'auth.set_password',
  AUTH_CHANGE_PASSWORD: 'auth.change_password',

  // 插件自有操作
  PLUGIN_ACTION: 'plugin.action',

  // Co-Key 成员
  COKEY_MEMBER_ADD: 'cokey.member_add',
  COKEY_MEMBER_REMOVE: 'cokey.member_remove',
  COKEY_MEMBER_LEAVE: 'cokey.member_leave',

  // API Key
  API_KEY_CREATE: 'api_key.create',
  API_KEY_UPDATE: 'api_key.update',
  API_KEY_DELETE: 'api_key.delete',
  API_KEY_TOGGLE: 'api_key.toggle',
  API_KEY_MODELS: 'api_key.models',
  API_KEY_FUSION: 'api_key.fusion',
  API_KEY_SIGNATURE: 'api_key.signature',
  API_KEY_SCHEDULE: 'api_key.schedule',
  API_KEY_SWALLOW_IMAGES: 'api_key.swallow_images',
  API_KEY_MASK_MODE: 'api_key.mask_mode',
  API_KEY_CREWROUTER_COMMANDS: 'api_key.crewrouter_commands',
  API_KEY_TAGS: 'api_key.tags',

  // 用户自身
  USER_SETTINGS: 'user.settings',
  USER_MASKING: 'user.masking',
  USER_AVATAR: 'user.avatar',
  USER_REDEEM: 'user.redeem',
  USER_PROVIDER_CREATE: 'user.provider_create',
  USER_PROVIDER_UPDATE: 'user.provider_update',
  USER_PROVIDER_DELETE: 'user.provider_delete',
  USER_MODEL_CREATE: 'user.model_create',
  USER_MODEL_UPDATE: 'user.model_update',
  USER_MODEL_DELETE: 'user.model_delete',
  USER_MODEL_PUBLISH: 'user.model_publish',
  USER_2FA_ENABLE: 'user.2fa_enable',
  USER_2FA_DISABLE: 'user.2fa_disable',
  USER_PASSKEY_REGISTER: 'user.passkey_register',
  USER_PASSKEY_DELETE: 'user.passkey_delete',
  USER_SESSION_REVOKE: 'user.session_revoke',
  USER_CONVERSATION: 'user.conversation',
  ROUTING_GROUP_CREATE: 'routing_group.create',
  ROUTING_GROUP_UPDATE: 'routing_group.update',
  ROUTING_GROUP_DELETE: 'routing_group.delete',
  SHORTCUT_CREATE: 'shortcut.create',
  SHORTCUT_UPDATE: 'shortcut.update',
  SHORTCUT_DELETE: 'shortcut.delete',
  SHORTCUT_RUN: 'shortcut.run',

  // 会话级 sudo / 二次验证
  SECURITY_SUDO_GRANT: 'security.sudo_grant',
  SECURITY_SUDO_REVOKE: 'security.sudo_revoke',
  SECURITY_SUDO_USE: 'security.sudo_use',

  // 本地连接器
  CONNECTOR_PAIRING_CREATE: 'connector.pairing_create',
  CONNECTOR_PAIR: 'connector.pair',
  CONNECTOR_REVOKE: 'connector.revoke',
  CONNECTOR_ROTATE: 'connector.rotate',
  CONNECTOR_RENAME: 'connector.rename',
  CONNECTOR_TERMINAL: 'connector.terminal',

  // 管理员
  ADMIN_USER_UPDATE: 'admin.user_update',
  ADMIN_USER_REFUND: 'admin.user_refund',
  ADMIN_MODEL_CREATE: 'admin.model_create',
  ADMIN_MODEL_UPDATE: 'admin.model_update',
  ADMIN_MODEL_DELETE: 'admin.model_delete',
  ADMIN_MODEL_BATCH: 'admin.model_batch',
  ADMIN_PROVIDER_CREATE: 'admin.provider_create',
  ADMIN_PROVIDER_UPDATE: 'admin.provider_update',
  ADMIN_PROVIDER_DELETE: 'admin.provider_delete',
  ADMIN_PROVIDER_TOGGLE: 'admin.provider_toggle',
  ADMIN_PROVIDER_SYNC: 'admin.provider_sync',
  ADMIN_GATEWAY_CREATE: 'admin.gateway_create',
  ADMIN_GATEWAY_UPDATE: 'admin.gateway_update',
  ADMIN_GATEWAY_DELETE: 'admin.gateway_delete',
  ADMIN_GATEWAY_TOGGLE: 'admin.gateway_toggle',
  ADMIN_GATEWAY_SYNC: 'admin.gateway_sync',
  ADMIN_TEAM_CREATE: 'admin.team_create',
  ADMIN_TEAM_UPDATE: 'admin.team_update',
  ADMIN_TEAM_DELETE: 'admin.team_delete',
  ADMIN_TEAM_MEMBER: 'admin.team_member',
  ADMIN_TEAM_MODEL: 'admin.team_model',
  ADMIN_USER_GROUP: 'admin.user_group',
  ADMIN_REDEMPTION_CODE: 'admin.redemption_code',
  ADMIN_PRODUCT: 'admin.product',
  ADMIN_SETTINGS: 'admin.settings',
  ADMIN_MASKING: 'admin.masking',
  ADMIN_ACCOUNT_SETTINGS: 'admin.account_settings',
  ADMIN_GITHUB: 'admin.github',
  ADMIN_CLAUDE: 'admin.claude',
  ADMIN_GOOGLE: 'admin.google',
  ADMIN_APPLE: 'admin.apple',
  ADMIN_X: 'admin.x',
  ADMIN_OPENAI: 'admin.openai',
  ADMIN_LINUXDO: 'admin.linuxdo',
  ADMIN_DISCORD: 'admin.discord',
  ADMIN_MICROSOFT: 'admin.microsoft',
  ADMIN_QQ: 'admin.qq',
  ADMIN_WECHAT: 'admin.wechat',
  ADMIN_DINGTALK: 'admin.dingtalk',
  ADMIN_FEISHU: 'admin.feishu',
  ADMIN_OAUTH_CLIENT: 'admin.oauth_client',
  ADMIN_FUSION_CONFIG: 'admin.fusion_config',
  ADMIN_PROVIDER_TAG: 'admin.provider_tag',
  ADMIN_POPUP_NOTICE: 'admin.popup_notice',

  // 策略平台
  POLICY_CREATE: 'policy.create',
  POLICY_UPDATE: 'policy.update',
  POLICY_DELETE: 'policy.delete',
  POLICY_PUBLISH: 'policy.publish',
  POLICY_ROLLBACK: 'policy.rollback',
  POLICY_BULK: 'policy.bulk',
  POLICY_IMPORT: 'policy.import',
  POLICY_SETTINGS: 'policy.settings',
  POLICY_EXEMPTION_CREATE: 'policy.exemption_create',
  POLICY_EXEMPTION_REVOKE: 'policy.exemption_revoke',
  POLICY_APPEAL_DECIDE: 'policy.appeal_decide',
  POLICY_APPROVAL_DECIDE: 'policy.approval_decide',
  POLICY_MEMBER_SUSPEND: 'policy.member_suspend',
  POLICY_MEMBER_RESUME: 'policy.member_resume',
  POLICY_MEMBER_BYPASS: 'policy.member_bypass',
  POLICY_MEMBER_ROLE: 'policy.member_role',
  POLICY_CHANNEL_UPDATE: 'policy.channel_update',
  POLICY_KILL_SWITCH: 'policy.kill_switch',

  // 插件
  PLUGIN_INSTALL: 'plugin.install',
  PLUGIN_UNINSTALL: 'plugin.uninstall',
};

/**
 * 异步写入一条操作日志
 * @param {object} params
 * @param {number|null} params.userId  操作者用户 ID（未登录为 null）
 * @param {string} params.username     操作者用户名（未登录为 '系统' 或 IP）
 * @param {boolean} params.isAdmin     是否管理员操作
 * @param {string} params.action       操作类型（见 ACTIONS）
 * @param {string} params.resourceType 资源类型（如 api_key / user / provider）
 * @param {string|number|null} params.resourceId  资源 ID
 * @param {string} params.description  可读描述
 * @param {object} [params.details]    结构化详情（JSON）
 * @param {string} [params.ip]         请求 IP
 * @param {string} [params.userAgent]  User-Agent
 * @param {number} [params.status]     HTTP 状态码
 * @param {number} [params.durationMs] 耗时毫秒
 */
async function logAction({
  userId = null,
  username = '系统',
  isAdmin = false,
  action,
  resourceType = '',
  resourceId = null,
  description = '',
  details = null,
  ip = null,
  userAgent = null,
  status = 200,
  durationMs = null,
}) {
  try {
    await pool.query(
      `INSERT INTO operation_logs
         (user_id, username, is_admin, action, resource_type, resource_id,
          description, details, ip_address, user_agent, status, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        userId,
        String(username || '系统').slice(0, 255),
        !!isAdmin,
        String(action || 'unknown').slice(0, 100),
        String(resourceType || '').slice(0, 50),
        resourceId == null ? null : String(resourceId).slice(0, 100),
        String(description || '').slice(0, 500),
        details == null ? null : JSON.stringify(details),
        ip ? String(ip).slice(0, 45) : null,
        userAgent ? String(userAgent).slice(0, 500) : null,
        Number.isFinite(status) ? status : null,
        Number.isFinite(durationMs) ? durationMs : null,
      ]
    );

    if (OUTBOX_ENABLED) {
      enqueueOperationLogEvent({
        userId, username, isAdmin, action, resourceType, resourceId,
        description, details, ip, userAgent, status, durationMs,
      }).catch((err) => Logger.warn(`[操作日志] outbox 入队失败: ${err.message}`));
    }
  } catch (err) {
    Logger.warn(`[操作日志] 写入失败: ${err.message}`);
  }
}

/**
 * Express 中间件：自动记录经过该路由的写操作。
 * 在 res.finish 时触发，依据 action 映射生成日志。
 *
 * @param {string} action        操作类型（见 ACTIONS）
 * @param {object} [opts]
 * @param {string} [opts.resourceType]  资源类型
 * @param {function} [opts.resourceIdFrom]  (req, res) => resourceId
 * @param {function} [opts.descriptionFrom] (req, res) => description
 * @param {function} [opts.detailsFrom]     (req, res) => details
 * @param {boolean} [opts.onlySuccess]      仅记录 2xx（默认 true）
 */
function auditMiddleware(action, opts = {}) {
  const {
    resourceType = '',
    resourceIdFrom = null,
    descriptionFrom = null,
    detailsFrom = null,
    onlySuccess = true,
  } = opts;

  return (req, res, next) => {
    const start = Date.now();
    const recordLog = () => {
      res.removeListener('finish', recordLog);
      const status = res.statusCode;
      if (onlySuccess && (status < 200 || status >= 300)) return;

      const user = req.authUser || req.session?.user;
      const details = detailsFrom ? safeCall(detailsFrom, req, res) : null;
      const authDetails = req.authActor?.type === 'api_key'
        ? { method: 'api_key', keyId: req.authActor.key?.id || null, keyName: req.authActor.key?.name || '', ownerUserId: req.authActor.key?.ownerUserId || null }
        : { method: 'session' };

      logAction({
        userId: user?.id || null,
        username: user?.username || (req.ip || '匿名'),
        isAdmin: !!user?.isAdmin,
        action: typeof action === 'function' ? (safeCall(action, req, res) || 'unknown') : action,
        resourceType,
        resourceId: resourceIdFrom ? safeCall(resourceIdFrom, req, res) : null,
        description: descriptionFrom ? safeCall(descriptionFrom, req, res) : '',
        details: { ...(details && typeof details === 'object' && !Array.isArray(details) ? details : {}), auth: authDetails },
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        status,
        durationMs: Date.now() - start,
      });
    };
    res.on('finish', recordLog);
    next();
  };
}

function safeCall(fn, ...args) {
  try { return fn(...args); } catch { return null; }
}

module.exports = {
  ACTIONS,
  logAction,
  auditMiddleware,
};
