'use strict';

// 用户端 子路由：路由组（routing groups）
// 命名模型组合 group/<id>：成员顺序、路由策略、条件规则、模板自动跟随。

const express = require('express');
const router = express.Router();
const { pool } = require('../../models/database');
const { requireAuth } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, auditMiddleware } = require('../../utils/audit-log');
const { attachModelSeriesIcons } = require('../../utils/model-series');
const {
  makeTemplate,
  INTENT_HARD,
  INTENT_EASY,
} = require('../../utils/routing-group-templates');
const {
  ROUTINGS,
  ROUTING_LABELS,
  groupRefName,
  slugify,
  groupFromRow,
  followTemplate,
  loadUserCatalog,
  validateGroupInput,
  followsAfter,
  expandGroup,
  invalidateTurnLocksForGroup,
} = require('../../utils/routing-groups');
const { templateNeeds, templatesFromCatalog } = require('../../utils/routing-group-views');

async function loadOwnedGroup(db, id, userId) {
  const r = await db.query('SELECT * FROM routing_groups WHERE id = $1', [id]);
  const group = groupFromRow(r.rows[0] || null);
  if (!group) return { status: 404, error: '路由组不存在' };
  if (group.userId != null && Number(group.userId) !== Number(userId)) return { status: 403, error: '无权访问该路由组' };
  return { group };
}

