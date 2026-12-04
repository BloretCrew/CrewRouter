'use strict';
const { text, formatTime, array, clientSourceLabel, itemsOf, display } = require('./shared');
module.exports = (runtime, adminOnly) => ({
      id: 'prompts', label: '提示词', description: '历史提示词与注入提示词。',
      async load(api) {
        const page = runtime.promptPage || 1;
        const search = runtime.promptSearch || '';
        const source = runtime.promptSource || '';
        const sort = runtime.promptSort || 'count';
        const [history, injected] = await Promise.allSettled([
          api('/api/user/custom-instructions', { query: { page, pageSize: 20, search, source, sort } }),
          api('/api/user/inject-prompts'),
        ]);
        const historyData = history.status === 'fulfilled' ? history.value : {};
        const promptItems = array(historyData.items);
        const injectedItems = injected.status === 'fulfilled' ? itemsOf(injected.value) : [];
        const historyPage = Number(historyData.page || page);
        const historyPageSize = Number(historyData.pageSize || historyData.page_size || 20);
        const historyTotal = Number(historyData.total || 0);
        const historyPages = Math.max(1, Math.ceil(historyTotal / historyPageSize));
        const injectedRows = injectedItems.map(item => {
          const enabled = item.enabled !== false;
          const scopeText = item.bound_key_ids?.length ? `绑定 ${item.bound_key_ids.length} 个 API Key` : '全局生效';
          const previewText = item.content ? String(item.content).replace(/\s+/g, ' ').slice(0, 60) : '（空内容）';
          const runInjected = async ctx => {
            const choice = await ctx.choose(`注入提示词 · ${item.name || item.id}`, [{ label: '查看详情', value: 'detail' }, { label: '编辑名称和内容', value: 'edit' }, { label: item.enabled === false ? '启用条目' : '停用条目', value: 'toggle' }, { label: '绑定 Key', value: 'keys' }, { label: '删除条目', value: 'delete' }]);
            if (choice === 'detail') { const keys = array(item.bound_keys); const details = [
              `名称：${item.name || '未命名'}`, `状态：${item.enabled === false ? '已停用' : '已启用'}`,
              `生效范围：${keys.length ? `绑定到 ${keys.length} 个 Key` : '全局（当前用户的所有 Key）'}`,
              `字符数：${String(item.content || '').length}`, `创建时间：${formatTime(item.created_at)}`, `最近更新时间：${formatTime(item.updated_at)}`,
              keys.length ? `绑定的 API Key：${keys.map(key => `${key.name || '未命名'}${key.key_prefix ? ` (${key.key_prefix}••••)` : ''}`).join('、')}` : '', '', '注入内容：', String(item.content || '（内容为空）'),
            ].filter(Boolean).join('\n'); await ctx.show(`注入提示词 · ${item.name || item.id}`, details); }
            if (choice === 'edit') { const values = await ctx.form('编辑注入提示词', [{ name: 'name', label: '名称', value: item.name || '' }, { name: 'content', label: '内容（UTF-8 不超过 32KB）', value: item.content || '' }]); if (!values) return; const name = String(values.name || '').trim(); const content = String(values.content || ''); if (!name || !content.trim()) { await ctx.show('内容无效', '名称和内容均不能为空。'); return; } if (Buffer.byteLength(content, 'utf8') > 32 * 1024) { await ctx.show('内容超出限制', '注入提示词内容不能超过 32KB（UTF-8 字节）。'); return; } if (!await ctx.confirm('保存注入提示词', `名称：${name}\n内容：${content.length} 字符\n现有 Key 绑定保持不变。`)) return; await api(`/api/user/inject-prompts/${item.id}`, { method: 'PUT', body: { name, content } }); ctx.notify('注入提示词已更新。'); await ctx.refresh(); }
            if (choice === 'toggle') { const nextEnabled = item.enabled === false; if (!await ctx.confirm(nextEnabled ? '启用提示词条目' : '停用提示词条目', `${item.name}\n${nextEnabled ? '此内容将加入匹配 API Key 的系统提示词。' : '此内容将不再注入转发请求。'}`)) return; await api(`/api/user/inject-prompts/${item.id}/toggle`, { method: 'PUT', body: { enabled: nextEnabled } }); ctx.notify(`提示词条目已${nextEnabled ? '启用' : '停用'}。`); await ctx.refresh(); }
            if (choice === 'keys') { const keys = itemsOf(await api('/api/user/inject-prompts/my-keys')); const current = array(item.bound_key_ids).map(Number); const input = await ctx.ask('绑定的 Key ID（逗号分隔；留空表示全局生效）', { defaultValue: current.join(','), description: keys.map(key => `${key.id}: ${key.name}${key.key_prefix ? ` (${key.key_prefix})` : ''}`).join(' · ') || '暂无 API Key' }); if (input === null) return; const ids = String(input).split(',').map(value => value.trim()).filter(Boolean).map(Number).filter(id => Number.isInteger(id) && id > 0); if (!ids.length && !await ctx.confirm('设为全局生效', '空 Key 列表意味着该注入提示词对所有 API Key 生效，确认继续？')) return; if (!await ctx.confirm('保存 Key 绑定', `${item.name}\nKey ID：${ids.join(', ') || '全局生效'}`)) return; await api(`/api/user/inject-prompts/${item.id}/keys`, { method: 'PUT', body: { keyIds: ids } }); ctx.notify('提示词 Key 绑定已更新。'); await ctx.refresh(); }
            if (choice === 'delete') { if (!await ctx.confirm('删除提示词条目', `删除「${item.name}」？匹配请求将不再注入此内容。`)) return; await api(`/api/user/inject-prompts/${item.id}`, { method: 'DELETE' }); ctx.notify('提示词条目已删除。'); await ctx.refresh(); }
          };
          return {
            label: display(item.name, enabled ? '启用' : '停用', item.bound_key_ids?.length ? `绑定 ${item.bound_key_ids.length} 个 API Key` : '对所有 API Key 生效'),
            detail: display(item.content && `${String(item.content).length} 字符`, item.content && String(item.content).replace(/\s+/g, ' ').slice(0, 100)),
            card: {
              label: item.name || `条目 ${item.id}`,
              borderFg: enabled ? 'sage' : 'line',
              titleSpans: [
                { text: enabled ? '● ' : '○ ', fg: enabled ? 'sage' : 'danger' },
                { text: item.name || '未命名', fg: enabled ? 'fg' : 'dim', bold: true },
                { text: enabled ? '  已启用' : '  已停用', fg: enabled ? 'sage' : 'danger' },
              ],
              lines: [
                { spans: [
                  { text: scopeText, fg: 'amber' },
                  { text: ` · ${String(item.content || '').length} 字符`, fg: 'dim' },
                ] },
                { spans: [
                  { text: previewText, fg: 'mute' },
                  { text: '  [ Enter 管理 ]', fg: 'rose' },
                ] },
              ],
              run: runInjected,
            },
            run: runInjected,
          };
        });
        const historyRows = promptItems.map(item => ({
          label: display(item.file, clientSourceLabel(item.source), `${item.chars || 0} 字符`, `${item.occurrence_count || 0} 次`),
          detail: display(item.preview && `预览：${item.preview}`, item.truncated ? '内容已截断存储' : '', `首次 ${formatTime(item.first_seen)}`, `最近 ${formatTime(item.last_seen)}`),
          hideDetail: false,
          cellColors: {
            file: 'fg',
            source: 'rose',
            chars: 'amber',
            count: 'sage',
            first_seen: 'dim',
            last_seen: 'dim',
          },
          cells: {
            file: item.file || '未知文件',
            source: clientSourceLabel(item.source),
            chars: `${Number(item.chars || 0).toLocaleString()} 字`,
            count: `${Number(item.occurrence_count || 0).toLocaleString()} 次`,
            first_seen: formatTime(item.first_seen),
            last_seen: formatTime(item.last_seen),
          },
          run: async ctx => { const detail = await api(`/api/user/custom-instructions/${encodeURIComponent(item.fingerprint)}`); const sourceFn = clientSourceLabel; const lines = [`文件名：${detail.file || '未知文件'}`, `客户端：${sourceFn(detail.source)}`, `字符数：${Number(detail.chars || 0).toLocaleString()}${detail.truncated ? '（内容已截断存储）' : ''}`, `出现次数：${Number(detail.occurrence_count || 0).toLocaleString()} 次`, `注入位置：${array(detail.positions).join('、') || '未提供'}`, `首次出现：${detail.first_seen ? formatTime(detail.first_seen) : '未知'}`, `最近出现：${detail.last_seen ? formatTime(detail.last_seen) : '未知'}`, '', '提示词完整内容：', String(detail.content || '（没有可显示的内容）'), '', `最近引用记录（${array(detail.recent_refs).length} 条）：`, ...array(detail.recent_refs).map(ref => `记录 ${ref.record_id ?? '未知'} · ${formatTime(ref.created_at)} · ${ref.model_id || '未知模型'} · ${sourceFn(ref.request_source)}`)]; await ctx.show(`提示词 · ${detail.file || '未知文件'}`, lines.join('\n')); },
        }));
        return { sections: [
          {
            title: '注入提示词',
            toolbarBeforeCards: true,
            hideRows: true,
            cardPickTitle: '选择注入提示词',
            description: '启用的条目会追加到匹配 API Key 的 system 提示词末尾。',
            cards: injectedRows.length ? injectedRows.map(row => row.card) : [{ label: injected.status === 'rejected' ? '读取失败' : '暂无注入提示词', detail: injected.status === 'rejected' ? injected.reason.message : '点击上方「新建注入条目」添加。', borderFg: 'line' }],
            rows: injectedRows.length ? injectedRows : [{ label: injected.status === 'rejected' ? injected.reason.message : '暂无注入提示词。' }],
            actionLayout: 'chips',
            actions: [
              { label: '新建注入条目', run: async ctx => { const values = await ctx.form('新建注入提示词', [{ name: 'name', label: '名称（最多 200 字符）' }, { name: 'content', label: '内容（UTF-8 不超过 32KB）' }], { description: '创建后默认停用；可在条目操作中启用并设置 Key 范围。' }); if (!values) return; const name = String(values.name || '').trim(); const content = String(values.content || ''); if (!name || [...name].length > 200 || !content.trim()) { await ctx.show('内容无效', '名称需为 1–200 个字符，且内容不能为空。'); return; } if (Buffer.byteLength(content, 'utf8') > 32 * 1024) { await ctx.show('内容超出限制', '提示词内容不能超过 32KB（UTF-8 字节）。'); return; } if (!await ctx.confirm('创建注入提示词', `名称：${name}\n内容：${content.length} 字符\n创建后默认停用，不会立即影响请求。`)) return; await api('/api/user/inject-prompts', { method: 'POST', body: { name, content } }); ctx.notify('注入提示词已创建。'); await ctx.refresh(); } },
            ],
          },
          {
            title: '提示词',
            toolbar: true,
            actionLayout: 'chips',
            tableMinWidth: 64,
            columns: [
              { key: 'file', label: '文件名', ratio: 0.32 },
              { key: 'source', label: '客户端', ratio: 0.18 },
              { key: 'chars', label: '字符数', ratio: 0.14 },
              { key: 'count', label: '出现次数', ratio: 0.14 },
              { key: 'first_seen', label: '首次出现', ratio: 0.18 },
              { key: 'last_seen', label: '最近出现', ratio: 0.18 },
            ],
            description: `历史收集到的自定义提示词文件；相同内容自动合并显示。第 ${historyPage}/${historyPages} 页 · 共 ${historyTotal} 条`,
            rows: historyRows.length ? historyRows : [{ label: history.status === 'rejected' ? history.reason.message : '暂无历史提示词。' }],
          },
        ], actions: [
          { label: '搜索历史提示词', toolbar: true, run: async ctx => { runtime.promptSearch = String(await ctx.ask('搜索文件名或内容', { defaultValue: runtime.promptSearch || '' }) || '').trim(); runtime.promptPage = 1; await ctx.refresh(); } },
          { label: '筛选客户端来源', toolbar: true, run: async ctx => { const value = await ctx.choose('客户端来源', [{ label: '全部客户端', value: '' }, ...[['claude_code', 'Claude Code'], ['codex', 'Codex'], ['opencode', 'OpenCode'], ['grok', 'Grok'], ['qwen_code', 'Qwen Code'], ['hermes', 'Hermes'], ['openclaw', 'OpenClaw'], ['deepseek_harness', 'DeepSeek Harness'], ['unknown', '未知/其他']].map(([id, name]) => ({ label: name, value: id }))]); if (value !== null) { runtime.promptSource = value; runtime.promptPage = 1; await ctx.refresh(); } } },
          ...[['count', '按出现次数排序'], ['last_seen', '按最近出现排序'], ['first_seen', '按首次出现排序']].map(([value, label]) => ({ label, toolbar: true, run: async ctx => { runtime.promptSort = value; runtime.promptPage = 1; await ctx.refresh(); } })),
          { label: '清除提示词筛选', toolbar: true, run: async ctx => { runtime.promptSearch = ''; runtime.promptSource = ''; runtime.promptSort = 'count'; runtime.promptPage = 1; await ctx.refresh(); } },
          { label: '上一页', toolbar: true, disabled: historyPage <= 1, run: async ctx => { runtime.promptPage = Math.max(1, historyPage - 1); await ctx.refresh(); } },
          { label: '下一页', toolbar: true, disabled: historyPage >= historyPages, run: async ctx => { runtime.promptPage = Math.min(historyPages, historyPage + 1); await ctx.refresh(); } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    });
