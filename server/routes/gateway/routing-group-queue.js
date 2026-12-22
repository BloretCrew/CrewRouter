'use strict';

// 网关队列里的路由组展开：把队列中的 group/<id> 项按请求上下文解析为有序成员模型列表，
// 余项原样保留（复用现有逐项失败回退）。同时把命中信息写到 req 上供用量记录。

const Logger = require('../../logger');
const {
  groupIdFromRef,
  groupFromRow,
  loadUserCatalog,
  expandGroup,
} = require('../../utils/routing-groups');
const { classifyIntent } = require('../../utils/routing-group-classifier');
const { extractRequestIdentity } = require('../../utils/session-identity');

/** 当前请求的会话键（用于轮内锁定）；无会话键返回 ''。 */
function sessionKeyForRequest(req, requestSource) {
  try {
    const attribution = require('../../utils/attribution').extractAttribution(req);
    const identity = extractRequestIdentity(req, { requestSource, attribution });
    return identity?.logicalSessionKey || '';
  } catch (_) {
    return '';
  }
}

/**
 * 展开 resolved.queue 中的路由组项。
 * 不修改入参对象，返回新的 resolved 对象；同时写 req._routingGroupMeta / req._routingGroupMemberMeta。
 * @param {object} req
 * @param {{queue: string[], requestSource?: string}} resolved
 * @param {{db?: object}} [options]
 * @returns {Promise<object>}
 */
async function resolveRoutingGroupsForRequest(req, resolved, options = {}) {
  const queue = Array.isArray(resolved?.queue) ? resolved.queue : [];
  if (!queue.some(id => groupIdFromRef(id))) return resolved;
  const db = options.db || require('../../models/database').pool;
  const apiUser = req?.apiUser || {};
  const userId = apiUser.userId;
  if (!userId) return resolved;

  const requestBody = req?.body && typeof req.body === 'object' ? req.body : {};
  const requestSource = resolved.requestSource || 'unknown';
  const sessionKey = sessionKeyForRequest(req, requestSource);
  const apiKeyId = apiUser.keyId || 0;
  const outQueue = [];
  const memberMeta = {};
  let groupMeta = null;

  for (const entry of queue) {
    const groupId = groupIdFromRef(entry);
    if (!groupId) {
      outQueue.push(entry);
      continue;
    }
    try {
      const row = (await db.query('SELECT * FROM routing_groups WHERE id = $1', [groupId])).rows[0];
      const group = groupFromRow(row || null);
      if (!group) {
        outQueue.push(entry);
        continue;
      }
      if (group.userId != null && Number(group.userId) !== Number(userId)) {
        outQueue.push(entry);
        continue;
      }
      const expanded = await expandGroup({
        db,
        group,
        userId,
        requestBody,
        agent: requestSource === 'unknown' ? '' : requestSource,
        apiKeyId,
        sessionKey,
        classify: (g, intents, userText) => classifyIntent(g, intents, userText, {
          db, apiKeyId, userId, requestBody, groupMeta: { groupId: g.id },
        }),
      });
      if (!expanded.members || expanded.members.length === 0) {
        Logger.warn(`[RoutingGroup] 组 ${groupId} 无可用成员（${expanded.meta?.issue || 'empty'}），请求将得到未找到错误`);
        outQueue.push(entry);
        continue;
      }
      for (const memberId of expanded.members) {
        outQueue.push(memberId);
        memberMeta[memberId] = { ...expanded.meta, requested_ref: entry };
      }
      if (!groupMeta) groupMeta = { ...expanded.meta, requested_ref: entry };
      Logger.info(`[RoutingGroup] 路由组 ${groupId} → ${expanded.members.length} 个成员（策略=${expanded.meta.strategy}${expanded.meta.rule ? `，规则#${expanded.meta.rule}` : ''}${expanded.meta.intent ? `，意图=${expanded.meta.intent.slice(0, 32)}` : ''}）`);
    } catch (error) {
      Logger.warn(`[RoutingGroup] 展开 ${entry} 失败，按原值尝试: ${error.message}`);
      outQueue.push(entry);
    }
  }

  if (groupMeta) {
    req._routingGroupMeta = groupMeta;
    req._routingGroupMemberMeta = memberMeta;
  }
  return { ...resolved, queue: [...new Set(outQueue)] };
}

module.exports = { resolveRoutingGroupsForRequest, sessionKeyForRequest };