function uniqueGroupId(base, taken) {
  const stem = slugify(base) || 'group';
  if (!taken.has(stem)) return stem;
  for (let i = 2; ; i++) {
    const candidate = `${stem}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function uniqueGroupName(base, takenNames) {
  const stem = String(base || '').trim() || '路由组';
  if (!takenNames.has(stem)) return stem;
  for (let i = 2; ; i++) {
    const candidate = `${stem} ${i}`;
    if (!takenNames.has(candidate)) return candidate;
  }
}

/** 展示用模型信息（名称/供应商/系列图标），按 user 可用目录构造。 */
async function loadDisplayModels(db, userId) {
  const { models } = await loadUserCatalog(db, userId);
  const rows = models.map(m => ({
    id: m.id,
    name: m.name || m.id,
    provider: m.provider,
    provider_id: m.provider_row_id || m.provider,
    provider_name: m.provider_name || m.provider,
    upstream_model_id: m.upstream_model_id || m.id,
    series: m.series || '',
  }));
  try { await attachModelSeriesIcons(db, rows); } catch (_) { /* 图标可选 */ }
  return new Map(rows.map(r => [r.id, r]));
}

function groupView(group, displayById) {
  const members = (group.members || []).map(m => {
    const model = displayById.get(m.model_id);
    return {
      model_id: m.model_id,
      enabled: m.enabled !== false,
      weight: m.weight || 1,
      available: !!model,
      name: model?.name || m.model_id,
      provider_id: model?.provider_id || '',
      provider_name: model?.provider_name || '',
      upstream_model_id: model?.upstream_model_id || m.model_id,
      series_icon_url: model?.series_icon_url || '',
    };
  });
  return {
    id: group.id,
    ref: groupRefName(group.id),
    name: group.name,
    note: group.note || '',
    enabled: group.enabled !== false,
    routing: group.routing || 'order',
    routing_label: ROUTING_LABELS[group.routing] || group.routing,
    members,
    rules: group.rules || [],
    classifier: group.classifier || '',
    template: group.template || '',
    following: !!group.template,
    updated_at: group.updatedAt || null,
  };
}

// 列表 + 模板 + 目录
router.get('/routing-groups', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const { catalog, models } = await loadUserCatalog(pool, userId);
    const displayById = new Map();
    const rowsForIcons = models.map(m => ({
      id: m.id,
      name: m.name || m.id,
      provider: m.provider,
      provider_id: m.provider_row_id || m.provider,
      provider_name: m.provider_name || m.provider,
      upstream_model_id: m.upstream_model_id || m.id,
      series: m.series || '',
    }));
    try { await attachModelSeriesIcons(pool, rowsForIcons); } catch (_) {}
    for (const r of rowsForIcons) displayById.set(r.id, r);

    const rows = await pool.query(
      'SELECT * FROM routing_groups WHERE user_id = $1 OR user_id IS NULL ORDER BY created_at ASC, id ASC',
      [userId]
    );
    const stored = rows.rows.map(groupFromRow);
    const groups = stored.map(g => groupView(followTemplate(g, catalog), displayById));
    const templates = templatesFromCatalog(catalog);
    const modelById = new Map(models.map(m => [m.id, m]));
    const templatesWithNames = templates.map(t => ({
      ...t,
      group: t.group ? {
        ...t.group,
        members: t.group.members.map(id => {
          const m = modelById.get(id);
          return { model_id: id, name: m?.name || m?.upstream_model_id || id, provider_name: m?.provider_name || '', series_icon_url: displayById.get(id)?.series_icon_url || '' };
        }),
      } : null,
    }));
    const classifierOptions = catalog
      .filter(m => m.reasoning !== true && !m.tiny)
      .map(m => ({ id: m.id, name: m.model, provider_name: m.providerName }));
    const catalogOptions = models.map(m => {
      const d = displayById.get(m.id) || {};
      return {
        id: m.id,
        name: d.name || m.name || m.id,
        provider_id: d.provider_id || m.provider,
        provider_name: d.provider_name || m.provider_name || m.provider,
        upstream_model_id: d.upstream_model_id || m.upstream_model_id || m.id,
        series: d.series || m.series || '',
        series_icon_url: d.series_icon_url || '',
      };
    }).sort((a, b) => `${a.provider_name}\u0000${a.name}`.localeCompare(`${b.provider_name}\u0000${b.name}`, 'zh-CN'));
    let harnessSources = [];
    try {
      const { HARNESS_SOURCES, sourceLabel } = require('../../utils/request-source');
      harnessSources = HARNESS_SOURCES.map(id => ({ id, label: sourceLabel(id) }));
    } catch (_) { /* 可选 */ }
    res.json({
      groups,
      templates: templatesWithNames,
      template_needs: templateNeeds(),
      strategies: ROUTINGS.map(r => ({ value: r, label: ROUTING_LABELS[r] })),
      classifier_options: classifierOptions,
      catalog: catalogOptions,
      agents: harnessSources,
      intents: [
        { value: INTENT_HARD, label: '难题（复杂任务）' },
        { value: INTENT_EASY, label: '简单任务' },
      ],
      catalog_size: catalog.length,
    });
  } catch (error) {
    Logger.error('[路由组] 获取列表错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

async function takenIdsAndNames(db, userId) {
  const r = await db.query(
    'SELECT id, name FROM routing_groups WHERE user_id = $1 OR user_id IS NULL',
    [userId]
  );
  return {
    ids: new Set(r.rows.map(x => x.id)),
    names: new Set(r.rows.map(x => x.name)),
  };
}

async function insertGroup(db, { userId, id, group }) {
  await db.query(
    `INSERT INTO routing_groups (id, user_id, name, note, enabled, routing, members, rules, classifier_model_id, template)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)`,
    [id, userId, group.name, group.note, group.enabled, group.routing,
      JSON.stringify(group.members), JSON.stringify(group.rules), group.classifier, group.template]
  );
  return groupFromRow((await db.query('SELECT * FROM routing_groups WHERE id = $1', [id])).rows[0]);
}

// 创建：从模板或直接保存
router.post('/routing-groups', requireAuth, auditMiddleware(ACTIONS.ROUTING_GROUP_CREATE, {
  resourceType: 'routing_group',
  descriptionFrom: (req) => `创建路由组「${req.body?.name || req.body?.fromTemplate || '-'}」`,
}), async (req, res) => {
  try {
    const userId = req.authUser.id;
    const { catalog } = await loadUserCatalog(pool, userId);
    const taken = await takenIdsAndNames(pool, userId);

    if (req.body?.fromTemplate) {
      let template;
      try {
        template = makeTemplate(String(req.body.fromTemplate), catalog);
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
      if (!template.group || !template.group.members || template.group.members.length === 0) {
        return res.status(400).json({ error: template.why || '该模板当前无法生成' });
      }
      const input = {
        name: String(req.body.name || '').trim() || template.name,
        routing: template.group.routing,
        members: template.group.members,
        rules: template.group.rules,
        classifier: template.group.classifier,
        template: template.kind,
        enabled: true,
      };
      const validated = validateGroupInput(input, { catalog });
      if (validated.error) return res.status(400).json({ error: validated.error });
      const group = validated.group;
      group.name = uniqueGroupName(group.name, taken.names);
      const id = uniqueGroupId(slugify(template.group.id || template.kind), taken.ids);
      const saved = await insertGroup(pool, { userId, id, group });
      const displayById = await loadDisplayModels(pool, userId);
      return res.json({ success: true, group: groupView(followTemplate(saved, catalog), displayById) });
    }

    const validated = validateGroupInput(req.body?.group || req.body || {}, { catalog });
    if (validated.error) return res.status(400).json({ error: validated.error });
    const group = validated.group;
    // 从模板预填但用户改了挑选：以手动组保存
    if (group.template) {
      group.template = followsAfter({ ...group, name: group.name || '' }, null, catalog);
    }
    group.name = uniqueGroupName(group.name, taken.names);
    const id = uniqueGroupId(slugify(group.name) || 'group', taken.ids);
    const saved = await insertGroup(pool, { userId, id, group });
    const displayById = await loadDisplayModels(pool, userId);
    res.json({ success: true, group: groupView(followTemplate(saved, catalog), displayById) });
  } catch (error) {
    Logger.error('[路由组] 创建错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 保存
router.put('/routing-groups/:id', requireAuth, auditMiddleware(ACTIONS.ROUTING_GROUP_UPDATE, {
  resourceType: 'routing_group',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新路由组 #${req.params.id}`,
}), async (req, res) => {
  const id = String(req.params.id || '').trim();
  try {
    const userId = req.authUser.id;
    const owned = await loadOwnedGroup(pool, id, userId);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    const existing = owned.group;
    if (existing.userId == null) return res.status(403).json({ error: '全局路由组不可修改' });

    const { catalog } = await loadUserCatalog(pool, userId);
    const body = req.body?.group || req.body || {};
    const validated = validateGroupInput(body, { catalog, existing });
    if (validated.error) return res.status(400).json({ error: validated.error });
    const group = validated.group;
    const template = followsAfter({ ...group, template: body.template ?? existing.template }, existing, catalog);
    const enabled = body.enabled === undefined ? existing.enabled !== false : body.enabled !== false;
    const note = String(body.note ?? existing.note ?? '').trim().slice(0, 2000);
    await pool.query(
      `UPDATE routing_groups
          SET name = $2, note = $3, enabled = $4, routing = $5, members = $6::jsonb,
              rules = $7::jsonb, classifier_model_id = $8, template = $9, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
      [id, group.name, note, enabled, group.routing,
        JSON.stringify(group.members), JSON.stringify(group.rules), group.classifier, template]
    );
    invalidateTurnLocksForGroup(id);
    const saved = groupFromRow((await pool.query('SELECT * FROM routing_groups WHERE id = $1', [id])).rows[0]);
    const displayById = await loadDisplayModels(pool, userId);
    res.json({ success: true, group: groupView(followTemplate(saved, catalog), displayById) });
  } catch (error) {
    Logger.error('[路由组] 保存错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 删除
router.delete('/routing-groups/:id', requireAuth, auditMiddleware(ACTIONS.ROUTING_GROUP_DELETE, {
  resourceType: 'routing_group',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `删除路由组 #${req.params.id}`,
}), async (req, res) => {
  const id = String(req.params.id || '').trim();
  try {
    const owned = await loadOwnedGroup(pool, id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    if (owned.group.userId == null) return res.status(403).json({ error: '全局路由组不可删除' });
    await pool.query('DELETE FROM routing_groups WHERE id = $1', [id]);
    invalidateTurnLocksForGroup(id);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[路由组] 删除错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 预览：按草稿 dry-run（不移动游标、不写锁定、不调分类器）
router.post('/routing-groups/preview', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const { catalog, models } = await loadUserCatalog(pool, userId);
    const body = req.body || {};
    const validated = validateGroupInput(body.group || {}, { catalog });
    if (validated.error) return res.status(400).json({ error: validated.error });
    const group = { id: '__preview__', userId, ...validated.group };
    const sampleBody = (body.sample && typeof body.sample === 'object')
      ? body.sample
      : { messages: [{ role: 'user', content: 'hello' }] };
    const expanded = await expandGroup({
      db: pool,
      group,
      userId,
      requestBody: sampleBody,
      agent: String(body.agent || '').trim(),
      apiKeyId: 0,
      sessionKey: '',
      dryRun: true,
      classify: null,
      speeds: new Map(),
    });
    const modelById = new Map(catalog.map(m => [m.id, m]));
    const modelRowById = new Map(models.map(m => [m.id, m]));
    res.json({
      success: true,
      members: expanded.members.map(model_id => {
        const m = modelById.get(model_id);
        const row = modelRowById.get(model_id) || {};
        return {
          model_id,
          name: row.name || m?.model || model_id,
          provider_name: m?.providerName || '',
          series: row.series || '',
        };
      }),
      meta: expanded.meta,
    });
  } catch (error) {
    Logger.error('[路由组] 预览错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = { router, loadOwnedGroup, loadDisplayModels, groupView };
