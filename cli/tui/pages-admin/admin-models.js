'use strict';
const { kpiCard, array, display, fs, path, modelMultiplierValue } = require('./shared');
const { uptimeSpans } = require('../graphics');

async function writeModelsCsv(ctx, all) {
  const columns = [['名称', 'name'], ['别名', 'alias'], ['模型 ID', 'id'], ['上游模型 ID', 'upstream_model_id'], ['供应商', 'provider_name'], ['系列', 'series'], ['输入价（元/千Token）', 'input_price_per_1k_tokens'], ['输出价（元/千Token）', 'output_price_per_1k_tokens'], ['缓存输出价（元/千Token）', 'cached_output_price_per_1k_tokens'], ['请求/分钟', 'rate_limit_rpm'], ['Token/分钟', 'rate_limit_tpm'], ['状态', 'enabled']];
  const csv = [columns.map(([label]) => label), ...all.map(item => columns.map(([, key]) => String(key === 'provider_name' ? item.provider_name || item.provider || '' : key === 'enabled' ? (item.enabled === false ? '停用' : '启用') : item[key] ?? '').replace(/"/g, '""')))].map(row => row.map(value => `"${value}"`).join(',')).join('\r\n');
  const destination = String(await ctx.ask('CSV 文件保存路径', { defaultValue: path.join(process.cwd(), 'models-export.csv'), description: '如果文件已存在，将覆盖该路径的文件。' }) || '').trim();
  if (!destination) return;
  if (!path.isAbsolute(destination)) { await ctx.show('导出失败', '请填写绝对路径，避免文件保存位置不明确。'); return; }
  const absolutePath = path.resolve(destination);
  if (await fs.access(absolutePath).then(() => true).catch(() => false)) {
    if (!await ctx.confirm('覆盖已有文件', `${absolutePath} 已存在，是否覆盖？`)) return;
  }
  await fs.writeFile(absolutePath, `﻿${csv}`, { encoding: 'utf8', flag: 'w', mode: 0o600 });
  await fs.chmod(absolutePath, 0o600);
  ctx.notify(`已导出 ${all.length} 个模型：${absolutePath}`);
}
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-models', label: '模型管理', description: '管理员模型的独立管理视图。',
      async load(api) {
        const filters = runtime.adminModelFilters || {};
        const page = runtime.adminModelPage || 1;
        const data = await api('/api/admin/models', { query: { page, limit: 30, q: runtime.adminModelSearch || '', ...filters } });
        const items = array(data && (data.items || data));
        const providers = array(data && data.providers);
        const seriesOptions = array(data && data.series);
        const selectedIds = new Set(runtime.adminModelSelectedIds || []);
        const modelRows = items.map(item => {
          const input = item.input_price_per_1k_tokens;
          const output = item.output_price_per_1k_tokens;
          const cached = item.cached_output_price_per_1k_tokens;
          const testState = item.test_ok === true ? `通过 · ${Math.round(Number(item.test_latency_ms) || 0)} 毫秒${item.test_tokens_per_second != null ? ` · ${Number(item.test_tokens_per_second).toFixed(2)} Token/秒` : ''}` : item.test_ok === false ? `失败${item.test_error ? ` · ${String(item.test_error).replace(/\s+/g, ' ').slice(0, 48)}` : ''}` : '未测试';
          const details = [
            `上游模型 ID：${item.upstream_model_id || item.name || item.id}`, `系列：${item.series || '无'}`, `供应商：${item.provider_name || item.provider || '未知供应商'}`,
            `输入价格：${input ?? '—'} 元/千 Token`, `输出价格：${output ?? '—'} 元/千 Token`, `缓存输出价格：${cached ?? '—'} 元/千 Token`,
            `参考输入/输出价：${item.reference_input_price_per_1k_tokens ?? '—'} / ${item.reference_output_price_per_1k_tokens ?? '—'} 元/千 Token`,
            item.reference_cached_output_price_per_1k_tokens != null && `参考缓存输出价：${item.reference_cached_output_price_per_1k_tokens} 元/千 Token`,
            `计费倍率：${modelMultiplierValue(item.model_multiplier)} · 输出倍率 ${Number(item.completion_multiplier ?? 1).toFixed(2)}`,
            `速率限制：${Number(item.rate_limit_rpm || 0) || '不限'} 次/分钟 · ${Number(item.rate_limit_tpm || 0) || '不限'} Token/分钟`,
            `状态：${item.enabled === false ? '已停用' : '已启用'}`, `接口测试：${testState}`,
            item.test_error && `测试错误：${String(item.test_error).replace(/\s+/g, ' ').slice(0, 240)}`, item.description && `模型说明：${item.description}`,
          ].filter(Boolean).join('\n');
          return { label: display(item.alias || item.name, item.name !== item.alias ? item.name : '', item.id), cells: {
            name: item.alias || item.name || item.id, provider: item.provider_name || item.provider || '未知', series: item.series || '无',
            multiplier: modelMultiplierValue(item.model_multiplier), input: `${input ?? '—'} 元`, output: `${output ?? '—'} 元`, cached: `${cached ?? '—'} 元`,
            limits: `${Number(item.rate_limit_rpm || 0) || '不限'} 次/分 · ${Number(item.rate_limit_tpm || 0) || '不限'} Token/分`,
            state: `${item.enabled === false ? '已停用' : '已启用'} · ${testState}`,
          }, detail: `${selectedIds.has(String(item.id)) ? '已选中 · ' : ''}${details}`, run: async ctx => {
            const choice = await ctx.choose('模型操作', [{ label: selectedIds.has(String(item.id)) ? '取消选择' : '加入批量选择', value: 'select' }, { label: '查看详情', value: 'detail' }, { label: '编辑模型', value: 'edit' }, { label: '测试模型', value: 'test' }, { label: '查看 24h 调用状态', value: 'uptime' }, { label: '模型归因（网页）', value: 'trace' }, { label: '删除模型', value: 'delete' }]);
            if (choice === 'select') { if (selectedIds.has(String(item.id))) selectedIds.delete(String(item.id)); else selectedIds.add(String(item.id)); runtime.adminModelSelectedIds = [...selectedIds]; await ctx.refresh(); }
            if (choice === 'detail') await ctx.show(`模型详情 · ${item.alias || item.name || item.id}`, details);
            if (choice === 'trace') {
              const url = `${runtime.client.baseUrl}/admin#adminModelLibrary`;
              const opened = require('../../lib/context').openBrowser(url);
              await ctx.show('模型归因（网页）', opened
                ? `已在浏览器打开管理端模型库，请在 ${item.alias || item.name || item.id} 的“模型归因”面板中发起指纹检测。`
                : `模型归因需要在网页端操作，请打开：\n${url}\n在 ${item.alias || item.name || item.id} 的“模型归因”面板中发起检测。`);
              return;
            }
            if (choice === 'uptime') {
              const detail = await api(`/api/admin/models/${encodeURIComponent(item.id)}/uptime`, { query: { days: 1 } });
              const bar = uptimeSpans(detail, 48).map(span => span.text).join('');
              await ctx.show(`24h 调用状态 · ${item.alias || item.name || item.id}`, [
                `模型：${item.alias || item.name || item.id}`,
                `近 24 小时可用率：${detail.uptime_pct == null ? '暂无数据' : `${Number(detail.uptime_pct).toFixed(2)}%`} (${detail.label || 'No data'})`,
                `时间线：${bar}`,
                `成功请求：${detail.total_success ?? 0} · 失败请求：${detail.total_fail ?? 0}`,
                detail.granularity ? `聚合粒度：${detail.granularity}` : '',
              ].filter(Boolean).join('\n'));
              return;
            }
            if (choice === 'edit') {
              let providerTestUa = '';
              try { providerTestUa = (await api(`/api/admin/providers/${encodeURIComponent(item.provider)}`)).test_user_agent || ''; } catch (_) { /* 无法读取供应商时保留空值 */ }
              const values = await ctx.form('编辑模型', [
                { name: 'upstream_model_id', label: '上游模型 ID', value: item.upstream_model_id || item.name || item.id },
                { name: 'alias', label: '显示名称', value: item.alias || '' },
                { name: 'provider', label: '供应商', value: item.provider, options: [{ label: providers.find(provider => String(provider.id) === String(item.provider))?.name || item.provider, value: item.provider }, ...providers.filter(provider => String(provider.id) !== String(item.provider)).map(provider => ({ label: provider.name, value: provider.id }))] },
                { name: 'series', label: '模型系列', value: item.series || '' }, { name: 'description', label: '模型说明', value: item.description || '' },
                { name: 'enabled', label: '启用模型', type: 'boolean', value: item.enabled !== false },
                { name: 'forward_reasoning_effort', label: '透传思考强度参数', type: 'boolean', value: item.forward_reasoning_effort === true },
                { name: 'test_user_agent', label: '测试 User-Agent（写入供应商）', value: providerTestUa },
                ...[['input_price_per_1k_tokens', '输入价格（元/千 Token）'], ['output_price_per_1k_tokens', '输出价格（元/千 Token）'], ['cached_output_price_per_1k_tokens', '缓存输出价格（元/千 Token）'], ['reference_input_price_per_1k_tokens', '参考输入价格（元/千 Token）'], ['reference_output_price_per_1k_tokens', '参考输出价格（元/千 Token）'], ['reference_cached_output_price_per_1k_tokens', '参考缓存输出价格（元/千 Token）'], ['rate_limit_rpm', '每分钟最大请求数（不限制填 0）'], ['rate_limit_tpm', '每分钟最大 Token 数（不限制填 0）'], ['model_multiplier', '计费倍率'], ['completion_multiplier', '输出倍率']].map(([name, label]) => ({ name, label, value: String(item[name] ?? (name.includes('multiplier') ? 1 : 0)) })),
                { name: 'thinking_model_id', label: '思考模式模型 ID（留空使用自身）', value: item.thinking_model_id || '' }, { name: 'non_thinking_model_id', label: '非思考模式模型 ID（留空使用自身）', value: item.non_thinking_model_id || '' },
              ]);
              if (!values || !String(values.provider || '').trim()) return;
              if (!await ctx.confirm('保存模型修改', `${values.alias || values.upstream_model_id}\n供应商：${providers.find(provider => String(provider.id) === String(values.provider))?.name || values.provider}\n将覆盖该模型的价格、倍率和限额设置。`)) return;
              const numberFields = ['input_price_per_1k_tokens', 'output_price_per_1k_tokens', 'cached_output_price_per_1k_tokens', 'reference_input_price_per_1k_tokens', 'reference_output_price_per_1k_tokens', 'reference_cached_output_price_per_1k_tokens', 'rate_limit_rpm', 'rate_limit_tpm', 'model_multiplier', 'completion_multiplier'];
              const body = { id: item.id, ...values };
              for (const field of numberFields) body[field] = Number(values[field] || 0);
              await api('/api/admin/models', { method: 'POST', body });
              ctx.notify('模型已更新。'); await ctx.refresh();
            }
            if (choice === 'delete') {
              if (!await ctx.confirm('删除模型并清理关联', `将删除「${item.alias || item.name || item.id}」及其团队授权、API Key 绑定等关联数据。此操作不可撤销。`)) return;
              await api(`/api/admin/models/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
              ctx.notify('模型及其关联已删除。'); await ctx.refresh();
            }
            if (choice === 'test') {
              if (!await ctx.confirm('测试模型', `将使用当前模型配置对 ${item.alias || item.name || item.id} 发起一次真实测试请求。继续？`)) return;
              const result = await api(`/api/admin/models/${encodeURIComponent(item.id)}/test`, { method: 'POST', body: {} });
              const output = [`结果：${result.ok === false ? '失败' : '完成'}`, result.latency_ms != null && `响应时间：${Math.round(Number(result.latency_ms))} 毫秒`, result.tokens_per_second != null && `输出速度：${Number(result.tokens_per_second).toFixed(1)} Token/秒`, result.error && `错误：${String(result.error).replace(/\s+/g, ' ').slice(0, 400)}`, result.message && `说明：${result.message}`].filter(Boolean).join('\n');
              await ctx.show(`模型测试 · ${item.alias || item.name || item.id}`, output || '测试请求已完成。');
            }
          } };
        });
        const stats = data.stats || {};
        const sections = [{ title: '模型管理', description: `第 ${data.page || page} 页 · 共 ${data.total || items.length} 个模型`, cards: [
          kpiCard({ label: '当前筛选模型', value: `${data.total || items.length} 个`, borderFg: 'rose', valueFg: 'rose' }),
          kpiCard({ label: '已启用', value: `${stats.enabledCount ?? items.filter(item => item.enabled !== false).length} 个`, borderFg: 'sage', valueFg: 'sage' }),
          kpiCard({ label: '供应商数', value: `${stats.providerCount ?? new Set(items.map(item => item.provider)).size} 个`, borderFg: 'line', valueFg: 'fg' }),
          kpiCard({ label: '平均输入价', value: `${Number(stats.avgInputPrice || 0).toFixed(4)} 元/千 Token`, borderFg: 'amber', valueFg: 'amber' }),
        ], tableMinWidth: 72, columns: [
          { key: 'name', label: '模型名称', ratio: 0.16 }, { key: 'provider', label: '供应商', ratio: 0.11 }, { key: 'series', label: '系列', ratio: 0.07 },
          { key: 'input', label: '输入价/千Token', ratio: 0.1 }, { key: 'output', label: '输出价/千Token', ratio: 0.1 }, { key: 'multiplier', label: '倍率', ratio: 0.06 },
          { key: 'cached', label: '缓存输出价', ratio: 0.09 }, { key: 'limits', label: '请求/Token限额', ratio: 0.13 }, { key: 'state', label: '状态/测试', ratio: 0.18 },
        ], rows: modelRows.length ? modelRows : [{ label: '没有符合条件的模型。' }] }];
        return { sections, pageToolbar: true, pageToolbarLayout: 'chips', actions: [
          { label: '系列图标管理', toolbar: 'page', run: async ctx => {
            while (true) {
              const icons = array(await api('/api/admin/series-icons'));
              const choice = await ctx.choose('系列图标管理', [
                { label: '新增或更新系列图标', value: 'set' },
                ...icons.map(icon => ({ label: `设置 ${icon.name} 的图标${icon.icon_url ? `（${icon.icon_url}）` : '（未设置）'}`, value: `set:${icon.name}` })),
                ...icons.map(icon => ({ label: `删除 ${icon.name} 的图标配置`, value: `delete:${icon.name}` })),
                { label: '完成', value: 'done' },
              ], { description: icons.length ? `${icons.length} 个系列图标配置。图标 URL 可填写 /icons/ 或 /assets/ 下的静态图片地址。` : `暂无系列图标配置。现有系列：${seriesOptions.join('、') || '无'}` });
              if (!choice || choice === 'done') return;
              if (String(choice).startsWith('delete:')) {
                const name = String(choice).slice(7);
                if (!await ctx.confirm('删除系列图标', `删除系列「${name}」的图标配置？模型本身不受影响。`)) continue;
                await api(`/api/admin/series-icons/${encodeURIComponent(name)}`, { method: 'DELETE' });
                ctx.notify(`已删除系列图标：${name}`);
                continue;
              }
              const existingIcon = icons.find(icon => icon.name === String(choice).slice(4));
              const values = await ctx.form(existingIcon ? `编辑系列图标 · ${existingIcon.name}` : '新增系列图标', [
                { name: 'name', label: `系列名称${seriesOptions.length ? `（现有：${seriesOptions.join('、')}）` : ''}`, value: existingIcon?.name || '' },
                { name: 'icon_url', label: '图标 URL（可空，留空表示暂无图标）', value: existingIcon?.icon_url || '' },
              ]);
              if (!values) continue;
              const name = String(values.name || '').trim();
              if (!name) { await ctx.show('系列名称无效', '系列名称不能为空。'); continue; }
              await api('/api/admin/series-icons', { method: 'POST', body: { name, icon_url: String(values.icon_url || '').trim() } });
              ctx.notify(`已保存系列图标：${name}`);
            }
          } },
          { label: '添加模型', toolbar: 'page', run: async ctx => {
            const values = await ctx.form('添加模型', [
              { name: 'upstream_model_id', label: '上游模型 ID（必填）' }, { name: 'alias', label: '显示名称（可空）' },
              { name: 'provider', label: '供应商', options: providers.map(provider => ({ label: provider.name, value: provider.id })) },
              { name: 'series', label: '模型系列' }, { name: 'description', label: '模型说明' }, { name: 'enabled', label: '启用模型', type: 'boolean', value: true },
              { name: 'forward_reasoning_effort', label: '透传思考强度参数', type: 'boolean', value: false },
              { name: 'test_user_agent', label: '测试 User-Agent（写入供应商，可空）', value: '' },
              ...[['input_price_per_1k_tokens', '输入价格（元/千 Token）'], ['output_price_per_1k_tokens', '输出价格（元/千 Token）'], ['cached_output_price_per_1k_tokens', '缓存输出价格（元/千 Token）'], ['reference_input_price_per_1k_tokens', '参考输入价格（元/千 Token）'], ['reference_output_price_per_1k_tokens', '参考输出价格（元/千 Token）'], ['reference_cached_output_price_per_1k_tokens', '参考缓存输出价格（元/千 Token）'], ['rate_limit_rpm', '每分钟最大请求数（不限制填 0）'], ['rate_limit_tpm', '每分钟最大 Token 数（不限制填 0）'], ['model_multiplier', '计费倍率'], ['completion_multiplier', '输出倍率']].map(([name, label]) => ({ name, label, value: name.includes('multiplier') ? '1' : '0' })),
              { name: 'thinking_model_id', label: '思考模式模型 ID（可空）' }, { name: 'non_thinking_model_id', label: '非思考模式模型 ID（可空）' },
            ]);
            if (!values || !String(values.upstream_model_id || '').trim() || !String(values.provider || '').trim()) return;
            if (!await ctx.confirm('创建模型', `${values.alias || values.upstream_model_id}\n供应商：${providers.find(provider => String(provider.id) === String(values.provider))?.name || values.provider}\n该模型将自动加入适用的前沿团队。`)) return;
            const numberFields = ['input_price_per_1k_tokens', 'output_price_per_1k_tokens', 'cached_output_price_per_1k_tokens', 'reference_input_price_per_1k_tokens', 'reference_output_price_per_1k_tokens', 'reference_cached_output_price_per_1k_tokens', 'rate_limit_rpm', 'rate_limit_tpm', 'model_multiplier', 'completion_multiplier'];
            const body = { ...values };
            if (!String(body.test_user_agent || '').trim()) delete body.test_user_agent;
            for (const field of numberFields) body[field] = Number(values[field] || 0);
            await api('/api/admin/models', { method: 'POST', body });
            runtime.adminModelPage = 1; ctx.notify('模型已创建。'); await ctx.refresh();
          } },
          { label: `批量管理${selectedIds.size ? `（已选 ${selectedIds.size}）` : ''}`, toolbar: 'page', run: async ctx => {
            if (!selectedIds.size) { await ctx.show('批量管理模型', '先在模型列表中打开模型操作菜单，选择“加入批量选择”。'); return; }
            const operation = await ctx.choose('批量管理模型', [{ label: '启用所选模型', value: 'enable' }, { label: '禁用所选模型', value: 'disable' }, { label: '设置所选模型价格', value: 'prices' }, { label: '按参考价百分比设置价格（先预览）', value: 'reference-adjust' }, { label: '设置所选模型参考价格', value: 'reference-prices' }, { label: '同步缓存价格为输出价格', value: 'sync-cached' }, { label: '设置所选模型速率限制', value: 'limits' }, { label: '修改所选模型说明', value: 'description' }, { label: '设置所选模型系列', value: 'series' }, { label: '删除所选模型', value: 'delete' }, { label: '测试所选模型', value: 'test-selected' }, { label: '清空所选', value: 'clear' }]);
            if (!operation) return;
            const ids = [...selectedIds];
            if (operation === 'clear') { runtime.adminModelSelectedIds = []; await ctx.refresh(); return; }
            if (operation === 'enable' || operation === 'disable') {
              const enabled = operation === 'enable';
              if (!await ctx.confirm(enabled ? '批量启用模型' : '批量禁用模型', `将${enabled ? '启用' : '禁用'} ${ids.length} 个模型。禁用时可能清除没有其他团队授权的 API Key 当前模型绑定。`)) return;
              const result = await api('/api/admin/models/batch-update', { method: 'POST', body: { ids, enabled } });
              runtime.adminModelSelectedIds = []; ctx.notify(`已更新 ${result.updated || ids.length} 个模型${result.cleared_keys ? `；清除了 ${result.cleared_keys} 个 Key 当前模型绑定` : ''}。`); await ctx.refresh(); return;
            }
            if (operation === 'prices') {
              const mode = await ctx.choose('批量改价方式', [{ label: '设置为指定价格', value: 'set' }, { label: '按百分比调整现有价格', value: 'multiply' }]);
              if (!mode) return;
              if (mode === 'multiply') {
                const percentage = await ctx.ask('价格调整百分比（例如 10 表示上调 10%，-10 表示下调 10%）', { defaultValue: '0' });
                if (percentage === null || !Number.isFinite(Number(percentage)) || Number(percentage) <= -100) return;
                if (!await ctx.confirm('确认按比例调整价格', `将对 ${ids.length} 个模型的输入、输出与缓存输出价格分别${Number(percentage) >= 0 ? '上调' : '下调'} ${Math.abs(Number(percentage))}%。`)) return;
                const result = await api('/api/admin/models/batch-update-prices', { method: 'POST', body: { ids, mode: 'multiply', percentage: Number(percentage) } });
                runtime.adminModelSelectedIds = []; ctx.notify(`已按比例调整 ${result.updated || ids.length} 个模型价格。`); await ctx.refresh(); return;
              }
              const values = await ctx.form('批量设置模型价格', [['input_price', '输入价格（元/千 Token）'], ['output_price', '输出价格（元/千 Token）'], ['cached_output_price', '缓存输出价格（元/千 Token）']].map(([name, label]) => ({ name, label })));
              if (!values || !await ctx.confirm('确认批量改价', `将覆盖 ${ids.length} 个模型的输入、输出和缓存输出价格。`)) return;
              for (const key of Object.keys(values)) values[key] = Number(values[key] || 0);
              const result = await api('/api/admin/models/batch-update-prices', { method: 'POST', body: { ids, mode: 'set', ...values } });
              runtime.adminModelSelectedIds = []; ctx.notify(`已更新 ${result.updated || ids.length} 个模型价格。`); await ctx.refresh(); return;
            }
            if (operation === 'reference-adjust') {
              const values = await ctx.form('按参考价百分比设置价格', [
                { name: 'input_pct', label: '输入价 = 参考输入价 × 百分比（如 100 表示 100%）', value: '100' },
                { name: 'output_pct', label: '输出价 = 参考输出价 × 百分比（如 100 表示 100%）', value: '100' },
              ], { description: `将对所选 ${ids.length} 个模型生效；仅使用各模型已填写的参考价格。` });
              if (!values) return;
              const inputPct = Number(values.input_pct), outputPct = Number(values.output_pct);
              if (!Number.isFinite(inputPct) || !Number.isFinite(outputPct) || inputPct < 0 || outputPct < 0) { await ctx.show('百分比无效', '请输入不小于 0 的有效百分比。'); return; }
              const previewResult = await api('/api/admin/models/batch-adjust-by-reference-preview', { method: 'POST', body: { ids, input_pct: inputPct, output_pct: outputPct } });
              const previewRows = array(previewResult.preview);
              const fmt = value => value == null || !Number.isFinite(Number(value)) ? '—' : `¥${Number(value).toFixed(4)}`;
              const previewLines = previewRows.slice(0, 20).map(item => `${item.name || item.id}：输入 ${fmt(item.current_input)} → ${fmt(item.new_input)}（参考 ${item.ref_input > 0 ? fmt(item.ref_input) : '—'}） · 输出 ${fmt(item.current_output)} → ${fmt(item.new_output)}（参考 ${item.ref_output > 0 ? fmt(item.ref_output) : '—'}）`);
              await ctx.show('按参考价调价预览', [
                `输入百分比：${inputPct}% · 输出百分比：${outputPct}% · 共 ${previewRows.length} 个模型`,
                ...previewLines,
                previewRows.length > previewLines.length ? `…另有 ${previewRows.length - previewLines.length} 个模型未展开` : '',
              ].filter(Boolean).join('\n'));
              if (!await ctx.confirm('确认按参考价调价', `将把 ${ids.length} 个模型的输入价设为参考输入价的 ${inputPct}%、输出价设为参考输出价的 ${outputPct}%。参考价为空或为 0 的模型价格会变成 0。`)) return;
              const result = await api('/api/admin/models/batch-adjust-by-reference', { method: 'POST', body: { ids, input_pct: inputPct, output_pct: outputPct } });
              runtime.adminModelSelectedIds = []; ctx.notify(`已按参考价调整 ${result.updated || ids.length} 个模型价格。`); await ctx.refresh(); return;
            }
            if (operation === 'reference-prices') {
              const values = await ctx.form('批量设置模型参考价格', [['in', '参考输入价格（元/千 Token）'], ['out', '参考输出价格（元/千 Token）']].map(([name, label]) => ({ name, label })));
              if (!values || (!String(values.in || '').trim() && !String(values.out || '').trim())) return;
              if (!await ctx.confirm('确认更新参考价格', `将更新所选 ${ids.length} 个模型中已填写的参考价格；留空项保持原值。`)) return;
              const prices = Object.fromEntries(ids.map(id => [id, { ...(String(values.in || '').trim() ? { in: Number(values.in) } : {}), ...(String(values.out || '').trim() ? { out: Number(values.out) } : {}) }]));
              await api('/api/admin/models/batch-set-reference-prices', { method: 'POST', body: { prices } });
              runtime.adminModelSelectedIds = []; ctx.notify('参考价格已更新。'); await ctx.refresh(); return;
            }
            if (operation === 'sync-cached') {
              if (!await ctx.confirm('同步缓存输出价格', `将把 ${ids.length} 个模型的缓存输出价设置为其当前输出价，覆盖既有缓存价格。`)) return;
              const result = await api('/api/admin/models/batch-sync-cached-price', { method: 'POST', body: { ids } });
              runtime.adminModelSelectedIds = []; ctx.notify(`已同步 ${result.updated || ids.length} 个模型的缓存输出价格。`); await ctx.refresh(); return;
            }
            if (operation === 'limits') {
              const values = await ctx.form('批量设置模型速率限制', [{ name: 'rate_limit_rpm', label: '每分钟最大请求数（0 表示不限）' }, { name: 'rate_limit_tpm', label: '每分钟最大 Token 数（0 表示不限）' }]);
              if (!values || !await ctx.confirm('确认批量修改限额', `将修改 ${ids.length} 个模型的每分钟请求与 Token 限额。`)) return;
              await api('/api/admin/models/batch-update-ratelimit', { method: 'POST', body: { ids, rate_limit_rpm: Number(values.rate_limit_rpm || 0), rate_limit_tpm: Number(values.rate_limit_tpm || 0) } });
              runtime.adminModelSelectedIds = []; ctx.notify('模型限额已更新。'); await ctx.refresh(); return;
            }
            if (operation === 'description' || operation === 'series') {
              const isDescription = operation === 'description';
              let mode = 'replace';
              if (isDescription) {
                const selectedMode = await ctx.choose('模型说明修改方式', [
                  { label: '替换现有说明', value: 'replace' },
                  { label: '在现有说明后追加', value: 'append' },
                  { label: '在现有说明前插入', value: 'prepend' },
                ]);
                if (!selectedMode) return;
                mode = selectedMode;
              }
              const value = await ctx.ask(isDescription
                ? mode === 'append' ? '要追加到现有说明后的内容' : mode === 'prepend' ? '要插入到现有说明前的内容' : '新的模型说明'
                : '新的模型系列');
              if (value === null || !await ctx.confirm(isDescription ? '确认修改模型说明' : '确认修改模型系列', `将以${isDescription && mode !== 'replace' ? (mode === 'append' ? '追加' : '前置') : '替换'}方式更新 ${ids.length} 个模型。`)) return;
              await api(isDescription ? '/api/admin/models/batch-update-description' : '/api/admin/models/batch-update-series', { method: 'POST', body: isDescription ? { ids, description: value, mode } : { ids, series: value } });
              runtime.adminModelSelectedIds = []; ctx.notify('所选模型已更新。'); await ctx.refresh(); return;
            }
            if (operation === 'test-selected') {
              if (!await ctx.confirm('批量测试所选模型', `将对 ${ids.length} 个模型发起真实测试请求。继续？`)) return;
              const result = await api('/api/admin/models/test-batch', { method: 'POST', body: { modelIds: ids } });
              const results = array(result.results);
              const passed = results.filter(item => item.ok).length;
              const failures = results.filter(item => !item.ok).slice(0, 5);
              await ctx.show('批量测试结果', `共 ${results.length} 个 · 通过 ${passed} 个 · 失败 ${results.length - passed} 个${failures.length ? `\n${failures.map(item => `失败：${item.modelId || item.id || '未知'} · ${String(item.error || '未知错误').replace(/\s+/g, ' ').slice(0, 160)}`).join('\n')}` : ''}`);
              runtime.adminModelSelectedIds = []; await ctx.refresh(); return;
            }
            if (operation === 'delete') {
              if (!await ctx.confirm('批量删除模型并清理关联', `将永久删除 ${ids.length} 个模型及其团队授权、API Key 绑定等关联数据。此操作不可撤销。`)) return;
              const result = await api('/api/admin/models/batch-delete', { method: 'POST', body: { ids } });
              runtime.adminModelSelectedIds = []; ctx.notify(`已删除 ${result.deleted || ids.length} 个模型及其关联。`); await ctx.refresh();
            }
          } },
          { label: '搜索模型', toolbar: 'page', run: async ctx => { runtime.adminModelSearch = String(await ctx.ask('模型名称、别名、上游 ID、系列或说明', { defaultValue: runtime.adminModelSearch || '' }) || '').trim(); runtime.adminModelPage = 1; await ctx.refresh(); } },
          { label: '筛选供应商', toolbar: 'page', run: async ctx => { const value = await ctx.choose('供应商', [{ label: '全部供应商', value: '' }, ...providers.map(item => ({ label: `${item.name} · ${item.model_count} 个模型`, value: item.id }))]); if (value !== null) { runtime.adminModelFilters = { ...filters, provider: value }; runtime.adminModelPage = 1; await ctx.refresh(); } } },
          { label: '筛选系列', toolbar: 'page', run: async ctx => { const value = await ctx.choose('模型系列', [{ label: '全部系列', value: '' }, ...seriesOptions.map(item => ({ label: item, value: item }))]); if (value !== null) { runtime.adminModelFilters = { ...filters, series: value }; runtime.adminModelPage = 1; await ctx.refresh(); } } },
          { label: '筛选启用状态', toolbar: 'page', run: async ctx => { const value = await ctx.choose('模型启用状态', [{ label: '全部', value: '' }, { label: '已启用', value: 'true' }, { label: '已禁用', value: 'false' }]); if (value !== null) { runtime.adminModelFilters = { ...filters, enabled: value }; runtime.adminModelPage = 1; await ctx.refresh(); } } },
          { label: '筛选测试状态', toolbar: 'page', run: async ctx => { const value = await ctx.choose('模型测试状态', [{ label: '全部', value: '' }, { label: '测试通过', value: 'pass' }, { label: '测试失败', value: 'fail' }, { label: '未测试', value: 'untested' }]); if (value !== null) { runtime.adminModelFilters = { ...filters, test: value }; runtime.adminModelPage = 1; await ctx.refresh(); } } },
          { label: '清除筛选', toolbar: 'page', run: async ctx => { runtime.adminModelFilters = {}; runtime.adminModelPage = 1; await ctx.refresh(); } },
          { label: '测试当前筛选模型', toolbar: 'page', run: async ctx => {
            const total = Number(data.total || items.length);
            if (!total) { await ctx.show('批量测试模型', '当前筛选结果没有模型。'); return; }
            if (!await ctx.confirm('测试当前筛选模型', `将对当前筛选的 ${total} 个模型发起真实测试请求；每个测试都可能调用上游服务。继续？`)) return;
            const modelIds = []; let testPage = 1;
            while (true) {
              const result = await api('/api/admin/models', { query: { page: testPage, limit: 200, q: runtime.adminModelSearch || '', ...filters } });
              const pageItems = array(result.items || result);
              modelIds.push(...pageItems.map(item => item.id));
              if (!pageItems.length || modelIds.length >= total || pageItems.length < 200) break;
              testPage++;
            }
            if (!modelIds.length) { await ctx.show('批量测试模型', '没有可测试的模型。'); return; }
            ctx.notify(`正在测试 ${modelIds.length} 个模型…`);
            const testResult = await api('/api/admin/models/test-batch', { method: 'POST', body: { modelIds } });
            const results = array(testResult.results);
            const passed = results.filter(item => item.ok).length;
            const failures = results.filter(item => !item.ok).slice(0, 5);
            await ctx.show('批量测试结果', `共 ${results.length} 个 · 通过 ${passed} 个 · 失败 ${results.length - passed} 个${failures.length ? `\n${failures.map(item => `失败：${item.modelId || item.id || '未知'} · ${String(item.error || '未知错误').replace(/\s+/g, ' ').slice(0, 160)}`).join('\n')}` : ''}`);
            await ctx.refresh();
          } },
          { label: '导出当前筛选 CSV', toolbar: 'page', run: async ctx => {
            const all = []; let exportPage = 1;
            while (true) {
              const result = await api('/api/admin/models', { query: { page: exportPage, limit: 200, q: runtime.adminModelSearch || '', ...filters } });
              const pageItems = array(result.items || result); all.push(...pageItems);
              if (pageItems.length < 200 || all.length >= Number(result.total || pageItems.length)) break;
              exportPage++;
            }
            await writeModelsCsv(ctx, all);
          } },
          { label: '导出所选模型 CSV', toolbar: 'page', disabled: selectedIds.size === 0, run: async ctx => {
            if (!selectedIds.size) { await ctx.show('没有可导出的模型', '先在模型操作菜单中选择“加入批量选择”。'); return; }
            const all = []; let exportPage = 1;
            while (true) {
              const result = await api('/api/admin/models', { query: { page: exportPage, limit: 200, q: runtime.adminModelSearch || '', ...filters } });
              const pageItems = array(result.items || result); all.push(...pageItems);
              if (pageItems.length < 200 || all.length >= Number(result.total || pageItems.length)) break;
              exportPage++;
            }
            const selectedItems = all.filter(item => selectedIds.has(String(item.id)));
            if (!selectedItems.length) { await ctx.show('所选模型不在当前筛选结果中', '请清除筛选或重新选择模型。'); return; }
            await writeModelsCsv(ctx, selectedItems);
          } },
          { label: 'JSON 批量定价', toolbar: 'page', run: async ctx => {
            const raw = await ctx.ask('粘贴 JSON 定价（{ "模型ID": { "in": 1.0, "out": 2.0 } }）', { defaultValue: '{"模型ID":{"in":1.0,"out":2.0}}' });
            if (!String(raw || '').trim()) return;
            let prices;
            try { prices = JSON.parse(raw); } catch (error) { await ctx.show('JSON 格式错误', String(error.message || error)); return; }
            if (!prices || typeof prices !== 'object' || Array.isArray(prices) || !Object.keys(prices).length) { await ctx.show('JSON 格式错误', '需要 { "模型ID": { "in": 价格, "out": 价格 } } 形式的对象。'); return; }
            if (!await ctx.confirm('JSON 批量定价', `将按模型 ID 更新 ${Object.keys(prices).length} 个模型的价格；未填写的价格项保持原值。`)) return;
            const result = await api('/api/admin/models/batch-set-prices', { method: 'POST', body: { prices } });
            await ctx.show('批量定价完成', `已更新 ${result.updated || 0} 个模型${array(result.notFound).length ? `\n未找到：${array(result.notFound).slice(0, 10).join('、')}` : ''}`);
            await ctx.refresh();
          } },
          { label: 'JSON 批量定参考价', toolbar: 'page', run: async ctx => {
            const raw = await ctx.ask('粘贴 JSON 参考价（{ "模型ID": { "in": 1.0, "out": 2.0 } }）', { defaultValue: '{"模型ID":{"in":1.0,"out":2.0}}' });
            if (!String(raw || '').trim()) return;
            let prices;
            try { prices = JSON.parse(raw); } catch (error) { await ctx.show('JSON 格式错误', String(error.message || error)); return; }
            if (!prices || typeof prices !== 'object' || Array.isArray(prices) || !Object.keys(prices).length) { await ctx.show('JSON 格式错误', '需要 { "模型ID": { "in": 价格, "out": 价格 } } 形式的对象。'); return; }
            if (!await ctx.confirm('JSON 批量定参考价', `将按模型 ID 更新 ${Object.keys(prices).length} 个模型的参考价格。`)) return;
            const result = await api('/api/admin/models/batch-set-reference-prices', { method: 'POST', body: { prices } });
            await ctx.show('参考价更新完成', `已更新 ${result.updated || 0} 个模型${array(result.notFound).length ? `\n未找到：${array(result.notFound).slice(0, 10).join('、')}` : ''}`);
            await ctx.refresh();
          } },
          { label: '上一页', run: async ctx => { runtime.adminModelPage = Math.max(1, (runtime.adminModelPage || 1) - 1); await ctx.refresh(); } },
          { label: '下一页', run: async ctx => { runtime.adminModelPage = (runtime.adminModelPage || 1) + 1; await ctx.refresh(); } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
