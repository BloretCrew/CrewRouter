'use strict';
const { text, formatTime, array, modelMultiplierLabel, modelMultiplierValue, itemsOf, display, fs, path } = require('./shared');
const { progressSpans, uptimeSpans } = require('../graphics');

async function saveTraceReportExport(ctx, api, publicId, format) {
  const destination = String(await ctx.ask('导出文件保存路径', { defaultValue: path.resolve(process.cwd(), `trace-${publicId}.${format}`) }) || '').trim();
  if (!destination) return;
  if (!path.isAbsolute(destination) || [...destination].some(character => { const code = character.charCodeAt(0); return code < 32 || code === 127; })) {
    await ctx.show('导出路径无效', '请提供不含控制字符的绝对文件路径。');
    return;
  }
  const target = path.resolve(destination);
  let stat = null;
  try { stat = await fs.lstat(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) { await ctx.show('无法导出到此路径', '目标必须是普通文件；为避免覆盖目录或符号链接，已取消导出。'); return; }
  const response = await api(`/api/user/trace-sessions/${encodeURIComponent(publicId)}/export`, { query: { format }, raw: true, maxBytes: 64 * 1024 * 1024 });
  if (Number(response.statusCode || 0) < 200 || Number(response.statusCode || 0) >= 300) { await ctx.show('导出失败', `跟踪报告导出失败（HTTP ${response.statusCode || '未知'}），未写入文件。`); return; }
  const content = String(response.text || '');
  if (format === 'json') {
    try { JSON.parse(content); } catch (_) { await ctx.show('导出失败', '服务器返回的内容不是有效 JSON，已取消写入。'); return; }
  } else if (!String(response.headers?.['content-type'] || '').toLowerCase().includes('text/csv')) {
    await ctx.show('导出失败', '服务器未返回 CSV 文件，已取消写入。');
    return;
  }
  if (stat && !await ctx.confirm('覆盖已有文件', `${target}\n现有文件将被替换，是否继续？`)) return;
  if (stat) await fs.writeFile(target, content, { encoding: 'utf8', flag: 'w', mode: 0o600 });
  else { const handle = await fs.open(target, 'wx', 0o600); try { await handle.writeFile(content, 'utf8'); } finally { await handle.close(); } }
  await fs.chmod(target, 0o600).catch(() => {});
  ctx.notify(`已导出跟踪报告：${target}`);
}
module.exports = (runtime, adminOnly) => ({
      id: 'model-library', label: '模型库', description: '',
      async load(api) {
        const now = Date.now();
        const cacheValid = runtime.libraryCache && (now - runtime.libraryCache.fetchedAt < 30000);
        let libraryResult, keysResult, tagsResult, quotaResult;
        if (cacheValid) {
          ({ libraryResult, keysResult, tagsResult, quotaResult } = runtime.libraryCache);
        } else {
          [libraryResult, keysResult, tagsResult, quotaResult] = await Promise.allSettled([
            api('/api/user/model-library'), api('/api/user/api-keys'), api('/api/user/provider-tags'), api('/api/user/providers/quota'),
          ]);
          if (libraryResult.status === 'fulfilled') {
            runtime.libraryCache = { fetchedAt: now, libraryResult, keysResult, tagsResult, quotaResult, assignedByKey: runtime.libraryCache?.assignedByKey || {}, uptimeMap: runtime.libraryCache?.uptimeMap || {} };
          }
        }
        const library = libraryResult.status === 'fulfilled' ? libraryResult.value : {};
        const showHidden = runtime.libraryShowHidden === true;
        const teams = array(library && library.teams);
        const stars = array(library && library.starred_models).filter(item => showHidden || item.is_hidden !== true);
        const tags = tagsResult.status === 'fulfilled' ? itemsOf(tagsResult.value) : [];
        const rawKeys = keysResult.status === 'fulfilled' ? itemsOf(keysResult.value) : [];
        const hasAiCapability = key => array(key.permissions).some(permission => ['gateway.chat', 'gateway.messages', 'gateway.responses', 'gateway.gemini'].includes(permission));
        const aiKeys = rawKeys.filter(hasAiCapability);
        const keys = aiKeys.filter(key => key.enabled !== false);
        const noAiKeys = rawKeys.length > 0 && aiKeys.length === 0;
        const allKeysClosed = aiKeys.length > 0 && keys.length === 0;
        const quotaProviders = quotaResult.status === 'fulfilled' ? array(quotaResult.value?.providers) : [];
        let currentModel = runtime.libraryCurrentModel || null;
        if (!currentModel) {
          try { currentModel = (await api('/api/user/current-model'))?.currentModel || null; runtime.libraryCurrentModel = currentModel; }
          catch (_) { currentModel = null; }
        }
        const previousKeyId = runtime.libraryKeyId;
        const previousKeyValid = previousKeyId && keys.some(key => String(key.id) === String(previousKeyId));
        const keyId = previousKeyValid
          ? previousKeyId
          : (currentModel ? (keys.find(key => String(key.current_model_id) === String(currentModel.id))?.id ?? keys[0]?.id) : keys[0]?.id);
        runtime.libraryKeyId = keyId;
        const selectedProvider = runtime.libraryProvider || null;
        const canSaveLibraryOrder = !selectedProvider && !runtime.librarySearch && (!runtime.libraryTag || runtime.libraryTag === 'all') && (!runtime.librarySeries || runtime.librarySeries === 'all') && (!runtime.libraryTest || runtime.libraryTest === 'all') && (!runtime.librarySort || runtime.librarySort === 'default');
        const noLibraryFilters = !runtime.librarySearch && (!runtime.libraryTag || runtime.libraryTag === 'all') && (!runtime.librarySeries || runtime.librarySeries === 'all') && (!runtime.libraryTest || runtime.libraryTest === 'all') && (!runtime.librarySort || runtime.librarySort === 'default');
        const globalSearch = !selectedProvider && Boolean(runtime.librarySearch || (runtime.libraryTag && runtime.libraryTag !== 'all') || (runtime.librarySeries && runtime.librarySeries !== 'all') || (runtime.libraryTest && runtime.libraryTest !== 'all') || (runtime.librarySort && runtime.librarySort === 'default' ? false : runtime.librarySort));

        const cachedAssigned = keyId && runtime.libraryCache?.assignedByKey?.[String(keyId)];
        const assignedPromise = !keyId
          ? Promise.resolve(null)
          : cachedAssigned
            ? Promise.resolve(cachedAssigned)
            : api(`/api/user/api-keys/${encodeURIComponent(keyId)}/models`).then(res => {
                if (runtime.libraryCache) runtime.libraryCache.assignedByKey[String(keyId)] = res;
                return res;
              });
        const searchPromise = globalSearch
          ? api('/api/user/model-library/search', { query: {
              page: runtime.libraryPage || 1, limit: 30, q: runtime.librarySearch || '', provider: 'all',
              tag: runtime.libraryTag || 'all', include_hidden: showHidden ? '1' : '',
              series: runtime.librarySeries || 'all', test: runtime.libraryTest || 'all', sort: runtime.librarySort || 'default',
            } })
          : selectedProvider
            ? api(`/api/user/team/${encodeURIComponent(selectedProvider.team_id)}/provider/${encodeURIComponent(selectedProvider.provider_id)}/models`, { query: {
                page: runtime.libraryPage || 1, limit: 30, search: runtime.librarySearch || '', include_hidden: showHidden ? '1' : '',
                series: runtime.librarySeries || 'all', test: runtime.libraryTest || 'all', sort: runtime.librarySort || 'default',
              } })
            : Promise.resolve(null);

        const [assignedSettled, searchSettled] = await Promise.allSettled([assignedPromise, searchPromise]);
        const assignedData = assignedSettled.status === 'fulfilled' && assignedSettled.value ? assignedSettled.value : {};
        const assignedIds = new Set(array(assignedData.queue).map(item => String(item.model_id || item.id)));
        if (searchSettled.status === 'rejected') throw searchSettled.reason;
        const searchData = searchSettled.value;
        const searchedModels = searchData ? array(searchData.models || searchData.items) : [];
        const modelOrderTotal = Number(searchData?.pagination?.total ?? searchData?.total ?? searchedModels.length);
        const canReorderModels = Boolean(selectedProvider && noLibraryFilters && searchedModels.length === modelOrderTotal);

        const selectedKey = keys.find(key => String(key.id) === String(keyId));
        const uptimeIds = [...new Set([
          selectedKey?.current_model_id,
          ...stars.slice(0, 20).map(item => item.model_id || item.id),
          ...searchedModels.map(item => item.model_id || item.id),
        ].filter(Boolean).map(String))];
        let uptimeMap = runtime.libraryCache?.uptimeMap || {};
        const missingUptimeIds = uptimeIds.filter(id => !uptimeMap[id]);
        if (missingUptimeIds.length) {
          const [uptimeResult] = await Promise.allSettled([
            api('/api/user/models/uptime', { query: { ids: missingUptimeIds.slice(0, 50).join(','), days: 1 } }),
          ]);
          if (uptimeResult?.status === 'fulfilled' && uptimeResult.value?.items) {
            uptimeMap = { ...uptimeMap, ...uptimeResult.value.items };
            if (runtime.libraryCache) runtime.libraryCache.uptimeMap = uptimeMap;
          }
        }

        const shortError = (value, max = 72) => { const normalized = String(value || '').replace(/\s+/g, ' ').trim(); return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized; };
        const formatLatency = value => Number(value) >= 1000 ? `平均 ${(Number(value) / 1000).toFixed(1)} 秒` : Number(value) > 0 ? `平均 ${Math.round(Number(value))} 毫秒` : '';

        const openModelMenu = async (item, ctx) => {
          const id = String(item.model_id || item.id);
          const name = item.alias || item.name || id;
          const isBound = (selectedKey && String(selectedKey.current_model_id) === id) || assignedIds.has(id);
          const choice = await ctx.choose(`模型 · ${name}`, [
            ...(isBound ? [{ label: '移除当前 Key 的模型绑定', value: 'unbind' }] : []),
            { label: isBound ? '✓ 已绑定到当前 Key（重新绑定）' : '绑定到当前 Key', value: 'bind' },
            ...(canReorderModels ? [{ label: '上移排序', value: 'move-up' }, { label: '下移排序', value: 'move-down' }] : []),
            { label: item.is_starred ? '取消星标' : '星标此模型', value: 'star' },
            { label: item.is_hidden ? '取消隐藏' : '隐藏此模型', value: 'hide' },
            { label: '测试模型（真实请求，可能扣费）', value: 'test' },
            { label: '查看 24h 调用状态', value: 'uptime' },
            { label: '查看详情', value: 'detail' },
            { label: '模型归因（网页）', value: 'trace' },
            ...(item.created_by != null ? [
              { label: '编辑所属模型（前往我的上游）', value: 'owner-edit' },
              { label: '发布模型到默认 Team', value: 'owner-publish' },
              { label: '删除所属模型', value: 'owner-delete' },
            ] : []),
          ], { description: `${item.team_name || `团队 ${item.team_id}`} · ${item.provider_name || item.provider}${item.provider_enabled === false ? ' · 供应商已禁用' : ''}` });
          if (!choice) return;
          if (choice === 'move-up' || choice === 'move-down') {
            if (!canReorderModels) { await ctx.show('暂不支持排序', '请先清除搜索、系列、测试与排序筛选，并确保模型目录未分页。'); return; }
            const index = searchedModels.findIndex(model => String(model.model_id || model.id) === id);
            const direction = choice === 'move-up' ? -1 : 1;
            if (index < 0 || index + direction < 0 || index + direction >= searchedModels.length) { ctx.notify('已到边界，无法移动。'); return; }
            const orderedIds = searchedModels.map(model => String(model.model_id || model.id));
            const [moved] = orderedIds.splice(index, 1);
            orderedIds.splice(index + direction, 0, moved);
            await api('/api/user/model-library/order', { method: 'PUT', body: { scope: 'model', teamId: selectedProvider.team_id, providerId: selectedProvider.provider_id, orderedIds } });
            runtime.libraryCache = null;
            ctx.notify('模型顺序已保存。');
            await ctx.refresh();
            return;
          }
          if (choice === 'detail') {
            const details = [
              `名称：${name}`, `内部模型编号：${item.model_id || item.id}`, `上游模型 ID：${item.upstream_model_id || item.name || id}`,
              `供应商：${item.provider_name || item.provider || '未知'}`, `模型系列：${item.series || '无'}`,
              `输入价格：${item.input_price_per_1k_tokens ?? '—'} 人民币/千Token`, `输出价格：${item.output_price_per_1k_tokens ?? '—'} 人民币/千Token`,
              `计费倍率：${modelMultiplierLabel(item.model_multiplier)}`, `当前 Key：${isBound ? '已绑定' : '未绑定'}${item.is_hidden ? ' · 已隐藏' : ''}`,
              `测试状态：${item.test_ok === true ? `通过 · 响应时间 ${item.test_latency_ms || 0} 毫秒` : item.test_ok === false ? '测试失败' : '尚未测试'}`,
              item.test_error && `测试失败原因：${shortError(item.test_error, 500)}`, item.description && `模型说明：${item.description}`,
            ].filter(Boolean).join('\n');
            await ctx.show(`模型详情 · ${name}`, details);
            return;
          }
          if (choice === 'uptime') {
            const detail = await api(`/api/user/models/${encodeURIComponent(id)}/uptime`, { query: { days: 1 } });
            const bar = uptimeSpans(detail, 48).map(span => span.text).join('');
            const lines = [
              `模型：${name}`,
              `近 24 小时可用率：${detail.uptime_pct == null ? '暂无数据' : `${Number(detail.uptime_pct).toFixed(2)}%`} (${detail.label || 'No data'})`,
              `时间线：${bar}`,
              `成功请求：${detail.total_success ?? 0} · 失败请求：${detail.total_fail ?? 0}`,
            ];
            await ctx.show(`24h 调用状态 · ${name}`, lines.join('\n'));
            return;
          }
          if (choice === 'test') {
            if (!await ctx.confirm('确认测试模型', `将向 ${item.provider_name || item.provider || '该供应商'} 的 ${name} 发送一条真实测试请求，并按照正常用量扣除积分。继续？`)) return;
            const result = await api(`/api/user/models/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} });
            const summary = result.ok
              ? [`测试通过：${result.model || name}`, `响应时间：${result.latency_ms == null ? '未知' : `${Math.round(Number(result.latency_ms))} 毫秒`}`, result.tokens_per_second != null && `输出速度：${Number(result.tokens_per_second).toFixed(2)} Token/秒`, result.total_tokens != null && `Token 用量：${result.total_tokens}`]
              : [`测试失败：${result.model || name}`, `原因：${result.error || '未知错误'}`];
            await ctx.show('模型测试结果', summary.filter(Boolean).join('\n'));
            runtime.libraryCache = null;
            await ctx.refresh();
            return;
          }
          if (choice === 'trace') {
            const url = `${runtime.client.baseUrl}/console#modelLibrary`;
            const opened = require('../../lib/context').openBrowser(url);
            await ctx.show('模型归因（网页）', opened
              ? `已在浏览器打开模型库，请在 ${name} 的“模型归因”面板中发起指纹检测。`
              : `模型归因需要在网页端操作，请打开：\n${url}\n在 ${name} 的“模型归因”面板中发起检测。`);
            return;
          }
          if (choice === 'owner-edit') {
            await ctx.navigate('my-upstream');
            ctx.notify('请在「我的上游 · 模型」中编辑该模型。');
            return;
          }
          if (choice === 'owner-publish') {
            if (!await ctx.confirm('发布模型到默认 Team', `发布「${name}」后，模型会进入默认 Team，你将失去对此模型的管理权限。确定发布？`)) return;
            await api(`/api/user/models/${encodeURIComponent(id)}/publish`, { method: 'POST', body: {} });
            runtime.libraryCache = null;
            ctx.notify('模型已发布到默认 Team。');
            await ctx.refresh();
            return;
          }
          if (choice === 'owner-delete') {
            if (!await ctx.confirm('删除所属模型', `确定删除「${name}」？删除会同步清除关联团队和 API Key 模型授权，且不可恢复。`)) return;
            await api(`/api/user/models/${encodeURIComponent(id)}`, { method: 'DELETE' });
            runtime.libraryCache = null;
            ctx.notify('模型已删除。');
            await ctx.refresh();
            return;
          }
          if (choice === 'star') {
            const starred = item.is_starred !== true;
            await api('/api/user/model-library/star', { method: 'PUT', body: { teamId: item.team_id, providerId: item.provider, modelId: id, starred } });
            runtime.libraryCache = null;
            ctx.notify(starred ? `已星标：${name}` : `已取消星标：${name}`);
            await ctx.refresh();
            return;
          }
          if (choice === 'hide') {
            const hidden = item.is_hidden !== true;
            await api('/api/user/model-library/hidden', { method: 'PUT', body: { scope: 'model', teamId: item.team_id, providerId: item.provider, modelId: id, hidden } });
            runtime.libraryCache = null;
            ctx.notify(hidden ? `已隐藏：${name}` : `已取消隐藏：${name}`);
            await ctx.refresh();
            return;
          }
          if (choice === 'bind') {
            if (!keyId) { await ctx.show('模型绑定', '没有可用的 API Key，请先创建具备模型网关权限的 Key。'); return; }
            if (item.provider_enabled === false) { await ctx.show('供应商已禁用', '该模型所属供应商当前已禁用，无法绑定。'); return; }
            await api(`/api/user/api-keys/${encodeURIComponent(keyId)}/models`, { method: 'PUT', body: { modelId: id } });
            runtime.libraryCache = null;
            ctx.notify(`已绑定：${name}`);
            await ctx.refresh();
          }
          if (choice === 'unbind') {
            if (!keyId) return;
            if (!await ctx.confirm('移除当前 Key 的模型绑定', `清除当前 API Key 的默认模型队列？清除后请求将回退到默认路由。`)) return;
            await api(`/api/user/api-keys/${encodeURIComponent(keyId)}/models`, { method: 'PUT', body: { modelIds: [] } });
            runtime.libraryCache = null;
            ctx.notify('已移除当前 Key 的模型绑定。');
            await ctx.refresh();
          }
        };

        const fmtPrice = value => {
          if (value === undefined || value === null || value === '') return '—';
          const num = Number(value);
          return Number.isFinite(num) ? String(parseFloat(num.toFixed(6))) : String(value);
        };
        const buildModelCard = item => {
          const id = String(item.model_id || item.id);
          const name = item.alias || item.name || id;
          const assigned = assignedIds.has(id);
          const tps = item.test_tokens_per_second != null ? ` · ${Number(item.test_tokens_per_second).toFixed(1)} t/s` : '';
          const testSpan = item.test_ok === true
            ? { text: `测试通过 ✓ ${item.test_latency_ms || 0}ms${tps}`, fg: 'sage', bold: true }
            : item.test_ok === false
              ? { text: `测试失败 ✗${item.test_error ? ` · ${shortError(item.test_error, 24)}` : ''}`, fg: 'danger', bold: true }
              : { text: '尚未测试 ○', fg: 'mute' };
          const tagText = array(item.tags).map(tag => tag.name).filter(Boolean).join(' · ');
          const badgeSpans = [
            testSpan,
            ...(item.series ? [{ text: `  [${item.series}]`, fg: 'dim' }] : []),
            { text: `  ${modelMultiplierValue(item.model_multiplier)}`, fg: 'amber' },
            ...(item.is_hidden ? [{ text: '  [已隐藏]', fg: 'amber' }] : []),
          ];
          const detailText = [
            display(`${item.team_name || `团队 ${item.team_id}`} · ${item.provider_name || item.provider || '未知供应商'}`, `系列：${item.series || '—'} · 倍率：${modelMultiplierLabel(item.model_multiplier)}`),
            `输入价：${item.input_price_per_1k_tokens ?? '—'} · 输出价：${item.output_price_per_1k_tokens ?? '—'} 人民币/千Token`,
            item.test_ok === true ? `测试通过 · ${item.test_latency_ms || 0} 毫秒` : item.test_ok === false ? `测试失败 · ${shortError(item.test_error)}` : '尚未测试',
            `标签：${tagText || '—'}`,
            item.description ? `说明：${shortError(item.description, 42)}` : '',
          ].filter(Boolean).join('\n');
          return {
            label: name,
            value: assigned ? '已加入当前 Key' : '未加入当前 Key',
            detail: detailText,
            borderFg: assigned ? 'sage' : item.test_ok === false ? 'danger' : item.is_starred ? 'amber' : 'line',
            titleSpans: [
              { text: name, fg: assigned ? 'sage' : 'rose', bold: true },
              { text: item.is_starred ? '  ★' : '', fg: 'amber', bold: true },
              ...(assigned ? [{ text: '  ✓ 已绑定', fg: 'sage', bold: true }] : []),
            ],
            lines: [
              ...(selectedProvider ? [] : [{ spans: [{ text: `${item.team_name || `团队 ${item.team_id}`} · ${item.provider_name || item.provider || '未知供应商'}`, fg: 'dim' }] }]),
              { spans: badgeSpans },
              { spans: [{ text: `输入价：${fmtPrice(item.input_price_per_1k_tokens)} · 输出：${fmtPrice(item.output_price_per_1k_tokens)} /1K`, fg: 'fg' }] },
              { spans: [{ text: '24h ', fg: 'dim' }, ...uptimeSpans(uptimeMap[id], 18)] },
              ...(tagText || item.description ? [{ spans: [{ text: [tagText && `标签：${tagText}`, item.description && shortError(item.description, 32)].filter(Boolean).join(' · '), fg: 'mute' }] }] : []),
            ],
            run: ctx => openModelMenu(item, ctx),
          };
        };

        const providerEntries = [];
        for (const team of teams) for (const provider of array(team.providers)) {
          if (provider.is_hidden && !showHidden) continue;
          const matchSearch = !runtime.librarySearch || [provider.provider_name, provider.provider_id, provider.provider_notes].some(value => String(value || '').toLowerCase().includes(runtime.librarySearch.toLowerCase()));
          const matchTag = !runtime.libraryTag || runtime.libraryTag === 'all' || array(provider.tags).some(tag => String(tag.id) === String(runtime.libraryTag));
          if (!matchSearch || !matchTag) continue;
          providerEntries.push({ team, provider });
        }
        const providerCards = providerEntries.map(({ team, provider }) => {
          const isExpanded = selectedProvider && String(selectedProvider.team_id) === String(team.team_id) && String(selectedProvider.provider_id) === String(provider.provider_id);
          const tested = Number(provider.test_summary?.tested || 0);
          const success = Number(provider.test_summary?.success || 0);
          const testFg = tested === 0 ? 'mute' : success === tested ? 'sage' : success > 0 ? 'amber' : 'danger';
          const tagNames = array(provider.tags).map(tag => `[${tag.name}]`).join(' ');
          return {
            label: provider.provider_name || provider.provider_id,
            value: `${provider.visible_model_count || 0}/${provider.model_count || 0}`,
            detail: display(team.team_name, `${success}/${tested} 项测试通过`, formatLatency(provider.test_summary?.avg_latency_ms), provider.is_hidden ? '已隐藏' : ''),
            active: isExpanded,
            borderFg: provider.provider_enabled === false ? 'danger' : isExpanded ? 'rose' : 'line',
            titleSpans: [
              { text: isExpanded ? '▾ ' : '▸ ', fg: isExpanded ? 'rose' : 'dim', bold: true },
              { text: provider.provider_name || provider.provider_id, fg: isExpanded ? 'rose' : 'fg', bold: true },
              { text: `  ${provider.visible_model_count || 0}/${provider.model_count || 0}`, fg: 'dim' },
            ],
            lines: [
              { spans: [
                { text: `${team.team_name || '团队'}`, fg: 'dim' },
                ...(team.is_personal ? [{ text: ' · 个人', fg: 'sage' }] : []),
                ...(provider.provider_enabled === false ? [{ text: ' · 已禁用', fg: 'danger' }] : []),
                ...(provider.is_hidden ? [{ text: ' · 已隐藏', fg: 'amber' }] : []),
              ] },
              { spans: [
                { text: tested ? `✓ ${success}/${tested} 通过` : '○ 未测试', fg: testFg, bold: tested > 0 },
                ...(provider.test_summary?.avg_latency_ms ? [{ text: ` · ${formatLatency(provider.test_summary.avg_latency_ms)}`, fg: 'mute' }] : []),
              ] },
              ...(tagNames ? [{ spans: [{ text: tagNames, fg: 'rose' }] }] : []),
            ],
            run: async ctx => {
              runtime.libraryProvider = { team_id: team.team_id, provider_id: provider.provider_id, provider_name: provider.provider_name };
              runtime.libraryPage = 1;
              await ctx.refresh();
            },
          };
        });

        const periodLabel = period => ({ current_period: '当前周期', five_hour: '5 小时窗口', seven_day: '7 天窗口', daily: '每日', weekly: '每周', monthly: '每月', primary: '主要额度窗口', secondary: '次要额度窗口' })[period] || String(period || '额度周期').replace(/_/g, ' ');
        const resetText = value => { if (!value) return ''; const timestamp = new Date(value).getTime(); if (!Number.isFinite(timestamp)) return `重置时间 ${value}`; const minutes = Math.max(0, Math.floor((timestamp - Date.now()) / 60000)); if (!minutes) return '即将重置'; const days = Math.floor(minutes / 1440); const hours = Math.floor(minutes % 1440 / 60); const remainder = minutes % 60; return days ? `${days}天${hours}小时后重置` : hours ? `${hours}小时${remainder}分后重置` : `${Math.max(1, remainder)}分后重置`; };
        const quotaCards = quotaProviders.map(provider => {
          const quota = provider.latest_valid_quota || provider.last_valid_quota || provider.latest_valid?.quota || provider.quota || {};
          const periods = array(quota.periods);
          const currentPercent = quota.currentPercent ?? periods.find(period => period.key === 'current_period')?.percent;
          const total = quota.total ?? provider.aggregated?.total;
          const remaining = quota.remaining ?? provider.aggregated?.remaining;
          const providerKeys = array(provider.keys).filter(key => key && (key.ok || key.error || key.quota));
          const isFailed = Boolean(provider.error || ['failed', 'error'].includes(provider.status));
          const state = isFailed ? (quota.total != null ? '查询失败(缓存)' : '查询失败') : provider.status === 'stale' ? '已过期' : provider.status === 'partial' ? '部分成功' : '正常';
          const stateFg = isFailed ? 'danger' : provider.status === 'stale' || provider.status === 'partial' ? 'amber' : 'sage';
          const progressText = percent => { const value = Math.max(0, Math.min(100, Number(percent) || 0)); const filled = Math.round(value / 100 * 20); return `[${'█'.repeat(filled)}${'░'.repeat(20 - filled)}] ${Math.round(value)}%`; };
          const detailLines = [
            quota.planName && `方案：${quota.planName}`,
            ...periods.map(period => `${periodLabel(period.key || period.label)}：${period.percent == null ? '使用率未知' : progressText(period.percent)}${resetText(period.resetsAt) ? ` · ${resetText(period.resetsAt)}` : ''}`),
            !periods.length && (currentPercent != null ? `当前额度：${progressText(currentPercent)}` : `剩余额度：${remaining ?? '未知'} / ${total ?? '未知'}`),
            quota.credits && `Credits：${quota.credits.unlimited ? '无限' : quota.credits.balance ?? '0'}${quota.rateLimitResetCredits?.available_count != null ? ` · 可手动重置 ${quota.rateLimitResetCredits.available_count} 次` : ''}`,
            ...providerKeys.map((key, index) => { const keyQuota = key.quota || {}; const keyPercent = keyQuota.currentPercent ?? (Number(keyQuota.total) > 0 && keyQuota.used != null ? Number(keyQuota.used) / Number(keyQuota.total) * 100 : null); const keyState = !key.ok ? (key.quota ? '最近查询失败，显示上次有效值' : key.error || '查询失败') : ''; return `${key.label || key.masked_key || `Key ${index + 1}`}：${keyPercent == null ? keyQuota.total != null ? `剩余 ${keyQuota.remaining ?? '未知'} / ${keyQuota.total}` : '额度未知' : progressText(keyPercent)}${keyState ? ` · ${keyState}` : ''}`; }),
            state,
            provider.last_valid_at && `最后有效观测：${formatTime(provider.last_valid_at)}`,
          ].filter(Boolean);
          const cardLines = [];
          if (periods.length) {
            for (const period of periods.slice(0, 3)) {
              const pName = periodLabel(period.key || period.label);
              const reset = resetText(period.resetsAt);
              cardLines.push({ spans: [
                { text: `${pName} `, fg: 'fg' },
                ...(period.percent == null ? [{ text: '未知', fg: 'mute' }] : progressSpans(period.percent, 10)),
                ...(reset ? [{ text: ` · ${reset}`, fg: 'mute' }] : []),
              ] });
            }
          } else if (currentPercent != null) {
            cardLines.push({ spans: [{ text: '额度 ', fg: 'fg' }, ...progressSpans(currentPercent, 12)] });
          } else {
            cardLines.push({ spans: [{ text: `剩余：${remaining ?? '未知'} / ${total ?? '未知'}`, fg: 'fg' }] });
          }
          if (quota.credits) {
            cardLines.push({ spans: [{ text: `Credits：${quota.credits.unlimited ? '无限' : quota.credits.balance ?? '0'}`, fg: 'amber' }] });
          }
          if (provider.last_valid_at) {
            cardLines.push({ spans: [{ text: `观测：${formatTime(provider.last_valid_at)}`, fg: 'mute' }] });
          }
          return {
            label: provider.name || '未知供应商',
            value: state,
            borderFg: isFailed ? 'danger' : provider.status === 'stale' ? 'amber' : 'line',
            titleSpans: [
              { text: isFailed ? '✗ ' : provider.status === 'stale' ? '○ ' : '● ', fg: stateFg, bold: true },
              { text: provider.name || '未知供应商', fg: 'fg', bold: true },
              ...(quota.planName ? [{ text: ` · ${quota.planName}`, fg: 'dim' }] : []),
              ...(isFailed || provider.status === 'stale' || provider.status === 'partial' ? [{ text: ` [${state}]`, fg: stateFg, bold: true }] : []),
            ],
            lines: cardLines,
            run: async ctx => await ctx.show(`供应商额度 · ${provider.name || '未知'}`, detailLines.join('\n')),
          };
        });

        const modelCards = searchedModels.map(buildModelCard);
        const starredCards = stars.slice(0, 20).map(buildModelCard);
        const hiddenItems = teams.flatMap(team => array(team.providers)).reduce((count, provider) => count + Number(provider.is_hidden === true) + Number(provider.hidden_model_count || 0), 0);
        const providerVisibilityAction = {
          label: '隐藏 / 显示供应商',
          run: async ctx => {
            const entries = teams.flatMap(team => array(team.providers).map(provider => ({ team, provider })));
            if (!entries.length) { await ctx.show('供应商隐藏', '当前没有可管理的供应商。'); return; }
            const picked = await ctx.choose('选择供应商', entries.map(({ team, provider }) => ({
              label: `${team.team_name || `团队 ${team.team_id}`} · ${provider.provider_name || provider.provider_id}${provider.is_hidden ? '（已隐藏）' : ''}`,
              value: `${team.team_id}::${provider.provider_id}`,
            })), { description: '隐藏后该供应商及其全部模型将从模型库中消失；开启“显示隐藏”后可在此恢复。' });
            if (picked === null) return;
            const entry = entries.find(({ team, provider }) => `${team.team_id}::${provider.provider_id}` === String(picked));
            if (!entry) return;
            const { team, provider } = entry;
            const hidden = provider.is_hidden !== true;
            await api('/api/user/model-library/hidden', { method: 'PUT', body: { scope: 'provider', teamId: team.team_id, providerId: provider.provider_id, hidden } });
            runtime.libraryCache = null;
            if (hidden && selectedProvider && String(selectedProvider.team_id) === String(team.team_id) && String(selectedProvider.provider_id) === String(provider.provider_id)) runtime.libraryProvider = null;
            ctx.notify(hidden ? `已隐藏供应商：${provider.provider_name || provider.provider_id}` : `已取消隐藏：${provider.provider_name || provider.provider_id}`);
            await ctx.refresh();
          },
        };
        const harnessLabels = { claude_code: 'Claude Code', codex: 'Codex', grok: 'Grok', opencode: 'OpenCode', qwen_code: 'Qwen Code', hermes: 'Hermes', openclaw: 'OpenClaw', deepseek_harness: 'DeepSeek Harness' };
        const libraryStatus = `Key：${selectedKey?.name || selectedKey?.key_prefix || '未选择'} · 当前模型：${selectedKey?.current_model_name || selectedKey?.current_model_id || '未选择'}${showHidden ? ' · 含隐藏项' : ''}${runtime.librarySearch ? ` · 搜索：${runtime.librarySearch}` : ''}${runtime.librarySeries && runtime.librarySeries !== 'all' ? ` · 系列：${runtime.librarySeries}` : ''}${runtime.libraryTest && runtime.libraryTest !== 'all' ? ` · 测试：${runtime.libraryTest}` : ''}`;

        const boundModelId = selectedKey?.current_model_id ? String(selectedKey.current_model_id) : '';
        const boundModelName = selectedKey?.current_model_name || selectedKey?.current_model_id || '';
        const boundProviderName = selectedKey?.current_model_provider_name || '';
        const keySwitchAction = {
          label: '切换 API Key',
          run: async ctx => {
            if (!keys.length) { await ctx.show('选择 API Key', '当前账户还没有 API Key。'); return; }
            const choice = await ctx.choose('选择 API Key', keys.map(key => ({ label: `${key.name || key.key_prefix || key.id} · ${key.current_model_name || key.current_model_id || '未绑定模型'} · 默认队列 ${array(key.model_queue).length} 个${array(key.harness_models).length ? ` · Harness 专属 ${array(key.harness_models).length} 个` : ''}`, value: key.id })));
            if (choice !== null) { runtime.libraryKeyId = choice; await ctx.refresh(); }
          },
        };
        const bindingRows = [
          {
            label: `当前 Key：${selectedKey?.name || selectedKey?.key_prefix || (keyId ? `Key ${keyId}` : '未选择')}`,
            detail: `${boundProviderName ? `供应商：${boundProviderName}` : '供应商：未选择'} · 当前模型：${boundModelName || '未选择'}`,
            hideDetail: true,
            spans: [
              { text: 'Key: ', fg: 'dim' },
              { text: `[ ${selectedKey?.name || selectedKey?.key_prefix || (keyId ? `Key ${keyId}` : '未选择')} ⌄ ]`, fg: 'rose', bg: 'raised', bold: true },
              { text: '  ──►  ', fg: 'line' },
              { text: '供应商: ', fg: 'dim' },
              { text: boundProviderName ? `[ ${boundProviderName} ]` : '未选择', fg: boundProviderName ? 'fg' : 'mute', bold: Boolean(boundProviderName) },
              { text: '  ──►  ', fg: 'line' },
              { text: '模型: ', fg: 'dim' },
              { text: boundModelName ? `★ ${boundModelName}` : '未选择 · 点击下方模型卡片即可绑定', fg: boundModelName ? 'sage' : 'mute', bold: Boolean(boundModelName) },
            ],
            run: keys.length ? keySwitchAction.run : undefined,
          },
          ...(boundModelId ? [{
            label: '24h 在线率',
            hideDetail: true,
            spans: [
              { text: '24h 在线率: ', fg: 'dim' },
              ...uptimeSpans(uptimeMap[boundModelId], 36),
            ],
          }] : []),
          {
            label: `默认模型队列：${array(assignedData.queue).length} 个`,
            detail: array(assignedData.queue).length ? array(assignedData.queue).map((item, index) => `${index + 1}. ${item.name || item.model_id || '未知模型'}`).join(' · ') : '未设置模型队列',
            hideDetail: true,
            hidden: array(assignedData.queue).length === 0,
            spans: [
              { text: `默认队列 (${array(assignedData.queue).length}): `, fg: 'dim' },
              { text: array(assignedData.queue).map((item, index) => `${index + 1}. ${item.name || item.model_id || '未知模型'}`).join(' · '), fg: 'fg' },
            ],
          },
          ...array(selectedKey?.harness_models).map(item => ({
            label: `${harnessLabels[item.harness] || item.harness || '未知客户端'} 专属模型`,
            detail: `${item.name || item.model_id || '未指定'}${item.provider_name ? ` · ${item.provider_name}` : ''}`,
            hideDetail: true,
            spans: [
              { text: `[${harnessLabels[item.harness] || item.harness || '未知客户端'}] `, fg: 'amber', bold: true },
              { text: `→ ${item.name || item.model_id || '未指定'}${item.provider_name ? ` · ${item.provider_name}` : ''}`, fg: 'fg' },
            ],
          })),
          ...array(selectedKey?.request_model_bindings).map(item => ({
            label: `请求名映射：${item.request_model_name || '未命名'}${item.harness ? ` · ${harnessLabels[item.harness] || item.harness}` : ''}`,
            detail: `${item.name || item.model_id || '未指定'}${item.provider_name ? ` · ${item.provider_name}` : ''}`,
            hideDetail: true,
            spans: [
              { text: `映射 [${item.request_model_name || '未命名'}${item.harness ? ` · ${harnessLabels[item.harness] || item.harness}` : ''}] `, fg: 'rose' },
              { text: `→ ${item.name || item.model_id || '未指定'}${item.provider_name ? ` · ${item.provider_name}` : ''}`, fg: 'fg' },
            ],
          })),
        ];

        const keySelectAction = { label: '选择 API Key', active: false, run: keySwitchAction.run };
        const routeParamsAction = {
          label: '路由参数',
          disabled: !keyId,
          run: async ctx => {
            if (!keyId) { await ctx.show('路由参数', '请先选择 API Key。'); return; }
            const data = await api(`/api/user/api-keys/${encodeURIComponent(keyId)}/route-parameters`);
            const models = array(data?.models);
            if (!models.length) { await ctx.show('路由参数', '请先为当前 API Key 绑定模型。'); return; }
            const modelChoice = models.length === 1
              ? models[0]
              : await ctx.choose('选择配置路由参数的模型', models.map((m, idx) => ({ label: m.provider_name ? `${m.name || m.id} · ${m.provider_name}` : (m.name || m.id), value: idx })))
                .then(idx => (idx === null ? null : models[idx]));
            if (!modelChoice) return;
            const modeLabels = { inherit: '沿用现有行为', passthrough: '透传客户端值', fixed: '指定值' };
            const fieldDefs = [['effort', '推理强度'], ['fast', '加速模式']];
            const settings = {};
            for (const [field, label] of fieldDefs) {
              const values = array(modelChoice.options?.[field]);
              const cur = modelChoice.settings?.[field] || { mode: 'inherit' };
              const modeOptions = [
                { label: `${cur.mode === 'inherit' ? '✓ ' : ''}${modeLabels.inherit}`, value: 'inherit' },
                { label: `${cur.mode === 'passthrough' ? '✓ ' : ''}${modeLabels.passthrough}`, value: 'passthrough' },
                ...(values.length ? values.map(v => ({ label: `${cur.mode === 'fixed' && cur.value === v ? '✓ ' : ''}指定值：${v === 'standard' ? '标准' : v === 'fast' ? '快速' : v}`, value: `fixed:${v}` })) : []),
              ];
              const picked = await ctx.choose(`${label} · ${modelChoice.name || modelChoice.id}`, modeOptions);
              if (picked === null) return;
              settings[field] = String(picked).startsWith('fixed:')
                ? { mode: 'fixed', value: String(picked).slice(6) }
                : { mode: picked };
            }
            await api(`/api/user/api-keys/${encodeURIComponent(keyId)}/route-parameters`, {
              method: 'PUT',
              body: { modelId: modelChoice.id, settings },
            });
            runtime.libraryCache = null;
            ctx.notify(`已保存「${modelChoice.name || modelChoice.id}」的路由参数。`);
            await ctx.refresh();
          },
        };
        const harnessAction = {
          label: 'Harness 专属模型',
          disabled: !keyId,
          run: async ctx => {
            if (!keyId) { await ctx.show('Harness 专属模型', '请先选择 API Key。'); return; }
            const data = await api(`/api/user/api-keys/${encodeURIComponent(keyId)}/harness-models`);
            const current = array(data?.harness_models);
            const harnesses = array(data?.available_harnesses);
            const choice = await ctx.choose('Harness 专属模型', [
              ...current.map(item => ({ label: `清除 ${item.label || harnessLabels[item.harness] || item.harness} → ${item.name || item.model_id}`, value: `clear:${item.harness}` })),
              ...harnesses.map(item => ({ label: `设置 ${item.label || harnessLabels[item.id] || item.id} 专属模型`, value: `set:${item.id}` })),
            ], { description: current.length ? current.map(item => `${item.label || item.harness} → ${item.name || item.model_id}${item.provider_name ? ` · ${item.provider_name}` : ''}`).join('\n') : '尚未绑定 Harness 专属模型。' });
            if (!choice) return;
            if (String(choice).startsWith('clear:')) {
              await api(`/api/user/api-keys/${encodeURIComponent(keyId)}/harness-models`, { method: 'PUT', body: { harness: String(choice).slice(6), modelId: null } });
              runtime.libraryCache = null;
              ctx.notify('Harness 专属模型已清除。');
              await ctx.refresh();
              return;
            }
            const harness = String(choice).slice(4);
            const modelData = await api(`/api/user/api-keys/${encodeURIComponent(keyId)}/request-model-bindings`);
            const models = array(modelData?.models);
            if (!models.length) { await ctx.show('没有可用模型', '当前账号没有可作为映射目标的模型。'); return; }
            const modelId = await ctx.choose(`选择 ${harnessLabels[harness] || harness} 专属模型`, models.map(model => ({ label: `${model.alias || model.name || model.id}${model.upstream_model_id ? ` · ${model.upstream_model_id}` : ''}`, value: model.id })));
            if (!modelId) return;
            await api(`/api/user/api-keys/${encodeURIComponent(keyId)}/harness-models`, { method: 'PUT', body: { harness, modelId } });
            runtime.libraryCache = null;
            ctx.notify('Harness 专属模型已保存。');
            await ctx.refresh();
          },
        };
        const requestMappingAction = {
          label: '请求名映射',
          disabled: !keyId,
          run: async ctx => {
            if (!keyId) { await ctx.show('请求名映射', '请先选择 API Key。'); return; }
            const data = await api(`/api/user/api-keys/${encodeURIComponent(keyId)}/request-model-bindings`);
            const bindings = array(data?.bindings);
            const models = array(data?.models);
            const harnesses = array(data?.available_harnesses);
            const choice = await ctx.choose('请求名映射', [
              { label: '新增映射规则', value: 'add' },
              ...bindings.map((item, index) => ({ label: `删除：${item.request_model_name}${item.harness ? ` · ${harnessLabels[item.harness] || item.harness}` : ' · 所有 Harness'} → ${item.name || item.model_id}`, value: `del:${index}` })),
            ], { description: bindings.length ? bindings.map(item => `${item.request_model_name}${item.harness ? `（${item.harness}）` : '（所有 Harness）'} → ${item.name || item.model_id}`).join('\n') : '还没有规则。' });
            if (!choice) return;
            const next = bindings.map(item => ({ requestModelName: item.request_model_name, harness: item.harness || null, modelId: item.model_id }));
            if (choice === 'add') {
              if (!models.length) { await ctx.show('没有可用模型', '当前账号没有可作为映射目标的模型。'); return; }
              const values = await ctx.form('新增请求名映射', [
                { name: 'request_model_name', label: '客户端请求的模型名' },
                { name: 'harness', label: '适用 Harness（留空表示所有）', options: [{ label: '所有 Harness', value: '' }, ...harnesses.map(item => ({ label: item.label || harnessLabels[item.id] || item.id, value: item.id }))] },
              ]);
              if (!values || !String(values.request_model_name || '').trim()) return;
              const modelId = await ctx.choose('选择目标模型', models.map(model => ({ label: `${model.alias || model.name || model.id}${model.upstream_model_id ? ` · ${model.upstream_model_id}` : ''}`, value: model.id })));
              if (!modelId) return;
              next.push({ requestModelName: String(values.request_model_name).trim(), harness: String(values.harness || '').trim() || null, modelId });
            } else {
              next.splice(Number(String(choice).slice(4)), 1);
            }
            await api(`/api/user/api-keys/${encodeURIComponent(keyId)}/request-model-bindings`, { method: 'PUT', body: { bindings: next } });
            runtime.libraryCache = null;
            ctx.notify('请求名映射已保存。');
            await ctx.refresh();
          },
        };
        const keySwitchChips = keys.length
          ? [
              ...keys.slice(0, 5).map(key => ({
                label: `${String(key.id) === String(keyId) ? '● ' : '○ '}${key.name || key.key_prefix || key.id}`,
                active: String(key.id) === String(keyId),
                run: async ctx => { runtime.libraryKeyId = key.id; await ctx.refresh(); },
              })),
              ...(keys.length > 5 ? [{ label: `展开余下 ${keys.length - 5} 个 Key`, run: keySwitchAction.run }] : []),
              keySelectAction,
              routeParamsAction,
              harnessAction,
              requestMappingAction,
            ]
          : [{ label: noAiKeys ? '没有具备模型网关权限的 API Key' : allKeysClosed ? '模型网关 Key 均已停用' : '暂无可用 API Key（请前往 API Key 页创建）', disabled: true }, keySelectAction, harnessAction, requestMappingAction];
        const quotaRefreshAction = { label: '↻ 刷新额度', run: async ctx => { runtime.libraryCache = null; const result = await api('/api/user/providers/quota/refresh', { method: 'POST' }); ctx.notify(`已刷新 ${array(result.providers).length} 个供应商额度。`); await ctx.refresh(); } };
        const hasAdvancedFilters = Boolean(
          runtime.libraryMoreFilters
          || (runtime.librarySeries && runtime.librarySeries !== 'all')
          || (runtime.libraryTest && runtime.libraryTest !== 'all')
          || (runtime.libraryTag && runtime.libraryTag !== 'all')
          || (runtime.librarySort && runtime.librarySort !== 'default')
          || showHidden
        );
        const filterControls = [
          ...(providerEntries.length ? [{ label: '选择供应商展开模型', active: Boolean(selectedProvider), run: async ctx => { const choice = await ctx.choose('选择团队供应商', [...providerEntries.map(({ team, provider }, index) => ({ label: `${team.team_name} · ${provider.provider_name} · ${provider.visible_model_count || 0}/${provider.model_count || 0} 个模型`, value: index })), ...(selectedProvider ? [{ label: '全部供应商（清除选择）', value: -1 }] : [])]); if (choice === null) return; if (choice === -1) { runtime.libraryProvider = null; } else { const entry = providerEntries[choice]; runtime.libraryProvider = { team_id: entry.team.team_id, provider_id: entry.provider.provider_id, provider_name: entry.provider.provider_name }; } runtime.libraryPage = 1; await ctx.refresh(); } }] : []),
          { label: runtime.librarySearch ? `🔍 ${runtime.librarySearch}` : '🔍 搜索模型、供应商、Team...', toolbar: true, active: Boolean(runtime.librarySearch), run: async ctx => { runtime.librarySearch = String(await ctx.ask('搜索模型、供应商、Team 或上游 ID', { defaultValue: runtime.librarySearch || '' }) || '').trim(); runtime.libraryPage = 1; await ctx.refresh(); } },
          { label: hasAdvancedFilters ? '⚙ 收起筛选' : '⚙ 更多筛选', active: Boolean(runtime.libraryMoreFilters), run: async ctx => { runtime.libraryMoreFilters = !runtime.libraryMoreFilters; await ctx.refresh(); } },
          ...(providerEntries.length > 1 ? [{ label: '调整供应商顺序', run: async ctx => {
            if (!noLibraryFilters) { await ctx.show('暂不能调整顺序', '请先清除搜索、系列、测试与排序筛选。'); return; }
            const picked = await ctx.choose('选择要移动的供应商', providerEntries.map(({ team, provider }) => ({ label: `${team.team_name} · ${provider.provider_name}${provider.is_hidden ? '（已隐藏）' : ''}`, value: `${team.team_id}::${provider.provider_id}` })));
            if (!picked) return;
            const [teamKey, providerKey] = String(picked).split('::');
            const team = teams.find(item => String(item.team_id) === teamKey);
            const list = array(team?.providers);
            const index = list.findIndex(item => String(item.provider_id) === providerKey);
            if (index < 0) return;
            const directionValue = await ctx.choose(`移动 ${list[index]?.provider_name || providerKey}`, [{ label: '上移', value: '-1' }, { label: '下移', value: '1' }]);
            if (!directionValue) return;
            const target = index + Number(directionValue);
            if (target < 0 || target >= list.length) { ctx.notify('已到边界，无法移动。'); return; }
            const orderedIds = list.map(item => String(item.provider_id));
            const [moved] = orderedIds.splice(index, 1);
            orderedIds.splice(target, 0, moved);
            await api('/api/user/model-library/order', { method: 'PUT', body: { scope: 'provider', teamId: team.team_id, orderedIds } });
            runtime.libraryCache = null;
            ctx.notify('供应商顺序已保存。');
            await ctx.refresh();
          } }] : []),
          { label: '我的上游', run: ctx => ctx.navigate('my-upstream') },
          { label: '批量测试模型', run: async ctx => {
            const scope = await ctx.choose('批量测试范围', [
              ...(selectedProvider ? [{ label: `当前供应商（${selectedProvider.provider_name}）`, value: 'provider' }] : []),
              { label: '当前筛选的全部模型', value: 'filtered' },
            ]);
            if (!scope) return;
            const ids = [];
            for (let testPage = 1; ; testPage++) {
              const data = await api('/api/user/model-library/search', { query: {
                page: testPage, limit: 200, q: runtime.librarySearch || '',
                provider: scope === 'provider' ? selectedProvider.provider_id : 'all',
                tag: runtime.libraryTag || 'all', series: runtime.librarySeries || 'all', test: runtime.libraryTest || 'all',
                include_hidden: showHidden ? '1' : '', sort: 'default',
              } });
              const pageItems = array(data.models || data.items);
              ids.push(...pageItems.map(model => model.model_id || model.id));
              const total = Number(data.pagination?.total ?? data.total ?? ids.length);
              if (!pageItems.length || ids.length >= total || pageItems.length < 200) break;
            }
            const modelIds = [...new Set(ids.filter(Boolean))];
            if (!modelIds.length) { await ctx.show('没有可测试的模型', '当前范围没有模型。'); return; }
            if (!await ctx.confirm('批量测试模型', `将对 ${modelIds.length} 个模型发起真实测试请求，并按正常用量扣除积分。继续？`)) return;
            ctx.notify(`正在测试 ${modelIds.length} 个模型…`);
            const result = await api('/api/user/models/test-batch', { method: 'POST', body: { modelIds } });
            const results = array(result.results);
            const passed = results.filter(item => item.ok).length;
            const failures = results.filter(item => !item.ok).slice(0, 5);
            await ctx.show('批量测试结果', `共 ${results.length} 个 · 通过 ${passed} 个 · 失败 ${results.length - passed} 个${failures.length ? `\n${failures.map(item => `失败：${item.modelId || item.id || '未知'} · ${String(item.error || '未知错误').replace(/\s+/g, ' ').slice(0, 160)}`).join('\n')}` : ''}`);
            runtime.libraryCache = null;
            await ctx.refresh();
          } },
          { label: '+ 添加供应商', run: async ctx => {
            let directory = [];
            try { directory = await api('/api/user/providers/lookup-index'); } catch (_) {}
            const selected = await ctx.choose('选择供应商类型', [{ label: '手动填写自定义供应商', value: '__custom__' }, ...array(directory).map(item => ({ label: `${item.name} · ${item.base_url}`, value: item.id }))]);
            if (selected === null) return;
            const preset = array(directory).find(item => item.id === selected);
            const values = await ctx.form(preset ? `添加供应商 · ${preset.name}` : '添加自定义供应商', [
              { name: 'name', label: '供应商名称', value: preset?.name || '' },
              { name: 'base_url', label: 'Base URL', value: preset?.base_url || '' },
              { name: 'format', label: 'API 格式', value: String(selected).includes('anthropic') ? 'anthropic' : 'openai', options: [{ value: 'openai', label: 'OpenAI 兼容格式' }, { value: 'anthropic', label: 'Anthropic Messages 格式' }, { value: 'responses', label: 'OpenAI Responses 格式' }, { value: 'gemini', label: 'Gemini 格式' }] },
              { name: 'api_key', label: 'API Key（可选）', secret: true },
              { name: 'models_url', label: '模型列表 URL（可选）' },
              { name: 'notes', label: '备注（可选）' },
            ], { submitLabel: '保存' });
            if (!values || !String(values.name || '').trim() || !String(values.base_url || '').trim()) return;
            await api('/api/user/providers', { method: 'POST', body: values });
            runtime.libraryCache = null;
            ctx.notify(`供应商「${values.name}」已添加。`);
            await ctx.refresh();
          } },
          ...(hasAdvancedFilters ? [
            { label: `系列：${runtime.librarySeries && runtime.librarySeries !== 'all' ? runtime.librarySeries : '全部'}`, active: Boolean(runtime.librarySeries && runtime.librarySeries !== 'all'), run: async ctx => { const value = await ctx.choose('模型系列', [{ label: '全部系列', value: 'all' }, ...array(library.available_series).map(series => ({ label: series, value: series }))]); if (value !== null) { runtime.librarySeries = value; runtime.libraryPage = 1; await ctx.refresh(); } } },
            { label: `测试：${runtime.libraryTest && runtime.libraryTest !== 'all' ? ({ pass: '通过', fail: '失败', untested: '未测试' }[runtime.libraryTest] || runtime.libraryTest) : '全部'}`, active: Boolean(runtime.libraryTest && runtime.libraryTest !== 'all'), run: async ctx => { const value = await ctx.choose('测试状态', [{ label: '全部', value: 'all' }, { label: '测试通过', value: 'pass' }, { label: '测试失败', value: 'fail' }, { label: '未测试', value: 'untested' }]); if (value !== null) { runtime.libraryTest = value; runtime.libraryPage = 1; await ctx.refresh(); } } },
            { label: `标签：${tags.find(tag => String(tag.id) === String(runtime.libraryTag))?.name || '全部'}`, active: Boolean(runtime.libraryTag && runtime.libraryTag !== 'all'), run: async ctx => { const value = await ctx.choose('供应商标签', [{ label: '全部标签', value: 'all' }, ...tags.map(tag => ({ label: tag.name, value: String(tag.id) }))]); if (value !== null) { runtime.libraryTag = value; runtime.libraryPage = 1; await ctx.refresh(); } } },
            { label: `排序：${runtime.librarySort && runtime.librarySort !== 'default' ? runtime.librarySort : '默认'}`, active: Boolean(runtime.librarySort && runtime.librarySort !== 'default'), run: async ctx => { const value = await ctx.choose('模型排序', [{ label: '默认', value: 'default' }, { label: '价格升序', value: 'price_asc' }, { label: '价格降序', value: 'price_desc' }, { label: '名称升序', value: 'name_asc' }, { label: '名称降序', value: 'name_desc' }, { label: '测试延迟升序', value: 'test_latency_asc' }, { label: '测试延迟降序', value: 'test_latency_desc' }, { label: '测试速度降序', value: 'test_tps_desc' }]); if (value !== null) { runtime.librarySort = value; runtime.libraryPage = 1; await ctx.refresh(); } } },
            { label: showHidden ? '隐藏已显示' : '显示隐藏', toolbar: true, active: showHidden, run: async ctx => { runtime.libraryShowHidden = !showHidden; runtime.libraryPage = 1; await ctx.refresh(); } },
            ...(showHidden && hiddenItems > 0 ? [{ label: '恢复全部隐藏', toolbar: true, run: async ctx => { if (!await ctx.confirm('恢复所有已隐藏项目', `清除 ${hiddenItems} 个供应商/模型的隐藏状态并恢复显示？`)) return; await api('/api/user/model-library/hidden', { method: 'DELETE', query: { scope: 'all' } }); runtime.libraryCache = null; runtime.libraryShowHidden = false; runtime.libraryPage = 1; runtime.libraryProvider = null; ctx.notify('已恢复显示所有隐藏供应商和模型。'); await ctx.refresh(); } }] : []),
            ...(canSaveLibraryOrder ? [{ label: '保存测试排序', toolbar: true, run: async ctx => { const sort = await ctx.choose('选择全库模型排序', [
              { label: '测试通过优先 · 响应时间由快到慢', value: 'test_latency_asc' }, { label: '测试通过优先 · 响应时间由慢到快', value: 'test_latency_desc' }, { label: '测试通过优先 · 输出速度由高到低', value: 'test_tps_desc' },
            ], { description: '按测试结果更新全库模型自定义顺序。' }); if (!sort) return; if (!await ctx.confirm('确认保存全库排序', '将重写所有团队、供应商和模型的自定义顺序。')) return; const result = await api('/api/user/model-library/order/by-test', { method: 'PUT', body: { sort } }); runtime.libraryCache = null; ctx.notify(`排序已保存：${result.teams || 0} 个团队、${result.providers || 0} 个供应商、${result.models || 0} 个模型。`); await ctx.refresh(); } }] : []),
            ...(canSaveLibraryOrder ? [{ label: '重置排序', toolbar: true, run: async ctx => { if (!await ctx.confirm('重置全库排序', '清除全部团队、供应商和模型的自定义排序，恢复默认顺序？')) return; await api('/api/user/model-library/order', { method: 'DELETE' }); runtime.libraryCache = null; ctx.notify('已重置全库排序。'); await ctx.refresh(); } }] : []),
            { label: '重置筛选', run: async ctx => { runtime.librarySearch = ''; runtime.libraryTag = 'all'; runtime.librarySeries = 'all'; runtime.libraryTest = 'all'; runtime.librarySort = 'default'; runtime.libraryProvider = null; runtime.libraryPage = 1; await ctx.refresh(); } },
          ] : []),
        ];
        const modelDirSection = (selectedProvider || globalSearch) ? [{
          title: `${globalSearch ? '全库搜索' : selectedProvider.provider_name} · 模型目录`,
          cardColumns: 2,
          description: `${globalSearch && runtime.librarySearch ? `${runtime.librarySearch} · ` : ''}${searchData.pagination?.page || runtime.libraryPage || 1}/${searchData.pagination?.total_pages || 1} 页 · 共 ${searchData.pagination?.total ?? searchData.total ?? searchedModels.length} 个模型`,
          cards: modelCards.length ? modelCards : undefined,
          rows: modelCards.length ? [] : [{ label: '没有符合筛选条件的模型。' }],
          actionLayout: 'chips',
          actions: [
            { label: '上一页', disabled: searchData?.pagination ? !searchData.pagination.has_prev : (runtime.libraryPage || 1) <= 1, run: async ctx => { runtime.libraryPage = Math.max(1, (runtime.libraryPage || 1) - 1); await ctx.refresh(); } },
            { label: '下一页', disabled: searchData?.pagination ? !searchData.pagination.has_next : searchedModels.length < 30, run: async ctx => { runtime.libraryPage = (runtime.libraryPage || 1) + 1; await ctx.refresh(); } },
            ...(selectedProvider && !globalSearch ? [{ label: '收起', run: async ctx => { runtime.libraryProvider = null; await ctx.refresh(); } }] : []),
          ],
        }] : [];
        const sections = [
          { title: '当前 Key 绑定', rows: bindingRows, actionLayout: 'chips', actionsAfterRows: true, actions: keySwitchChips },
          ...(quotaProviders.length ? [{ title: '供应商额度', cardColumns: 3, fixedCardColumns: true, cards: quotaCards, actionLayout: 'chips', actions: [quotaRefreshAction] }] : quotaResult.status === 'rejected' ? [{ title: '供应商额度', rows: [{ label: `额度缓存暂不可用：${quotaResult.reason.message || '请求失败'}` }], actionLayout: 'chips', actions: [quotaRefreshAction] }] : []),
          { title: '搜索与筛选', toolbar: true, actionLayout: 'chips', actions: filterControls },
          ...(globalSearch ? modelDirSection : []),
          ...(stars.length ? [{ title: '已收藏模型', cardColumns: 2, cards: starredCards }] : []),
          { title: '供应商', cards: providerCards, toolbar: true, actionLayout: 'chips', actions: [providerVisibilityAction], rows: providerCards.length ? [] : [{ label: libraryResult.status === 'rejected' ? libraryResult.reason.message : '暂无可用供应商。' }] },
          ...(!globalSearch ? modelDirSection : []),
          ...(libraryResult.status === 'rejected' ? [{ title: '加载失败', rows: [{ label: libraryResult.reason.message || '模型目录不可用' }] }] : []),
        ];
        return { sections, status: libraryStatus, actions: [
          { label: '跟踪报告', run: async ctx => {
            const [unviewedSettled, allSettled] = await Promise.allSettled([
              api('/api/user/trace-sessions', { query: { unviewed: 1 } }),
              api('/api/user/trace-sessions'),
            ]);
            const allReports = array(allSettled.status === 'fulfilled' ? allSettled.value : []);
            const unviewed = array(unviewedSettled.status === 'fulfilled' ? unviewedSettled.value : []);
            if (!allReports.length) { await ctx.show('跟踪报告', '暂无已完成的跟踪报告。'); return; }
            const unviewedIds = new Set(unviewed.map(report => String(report.public_id)));
            const summaryText = report => {
              const summary = report.summary || {};
              return `${Number(summary.requests || 0)} 项请求 · 成功 ${Number(summary.succeeded || 0)} · 失败 ${Number(summary.failed || 0)} · ${Number(summary.tokens || 0).toLocaleString()} tokens`;
            };
            const publicId = await ctx.choose('跟踪报告', allReports.map(report => ({
              label: `${unviewedIds.has(String(report.public_id)) ? '● ' : ''}${report.public_id} · ${report.api_key_name || '已删除 Key'} · ${summaryText(report)} · ${formatTime(report.started_at)}`,
              value: String(report.public_id),
            })), { description: `未查看 ${unviewed.length} 份 · 共 ${allReports.length} 份；打开报告后会标记为已查看。` });
            if (!publicId) return;
            const detail = await api(`/api/user/trace-sessions/${encodeURIComponent(publicId)}`);
            const session = detail.session || allReports.find(report => String(report.public_id) === String(publicId)) || {};
            const events = array(detail.events);
            const summary = session.summary || {};
            const lines = [
              `报告：${session.public_id || publicId}`,
              `API Key：${session.api_key_name || '已删除 Key'}`,
              `开始时间：${formatTime(session.started_at)}${session.completed_at ? ` · 完成：${formatTime(session.completed_at)}` : ''}`,
              `请求：${Number(summary.requests ?? events.length)} 项 · 成功 ${Number(summary.succeeded || 0)} · 失败 ${Number(summary.failed || 0)} · ${Number(summary.tokens || 0).toLocaleString()} tokens`,
              events.length ? '事件：' : '暂无事件。',
              ...events.slice(0, 20).map(event => {
                const semantics = event.semantics ? (typeof event.semantics === 'string' ? event.semantics : JSON.stringify(event.semantics)) : '';
                const model = event.response_model || event.resolved_model || event.requested_model || event.model_id || '—';
                return `${formatTime(event.created_at)} · ${event.request_type || '请求'}${semantics ? ` · ${semantics}` : ''} · ${model} · ${event.ok === false ? `失败${event.http_status ? ` (${event.http_status})` : ''}` : '成功'} · ${Number(event.tokens_used || 0).toLocaleString()} tokens · ${event.latency_ms != null ? `${Math.round(Number(event.latency_ms))} ms` : '—'}`;
              }),
              events.length > 20 ? `…另有 ${events.length - 20} 条事件未展开` : '',
            ].filter(Boolean);
            await ctx.show(`跟踪报告 · ${session.public_id || publicId}`, lines.join('\n'));
            const formatChoice = await ctx.choose('导出跟踪报告', [
              { label: '导出 JSON', value: 'json' },
              { label: '导出 CSV', value: 'csv' },
              { label: '不导出', value: '' },
            ], { description: '报告导出包含完整请求与响应内容，请妥善保管。' });
            if (formatChoice) await saveTraceReportExport(ctx, api, publicId, formatChoice);
          } },
        ] };
      },
    });
