'use strict';
const { kpiCard, array, display, formatTime } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-plugins', label: '插件管理', description: '查看插件、启停、配置、数据、任务与重载。',
      async load(api) {
        const payload = await api('/api/admin/plugins');
        const plugins = array(payload && payload.plugins);
        const modeLabels = { 'trusted-in-process': '受信任进程内运行', 'isolated-task': 'Linux 隔离任务', 'isolated-hooks': 'Linux 隔离 Hooks', 'isolated-routes': 'Linux 隔离 Routes' };
        const permissionLabels = { storage: '私有数据存储', network: '访问外部网络', 'gateway:modify': '修改网关请求或响应', 'provider:register': '注册供应商适配', 'apikey:modify': '修改 API Key 行为', 'billing:modify': '修改计费逻辑', 'cron:register': '注册定时任务', 'pages:register': '添加页面与插槽', 'routes:register': '注册自有 API', 'themes:register': '注册主题', 'stats:record': '扩展统计维度', 'models:list': '修改模型列表', 'tasks:register': '注册持久化任务' };
        const riskyPermissions = ['gateway:modify', 'billing:modify', 'apikey:modify', 'provider:register', 'network', 'tasks:register'];
        const modeOf = plugin => {
          const raw = plugin.executionMode || plugin.execution_mode || '';
          if (raw.startsWith('isolated')) return { raw, label: modeLabels[raw] || raw, isolated: true, frontend: false };
          if (plugin.mainEntry) return { raw: 'trusted-in-process', label: modeLabels['trusted-in-process'], isolated: false, frontend: false };
          return { raw: 'frontend', label: '纯前端', isolated: false, frontend: true };
        };
        const search = String(runtime.adminPluginSearch || '').trim().toLowerCase();
        const sort = runtime.adminPluginSort || 'id';
        const filtered = plugins.filter(plugin => !search || [plugin.id, plugin.name, plugin.description, plugin.author]
          .some(value => String(value || '').toLowerCase().includes(search)));
        const sorted = [...filtered].sort((a, b) => sort === 'name'
          ? String(a.name || a.id).localeCompare(String(b.name || b.id))
          : sort === 'enabled' ? Number(Boolean(b.enabled)) - Number(Boolean(a.enabled))
            : String(a.id).localeCompare(String(b.id)));
        const pluginsWithErrors = plugins.filter(plugin => Number(plugin.errorCount || 0) > 0 || plugin.lastError).length;
        const enabledCount = plugins.filter(plugin => plugin.enabled).length;
        const disabledCount = plugins.filter(plugin => !plugin.enabled).length;
        const missingCount = plugins.filter(plugin => !plugin.onDisk).length;
        const stats = [
          kpiCard({ label: '插件总数', value: String(plugins.length), borderFg: 'rose', valueFg: 'rose' }),
          kpiCard({ label: '已启用', value: String(enabledCount), borderFg: 'sage', valueFg: 'sage' }),
          kpiCard({ label: '已禁用', value: String(disabledCount), borderFg: 'line', valueFg: 'mute' }),
          kpiCard({ label: '磁盘缺失', value: String(missingCount), borderFg: missingCount ? 'amber' : 'line', valueFg: missingCount ? 'amber' : 'mute' }),
          kpiCard({ label: '存在错误', value: String(pluginsWithErrors), borderFg: pluginsWithErrors ? 'danger' : 'line', valueFg: pluginsWithErrors ? 'danger' : 'sage' }),
        ];
        const rows = sorted.map(plugin => {
          const mode = modeOf(plugin);
          const capabilities = [
            array(plugin.pages).length && `${plugin.pages.length} 个页面`, array(plugin.slots).length && `${plugin.slots.length} 个页面插槽`,
            array(plugin.routes).length && `${plugin.routes.length} 个 API`, array(plugin.cron).length && `${plugin.cron.length} 个定时任务`,
            array(plugin.themes).length && `${plugin.themes.length} 个主题`, array(plugin.permissions).includes('tasks:register') && '持久化任务',
          ].filter(Boolean);
          const hasErrors = Number(plugin.errorCount || 0) > 0 || Boolean(plugin.lastError);
          const status = [plugin.enabled ? '已启用' : '已禁用', !plugin.onDisk && '磁盘缺失', plugin.loaded && '运行中', hasErrors && `错误 ${plugin.errorCount || 1}`, plugin.storeUpdateAvailable && `有更新 v${plugin.storeLatestVersion || '未知'}`].filter(Boolean);
          return { label: display(plugin.name || plugin.id, `v${plugin.version || '未知'}`, plugin.id, ...status), detail: display(plugin.author && `作者：${plugin.author}`, plugin.description, `能力：${capabilities.join('、') || '无能力注册'}`), run: async ctx => {
            const actions = [
              { label: '查看详情', value: 'detail' },
              { label: plugin.enabled ? '停用插件' : '启用插件', value: 'toggle' },
              { label: '重载代码', value: 'reload' },
              { label: '编辑配置（JSON）', value: 'config' },
              { label: '查看插件数据', value: 'data' },
              { label: '任务队列统计', value: 'tasks' },
              ...(hasErrors ? [{ label: '重置错误并重载', value: 'reset' }] : []),
              ...(plugin.storeUpdateAvailable && plugin.storeId ? [{ label: `从商店更新到 v${plugin.storeLatestVersion || '最新'}`, value: 'store' }] : []),
              ...(!plugin.enabled ? [{ label: '卸载插件', value: 'uninstall' }] : []),
            ];
            const choice = await ctx.choose(`插件 · ${plugin.name || plugin.id}`, actions, { description: `${mode.label}${plugin.enabled ? ' · 已启用' : ' · 已禁用'}` });
            if (choice === 'detail') {
              const permissions = array(plugin.permissions).map(permission => `• ${permissionLabels[permission] || permission}（${permission}）`);
              const routes = array(plugin.routes).map(route => `${String(route.method || 'GET').toUpperCase()} /api/plugins/${plugin.id}${route.path || '/'} · ${route.auth || 'user'} 身份验证`);
              const schedules = array(plugin.cron).map(job => `${job.expr || '未指定周期'} · ${job.handler || '未指定任务'}`);
              const themes = array(plugin.themes).map(theme => theme.name || theme.id || '未命名主题');
              const secrets = Object.keys(plugin.configSecrets || {}).filter(key => plugin.configSecrets[key] === true);
              const detail = [
                `插件：${plugin.name || plugin.id}`, `插件 ID：${plugin.id}`, `版本：${plugin.version || '未知'}`, `作者：${plugin.author || '未提供'}`,
                `状态：${plugin.enabled ? '已启用' : '已禁用'}${plugin.onDisk ? '' : ' · 磁盘缺失'}${plugin.loaded ? ' · 运行中' : ''}`, `执行方式：${mode.label}`, `说明：${plugin.description || '无'}`, `能力：${capabilities.join('、') || '无能力注册'}`,
                `权限声明：${permissions.length ? `\n${permissions.join('\n')}` : '无额外权限'}`,
                routes.length && `自有 API：\n${routes.join('\n')}`, schedules.length && `定时任务：\n${schedules.join('\n')}`,
                themes.length && `主题：${themes.join('、')}`, plugin.errorCount > 0 && `累计错误：${plugin.errorCount}`,
                plugin.lastError && `最近错误：${plugin.lastError}`, plugin.storeUpdateAvailable && `商店更新：${plugin.storeLatestVersion || '有新版本'}`,
                `配置项：${Object.keys(plugin.config || {}).length} 个${secrets.length ? ` · 敏感键 ${secrets.join('、')}（不回显）` : ''}`,
              ].filter(Boolean).join('\n');
              await ctx.show(`插件详情 · ${plugin.name || plugin.id}`, detail);
            }
            if (choice === 'toggle') {
              const enabled = !plugin.enabled;
              const requiresTrust = enabled && !mode.isolated && !mode.frontend
                && (plugin.mainEntry || array(plugin.permissions).some(permission => riskyPermissions.includes(permission)));
              if (!await ctx.confirm(enabled ? '启用插件' : '停用插件', `${plugin.name || plugin.id}\n${plugin.description || ''}${enabled && plugin.mainEntry ? '\n此插件包含后端代码。' : ''}`)) return;
              if (requiresTrust && !await ctx.confirm('确认进程内信任风险', `${plugin.name || plugin.id}\n该后端插件将在 CrewRouter 服务进程内执行；Node VM/权限声明不构成恶意代码隔离。请先审查源码，确认信任并启用？`)) return;
              await api(`/api/admin/plugins/${encodeURIComponent(plugin.id)}/toggle`, { method: 'POST', body: requiresTrust ? { trustInProcess: true } : {} });
              ctx.notify(`插件已${enabled ? '启用' : '停用'}。`);
              await ctx.refresh();
            }
            if (choice === 'reload') { if (!await ctx.confirm('重载插件代码', `重载 ${plugin.name || plugin.id}？运行中的任务可能受到影响。`)) return; await api(`/api/admin/plugins/${encodeURIComponent(plugin.id)}/reload`, { method: 'POST', body: {} }); ctx.notify('插件已重载。'); await ctx.refresh(); }
            if (choice === 'config') {
              const current = JSON.stringify(plugin.config || {}, null, 2);
              const values = await ctx.form('编辑插件配置', [{ name: 'config', label: '配置 JSON（必须是对象）', value: current }], { description: '保存会整体替换插件配置；敏感键留空时请保留原 JSON 中的占位值或删除后由服务端处理。' });
              if (!values) return;
              let config;
              try { config = JSON.parse(String(values.config || '{}')); } catch (error) { await ctx.show('配置 JSON 无效', error.message); return; }
              if (!config || typeof config !== 'object' || Array.isArray(config)) { await ctx.show('配置格式无效', '插件配置必须是 JSON 对象。'); return; }
              if (!await ctx.confirm('保存插件配置', `${plugin.name || plugin.id}\n配置键：${Object.keys(config).join('、') || '无'}`)) return;
              await api(`/api/admin/plugins/${encodeURIComponent(plugin.id)}/config`, { method: 'PUT', body: { config } });
              ctx.notify('插件配置已保存。'); await ctx.refresh();
            }
            if (choice === 'data') {
              const data = await api(`/api/admin/plugins/${encodeURIComponent(plugin.id)}/data`);
              const rows = array(data && data.keys);
              await ctx.show(`插件数据 · ${plugin.name || plugin.id}`, rows.length
                ? rows.map(item => `${item.key} = ${JSON.stringify(item.value)} · 更新 ${formatTime(item.updatedAt)}`).join('\n')
                : '暂无插件私有数据。');
              if (!rows.length) return;
              const picked = await ctx.choose('删除插件私有数据', [
                { label: '不删除，返回', value: '' },
                ...rows.map(item => ({ label: `删除键 ${item.key}`, value: item.key })),
              ], { description: '插件将在下次读取时看不到已删除的数据；此操作不可撤销。' });
              if (!picked) return;
              if (!await ctx.confirm('删除插件私有数据', `插件：${plugin.name || plugin.id}\n数据键：${picked}\n删除后不可恢复，且可能影响插件运行。`)) return;
              await api(`/api/admin/plugins/${encodeURIComponent(plugin.id)}/data/${encodeURIComponent(picked)}`, { method: 'DELETE' });
              ctx.notify(`插件数据键 ${picked} 已删除。`);
              await ctx.refresh();
            }
            if (choice === 'tasks') {
              const data = await api(`/api/admin/plugins/${encodeURIComponent(plugin.id)}/tasks`);
              const statsMap = data && data.stats || {};
              const lines = Object.entries(statsMap).map(([status, count]) => `${({ pending: '等待', running: '运行中', succeeded: '成功', failed: '失败', cancelled: '已取消' })[status] || status}：${count}`);
              await ctx.show(`任务队列 · ${plugin.name || plugin.id}`, `任务总数：${Number(data && data.total || 0)}${lines.length ? `\n${lines.join('\n')}` : '\n暂无任务记录。'}`);
            }
            if (choice === 'reset') {
              if (!await ctx.confirm('重置插件错误', `${plugin.name || plugin.id}\n将清空错误计数并重载插件，继续？`)) return;
              await api(`/api/admin/plugins/${encodeURIComponent(plugin.id)}/reset-errors`, { method: 'POST', body: {} });
              await api(`/api/admin/plugins/${encodeURIComponent(plugin.id)}/reload`, { method: 'POST', body: {} });
              ctx.notify('插件错误已重置并重载。'); await ctx.refresh();
            }
            if (choice === 'store') {
              if (!await ctx.confirm('从商店更新插件', `${plugin.name || plugin.id}\n将安装商店版本 v${plugin.storeLatestVersion || '最新'}，继续？`)) return;
              await api('/api/admin/plugins/install-from-store', { method: 'POST', body: { plugin: plugin.storeId, source: plugin.storeSource } });
              ctx.notify('插件已从商店更新。'); await ctx.refresh();
            }
            if (choice === 'uninstall') {
              if (!await ctx.confirm('卸载插件', `${plugin.name || plugin.id}\n插件目录和插件私有数据将被删除，此操作不可恢复。`)) return;
              await api(`/api/admin/plugins/${encodeURIComponent(plugin.id)}`, { method: 'DELETE' });
              ctx.notify('插件已卸载。'); await ctx.refresh();
            }
          } };
        });
        return { sections: [{ title: '插件管理', cardColumns: 5, fixedCardColumns: true, cards: stats, description: `${sorted.length}/${plugins.length} 个插件${search ? ` · 搜索“${runtime.adminPluginSearch}”` : ''} · 排序 ${({ id: '按 ID', name: '按显示名', enabled: '按启用状态' })[sort] || sort}`, tableMinWidth: 72, columns: [
          { key: 'name', label: '插件', ratio: 0.24 },
          { key: 'version', label: '版本', ratio: 0.1 },
          { key: 'status', label: '状态', ratio: 0.14 },
          { key: 'mode', label: '执行方式', ratio: 0.22 },
          { key: 'caps', label: '能力', ratio: 0.2 },
          { key: 'actions', label: '操作', ratio: 0.1 },
        ], rows: rows.length ? rows.map((row, idx) => {
          const plugin = sorted[idx];
          const mode = modeOf(plugin);
          const capabilities = [
            array(plugin.pages).length && `${plugin.pages.length} 页面`,
            array(plugin.slots).length && `${plugin.slots.length} 插槽`,
            array(plugin.routes).length && `${plugin.routes.length} API`,
            array(plugin.cron).length && `${plugin.cron.length} 任务`,
          ].filter(Boolean).join(' · ') || '基础';
          return {
            ...row,
            hideDetail: true,
            cellColors: { name: 'fg', version: 'dim', status: plugin.enabled ? 'sage' : 'mute', mode: 'dim', caps: 'rose', actions: 'rose' },
            cells: {
              name: plugin.name || plugin.id,
              version: `v${plugin.version || '—'}`,
              status: plugin.enabled ? '已启用' : '已禁用',
              mode: mode.label,
              caps: capabilities,
              actions: 'Enter',
            },
          };
        }) : [{ label: plugins.length && search ? '没有匹配的插件。' : '暂无插件。' }] }], actions: [
          { label: search ? `搜索：${runtime.adminPluginSearch}` : '搜索插件', run: async ctx => { runtime.adminPluginSearch = String(await ctx.ask('搜索插件名称、ID、作者或描述', { defaultValue: runtime.adminPluginSearch || '' }) || '').trim(); await ctx.refresh(); } },
          { label: '插件排序', run: async ctx => { const value = await ctx.choose('插件排序方式', [{ label: '按 ID', value: 'id' }, { label: '按显示名', value: 'name' }, { label: '按启用状态', value: 'enabled' }]); if (value) { runtime.adminPluginSort = value; await ctx.refresh(); } } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));