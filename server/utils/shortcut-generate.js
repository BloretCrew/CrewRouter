'use strict';

// Blora Agent 生成快捷指令草稿：把用户自然语言需求转成触发器/动作链/输出 JSON。
// 仅返回草稿，不自动保存；由调用方在编辑器里让用户确认。

const { pool } = require('../models/database');
const { callInternalLLM, resolveDefaultModel, messageText } = require('./internal-llm');
const { loadUserCatalog } = require('./shortcut-route-engine');
const { allTemplates } = require('./shortcut-templates');
const { aiPromptLines, actionMetadataList, triggerMetadataList } = require('./shortcut-registry');
const { normalizeShortcutInput, ACTION_META, TRIGGER_LABELS } = require('./shortcut-validation');
const pluginToolRegistry = require('./plugin-tool-registry');

function extractJson(text) {
  let raw = String(text || '').trim();
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) raw = fence[1].trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch (_) { return null; }
}

function buildGeneratePrompt({ prompt, catalog, templates, pluginTools }) {
  const modelLines = catalog.slice(0, 120).map(m => `- ${m.id} | ${m.model || m.id} | ${m.providerName || ''}`).join('\n');
  const templateLines = templates.map(t => `- ${t.id || t.kind}: ${t.name}（${t.category || 'model-routing'}）${t.need ? ` [当前不可用: ${t.why || t.need}]` : ''}`).join('\n');
  const toolLines = pluginTools.slice(0, 60).map(t => `- ${t.name}: ${t.description}`).join('\n');
  const registryLines = aiPromptLines();
  return [
    '你是 CrewRouter 的快捷指令生成助手。根据用户需求输出一个 JSON 草稿，只输出 JSON，不要 Markdown，不要解释。',
    '顶层字段：name、description、icon、config、triggers。',
    'config: { "variables": {}, "actions": [ { "id": "a1", "type": "...", "config": {...} } ], "output": { "source": "", "format": "auto|text|json" }, "limits": { "max_steps": 100, "max_duration_ms": 120000 } }',
    '可用动作类型（来自统一能力注册表）：',
    registryLines.actions,
    '可用触发器类型（来自统一能力注册表）：',
    registryLines.triggers,
    '模板变量：{{input.text}}、{{vars.xx}}、{{last}}、{{steps.<actionId>.text}}、{{trigger.type}}；支持管道过滤器如 {{input.text | trim | truncate:200}}。',
    '路由模板与自动化模板：\n' + (templateLines || '（无）'),
    '当前用户可用模型（route/generate/classifier/ai 动作只能使用这些 id）：\n' + (modelLines || '（无可用模型）'),
    '可用插件工具：\n' + (toolLines || '（无）'),
    '要求：只使用上面列出的模型 id 和插件工具名；不要编造。需求不明确时选择最小可用方案。',
    '--- 用户需求开始 ---',
    String(prompt || '').slice(0, 4000),
    '--- 用户需求结束 ---',
  ].join('\n');
}

async function generateShortcutDraft({ db = pool, userId, prompt, modelId = '', isAdmin = false }) {
  const text = String(prompt || '').trim();
  if (!text) throw new Error('请输入快捷指令需求');
  if (text.length > 4000) throw new Error('需求描述最多 4000 个字符');
  const { catalog, models } = await loadUserCatalog(db, userId);
  const templates = allTemplates(catalog);
  const pluginTools = pluginToolRegistry.listForContext({ isAdmin }).filter(t => !t.adminOnly || isAdmin);
  const chosenModel = String(modelId || '').trim() || await resolveDefaultModel(db, userId);
  const promptText = buildGeneratePrompt({ prompt: text, catalog, templates, pluginTools });
  const result = await callInternalLLM({
    db,
    userId,
    modelId: chosenModel,
    prompt: promptText,
    maxTokens: 4000,
    temperature: 0.2,
    purpose: 'shortcut_generate',
    timeoutMs: 120000,
  });
  const parsed = extractJson(result.content || result.raw?.choices?.[0]?.message?.content || '');
  if (!parsed || typeof parsed !== 'object') throw new Error('Blora Agent 没有返回可解析的快捷指令草稿');
  if (!Array.isArray(parsed.triggers) || parsed.triggers.length === 0) {
    parsed.triggers = [{ type: 'manual', enabled: true, config: {} }];
  }
  const normalized = normalizeShortcutInput(parsed);
  if (normalized.error) throw new Error(`生成草稿校验失败: ${normalized.error}`);
  const warnings = [];
  const availableIds = new Set(catalog.map(m => m.id));
  const toolNames = new Set(pluginToolRegistry.listForContext({ isAdmin }).map(t => t.name));
  const walk = (actions) => {
    for (const action of actions || []) {
      if (action.type === 'route') {
        for (const member of action.config.members || []) {
          if (!availableIds.has(member.model_id)) warnings.push(`成员模型不可用: ${member.model_id}`);
        }
      }
      if (action.type === 'generate' && !availableIds.has(action.config.model_id)) {
        warnings.push(`生成模型不可用: ${action.config.model_id}`);
      }
      if (['classify', 'extract', 'summarize', 'translate', 'embed'].includes(action.type)
          && action.config.model_id && !availableIds.has(action.config.model_id)) {
        warnings.push(`AI 动作模型不可用: ${action.config.model_id}`);
      }
      if (action.type === 'compare') {
        for (const id of action.config.model_ids || []) {
          if (!availableIds.has(id)) warnings.push(`对比模型不可用: ${id}`);
        }
      }
      if (action.type === 'plugin_tool' && !toolNames.has(action.config.name)) {
        warnings.push(`插件工具不可用: ${action.config.name}`);
      }
      if (action.type === 'if') {
        walk(action.config.then);
        walk(action.config.else);
      }
    }
  };
  walk(normalized.shortcut.config.actions);
  return {
    draft: {
      name: normalized.shortcut.name,
      description: normalized.shortcut.description,
      icon: normalized.shortcut.icon,
      enabled: true,
      config: normalized.shortcut.config,
      triggers: normalized.shortcut.triggers,
    },
    warnings,
    model: result.model || chosenModel,
    raw_text: messageText({ content: result.content }).slice(0, 2000),
    catalog_size: models.length,
  };
}

module.exports = { generateShortcutDraft, extractJson, buildGeneratePrompt };
