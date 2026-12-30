'use strict';

// 虚拟模型（virtual/<shortcutId>）：由快捷指令的 virtual_model 触发器发布，
// 仅对创建者本人在个人 Team 可见。

const { pool } = require('../models/database');

const VIRTUAL_PREFIX = 'virtual/';
const LEGACY_PREFIX = 'group/';
const VIRTUAL_PROVIDER_ID = '__virtual__';
const VIRTUAL_PROVIDER_NAME = '虚拟模型';
const VIRTUAL_SERIES = 'virtual-model';
const AUTO_PROVIDER_ID = '__auto__';
const AUTO_PROVIDER_NAME = '自动系统';
const AUTO_SERIES = 'auto-system';

function virtualModelRef(shortcutId) {
  return `${VIRTUAL_PREFIX}${shortcutId}`;
}

function virtualModelIdFromRef(ref) {
  const s = String(ref || '').trim();
  const low = s.toLowerCase();
  if (low.startsWith(VIRTUAL_PREFIX)) return s.slice(VIRTUAL_PREFIX.length).trim();
  if (low.startsWith(LEGACY_PREFIX)) return s.slice(LEGACY_PREFIX.length).trim();
  return '';
}

function isVirtualModelRef(ref) {
  return Boolean(virtualModelIdFromRef(ref));
}

function routeActionOf(config) {
  const actions = Array.isArray(config?.actions) ? config.actions : [];
  return actions.find(a => a && a.type === 'route') || null;
}

function entryFromRow(row) {
  if (!row) return null;
  const route = routeActionOf(row.config);
  const memberCount = Array.isArray(route?.config?.members)
    ? route.config.members.filter(m => (typeof m === 'string' ? m : m?.model_id) && (typeof m === 'string' || m.enabled !== false)).length
    : 0;
  const ref = virtualModelRef(row.id);
  const name = String(row.trigger_name || '').trim() || row.name || row.id;
  const description = String(row.trigger_description || '').trim() || row.description || '';
  const icon = String(row.trigger_icon || '').trim() || row.icon || 'flash-20-regular';
  const isAuto = row.managed_by === 'auto_system';
  const autoSystem = isAuto && row.auto_meta && typeof row.auto_meta === 'object' ? row.auto_meta : null;
  const autoVariant = isAuto ? (String(autoSystem?.variant || 'main')) : '';
  const autoMemberCount = Array.isArray(autoSystem?.members) ? autoSystem.members.length : null;
  return {
    id: ref,
    model_id: ref,
    name,
    alias: name,
    provider: isAuto ? 'auto-system' : 'virtual-model',
    provider_id: isAuto ? AUTO_PROVIDER_ID : VIRTUAL_PROVIDER_ID,
    provider_name: isAuto ? AUTO_PROVIDER_NAME : VIRTUAL_PROVIDER_NAME,
    series: isAuto ? AUTO_SERIES : VIRTUAL_SERIES,
    description: description || (isAuto
      ? `自动组合模型 · ${autoMemberCount != null ? autoMemberCount : memberCount} 个常用模型`
      : `虚拟模型 · ${memberCount} 个成员`),
    icon_url: '',
    series_icon_url: '',
    upstream_model_id: row.id,
    enabled: row.enabled !== false && row.trigger_enabled !== false && row.draft !== true,
    is_virtual_model: true,
    managed_by: row.managed_by || 'user',
    is_auto_system: isAuto,
    auto_system: autoSystem,
    auto_variant: autoVariant,
    virtual_model: {
      id: row.id,
      shortcut_id: row.id,
      trigger_id: row.trigger_id,
      name,
      description,
      icon,
      member_count: autoMemberCount != null ? autoMemberCount : memberCount,
      routing: route?.config?.routing || '',
      stays: route?.config?.stays || 'off',
      template: route?.config?.template || '',
      managed_by: row.managed_by || 'user',
      auto_system: autoSystem,
      auto_variant: autoVariant,
    },
  };
}

const SELECT_VIRTUAL = `
  SELECT s.id, s.user_id, s.name, s.description, s.icon, s.enabled, s.draft, s.config,
         s.managed_by, s.auto_meta,
         t.id AS trigger_id, t.enabled AS trigger_enabled,
         t.config->>'name' AS trigger_name,
         t.config->>'description' AS trigger_description,
         t.config->>'icon' AS trigger_icon
    FROM shortcuts s
    JOIN shortcut_triggers t
      ON t.shortcut_id = s.id AND t.type = 'virtual_model'
`;

/** 列出某用户的虚拟模型（默认仅启用的）。 */
async function listVirtualModels(db, userId, { includeDisabled = false } = {}) {
  const runner = db || pool;
  try {
    const r = await runner.query(
      `${SELECT_VIRTUAL}
        WHERE s.user_id = $1 AND s.draft = FALSE
          ${includeDisabled ? '' : 'AND s.enabled = TRUE AND t.enabled = TRUE'}
        ORDER BY COALESCE(NULLIF(t.config->>'name', ''), s.name), s.id`,
      [userId]
    );
    return r.rows.map(entryFromRow).filter(Boolean);
  } catch (_) {
    return [];
  }
}

/** 按短 id 或完整引用查找当前用户的虚拟模型；返回原始行与规范化条目。 */
async function findVirtualModel(db, userId, refOrId) {
  const id = virtualModelIdFromRef(refOrId) || String(refOrId || '').trim();
  if (!id) return null;
  const runner = db || pool;
  try {
    let r = await runner.query(
      `${SELECT_VIRTUAL}
        WHERE s.id = $1 AND s.user_id = $2 AND s.draft = FALSE
        LIMIT 1`,
      [id, userId]
    );
    let row = r.rows[0];
    if (!row) {
      r = await runner.query(
        `${SELECT_VIRTUAL}
          WHERE t.config->'aliases' ? $1 AND s.user_id = $2 AND s.draft = FALSE
          LIMIT 1`,
        [id, userId]
      );
      row = (r.rows || []).find(item => item && (item.user_id == null || Number(item.user_id) === Number(userId))) || null;
    }
    if (!row) return null;
    return { row, model: entryFromRow(row) };
  } catch (_) {
    return null;
  }
}

module.exports = {
  VIRTUAL_PREFIX,
  LEGACY_PREFIX,
  VIRTUAL_PROVIDER_ID,
  VIRTUAL_PROVIDER_NAME,
  VIRTUAL_SERIES,
  AUTO_PROVIDER_ID,
  AUTO_PROVIDER_NAME,
  AUTO_SERIES,
  virtualModelRef,
  virtualModelIdFromRef,
  isVirtualModelRef,
  listVirtualModels,
  findVirtualModel,
  entryFromRow,
  routeActionOf,
};
