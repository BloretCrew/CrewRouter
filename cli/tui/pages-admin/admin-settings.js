'use strict';
const { kpiCard, array, formatTime } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-settings', label: '系统设置', description: '常规、请求采集、Agent 资料与认证配置。',
      async load(api) {
        const [generalResult, quotaResult, agentResult, retentionResult, feishuResult, databaseResult] = await Promise.allSettled([
          api('/api/admin/settings'), api('/api/admin/request-quota-config'), api('/api/admin/agent-web'), api('/api/admin/retention-config'), api('/api/admin/feishu-login'),
          (runtime.adminSettingsCategory || '') === 'database' ? api('/api/admin/database-stats') : Promise.resolve(null),
        ]);
        const general = generalResult.status === 'fulfilled' ? generalResult.value : {};
        const quota = quotaResult.status === 'fulfilled' ? quotaResult.value : {};
        const maskProxyUrl = value => { const raw = String(value || '').trim(); if (!raw) return ''; try { const url = new URL(raw); const auth = url.username || url.password ? '•••:•••@' : ''; const query = [...url.searchParams.entries()].map(([key, item]) => `${encodeURIComponent(key)}=${/token|key|secret|auth|password/i.test(key) ? '•••' : encodeURIComponent(item)}`).join('&'); return `${url.protocol}//${auth}${url.host}${url.pathname}${query ? `?${query}` : ''}${url.hash}`; } catch (_) { return '[已配置，地址无法解析]'; } };
        const parseProxyEntries = value => { if (Array.isArray(value)) return value; if (typeof value === 'string') { try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch (_) { return []; } } return []; };
        const subscriptionUrl = String(general.proxy_pool_subscription_url || '');
        const proxyEntries = runtime.adminProxyPoolDraft || parseProxyEntries(general.proxy_pool_manual_proxies);
        const agent = agentResult.status === 'fulfilled' ? agentResult.value : {};
        const retention = retentionResult.status === 'fulfilled' ? retentionResult.value : {};
        const feishu = feishuResult.status === 'fulfilled' ? feishuResult.value : {};
        const database = databaseResult.status === 'fulfilled' ? databaseResult.value : null;
        const formatBytes = bytes => {
          if (bytes == null || !Number.isFinite(Number(bytes))) return '—';
          let value = Number(bytes);
          const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
          let unit = 0;
          while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
          return `${Number(value.toFixed(unit ? 2 : 0))} ${units[unit]}`;
        };
        const toRows = (object, error) => error ? [{ label: error.message || '读取失败' }] : Object.entries(object || {}).map(([key, value]) => ({ label: `${key}：${typeof value === 'object' ? JSON.stringify(value) : String(value)}` }));
        const quotaDefaults = { enabled: true, mode: 'async', reconciliation_seconds: 60, max_tries: 5, worker_interval_ms: 2000, batch_size: 10, lease_seconds: 120 };
        const quotaValues = { ...quotaDefaults, ...quota };
        const loginReportEnabled = general.login_report_enabled !== false;
        const statsReportEnabled = general.stats_report_enabled !== false;
        const statsGranularity = general.stats_report_granularity === 'counts' ? 'counts' : 'detailed';
        const modelList = Array.isArray(general.model_list) ? general.model_list : [];
        const settingsSections = [
          { title: '网络与代理池', description: '全局代理仅供选择“代理池”模式且已启用的供应商使用；IP 限速时可自动切换。订阅 URL 和代理凭证在界面中脱敏。', rows: [
            { label: `订阅地址：${subscriptionUrl ? maskProxyUrl(subscriptionUrl) : '未配置'}`, detail: '网页设置每 5 分钟拉取一次订阅内容。' },
            ...proxyEntries.map((entry, index) => ({ label: `手动代理 ${index + 1}：${maskProxyUrl(entry.url) || '地址无效'}`, detail: entry.enabled === false ? '已停用' : '已启用', run: async ctx => { const choice = await ctx.choose(`手动代理 ${index + 1}`, [{ label: '查看脱敏地址', value: 'detail' }, { label: '删除代理', value: 'delete' }]); if (choice === 'detail') await ctx.show('代理地址（已脱敏）', maskProxyUrl(entry.url)); if (choice === 'delete') { if (!await ctx.confirm('删除手动代理', `删除代理 ${index + 1}（${maskProxyUrl(entry.url)}）？保存前不会影响当前生效配置。`)) return; runtime.adminProxyPoolDraft = proxyEntries.filter((_, itemIndex) => itemIndex !== index); await ctx.refresh(); } } })),
            ...(generalResult.status === 'rejected' ? [{ label: `代理设置读取失败：${generalResult.reason.message || '未知错误'}` }] : []),
          ] },
          { title: '常规设置', description: '管理站点默认值、计费方式、后台刷新与匿名上报。', cards: [
            kpiCard({ label: '系统名称', value: general['app.name'] || '未设置', borderFg: 'rose', valueFg: 'rose' }),
            kpiCard({ label: '默认新用户积分', value: general.defaultBalance ?? '默认值', borderFg: 'sage', valueFg: 'sage' }),
            kpiCard({ label: '默认 Key 有效期', value: general.defaultKeyExpiry == null ? '未设置' : `${general.defaultKeyExpiry} 天`, borderFg: 'line', valueFg: 'fg' }),
            kpiCard({ label: '统计刷新间隔', value: `${Number(general.stats_refresh_interval_sec || 10)} 秒`, borderFg: 'amber', valueFg: 'amber' }),
          ], rows: [
            { label: `计费模式：${general.billing_mode === 'rate' ? `按请求计费 · ${Number(general.rate_price_per_request ?? 0.01).toFixed(4)} 积分/次` : '按 Token 用量计费'}` },
            { label: `登录状态上报：${loginReportEnabled ? '开启' : '关闭'}`, detail: '仅向官方上报匿名登录/退出事件。' },
            { label: `匿名统计上报：${statsReportEnabled ? '开启' : '关闭'}`, detail: `上报粒度：${statsGranularity === 'counts' ? '仅聚合计数（不含模型/供应商）' : '含模型与供应商明细'}` },
            { label: `可用模型：${modelList.length} 个`, detail: modelList.join('、') || '未配置模型列表' },
            ...(generalResult.status === 'rejected' ? [{ label: `系统设置读取失败：${generalResult.reason.message || '未知错误'}` }] : []),
          ] },
          { title: '数据保留', description: '压缩、清除与每日聚合策略。压缩只回收存储空间；清除会删除符合阈值的历史记录。', rows: [
            { label: `压缩阈值：${retention.compress_days ?? '—'} 天或 ${retention.compress_size_gb ?? '—'} GB` },
            { label: `清除阈值：${retention.purge_days ?? '—'} 天或 ${retention.purge_size_gb ?? '—'} GB` },
            { label: `供应商额度明细保留：${retention.provider_quota_days ?? '—'} 天`, detail: '每日额度聚合数据长期保留。' },
            { label: `每日聚合：${retention.agg_enabled === true ? '启用' : '关闭'}` },
            ...(retentionResult.status === 'rejected' ? [{ label: `数据保留配置读取失败：${retentionResult.reason.message || '未知错误'}` }] : []),
          ] },
          { title: '请求额度采集', description: '控制请求额度的异步整理和采集精度；修改后即时更新采集配置。', cards: [
            { label: '采集状态', value: quotaValues.enabled ? '已启用' : '已关闭' },
            { label: '采集模式', value: quotaValues.mode === 'strict' ? '请求前后精细采集' : '异步持久采集' },
            { label: '最大尝试次数', value: quotaValues.max_tries },
          ], rows: [
            { label: `对账等待：${quotaValues.reconciliation_seconds} 秒` },
            { label: `队列处理间隔：${quotaValues.worker_interval_ms} 毫秒` },
            { label: `每批任务数：${quotaValues.batch_size} 个` },
            { label: `任务租约：${quotaValues.lease_seconds} 秒`, detail: '工作进程处理任务时的锁定时长，超时后任务可重新领取。' },
            ...(quotaResult.status === 'rejected' ? [{ label: `请求额度采集配置读取失败：${quotaResult.reason.message || '未知错误'}` }] : []),
          ] },
          { title: 'Agent Web 资料设置', cards: [
            { label: '联网搜索', value: agent.search?.enabled === true ? '已启用' : '已关闭', detail: `服务：${({ brave: 'Brave Search', tavily: 'Tavily', exa: 'Exa', firecrawl: 'Firecrawl', serper: 'Serper' })[agent.search?.provider] || agent.search?.provider || 'Tavily'} · API Key：${agent.search?.hasApiKey || agent.search?.apiKey === '[configured]' ? '已配置（不显示密钥）' : '未配置'}` },
            { label: '搜索结果数', value: `${Number(agent.search?.maxResults ?? 5)} 条` },
            { label: '搜索超时', value: `${Number(agent.search?.timeoutMs ?? 8000)} 毫秒` },
            { label: '链接抓取', value: agent.fetch?.enabled === false ? '已关闭' : '已启用' },
          ], rows: [
            { label: `抓取内容上限：${Math.round(Number(agent.fetch?.maxBytes ?? 1048576) / 1024)} KB` },
            { label: `链接抓取超时：${Number(agent.fetch?.timeoutMs ?? 10000)} 毫秒` },
            ...(agentResult.status === 'rejected' ? [{ label: `Agent Web 配置读取失败：${agentResult.reason.message || '未知错误'}` }] : []),
          ] },
          { title: '飞书登录', description: '使用飞书企业账号登录；App Secret 不会在 TUI 中回显。', cards: [
            { label: '飞书登录', value: feishu.enabled === true ? '已启用' : '已关闭' },
            { label: 'App ID', value: feishu.appId || '未配置' },
            { label: 'App Secret', value: feishu.hasAppSecret ? '已配置（隐藏）' : '未配置' },
            { label: '企业限制', value: feishu.tenantKey ? '仅允许指定企业' : '不限制企业' },
          ], rows: [
            { label: `配置来源：${feishu.source === 'config' ? '配置文件/环境变量（尚未保存到后台）' : feishu.source === 'settings' ? '后台数据库设置' : '未知'}` },
            { label: 'OAuth 回调地址', detail: feishu.redirectUri || '未生成', run: async ctx => { if (!feishu.redirectUri) return; await ctx.show('飞书 OAuth 回调地址', `${feishu.redirectUri}\n请将此地址配置到飞书开放平台应用的重定向 URL 中；TUI 不访问系统剪贴板。`); } },
            ...(feishuResult.status === 'rejected' ? [{ label: `飞书配置读取失败：${feishuResult.reason.message || '未知错误'}` }] : []),
          ] },
          { title: '数据库状态', description: 'PostgreSQL 实例容量、缓存命中、连接与表占用（按占用排序，最多 10 张表）。', cards: [
            { label: '数据库', value: database?.name || '—', detail: database?.version ? `PostgreSQL ${database.version}` : '版本未知' },
            { label: '总大小', value: formatBytes(database?.size_bytes) },
            { label: '连接', value: `${database?.connections?.instance_total ?? '—'} / ${database?.connections?.max ?? '—'}`, detail: '实例连接数 / 上限' },
            { label: '缓存命中率', value: database?.activity?.cache_hit_ratio == null ? '—' : `${(Number(database.activity.cache_hit_ratio) * 100).toFixed(1)}%` },
          ], rows: [
            { label: `运行中 ${database?.connections?.running ?? 0} · 空闲 ${database?.connections?.idle ?? 0} · 事务内空闲 ${database?.connections?.idle_in_transaction ?? 0} · 等待锁 ${database?.connections?.waiting_on_lock ?? 0}` },
            { label: `事务提交 ${database?.activity?.commits ?? '—'} · 回滚 ${database?.activity?.rollbacks ?? '—'} · 死锁 ${database?.activity?.deadlocks ?? '—'}` },
            { label: `实例启动：${database?.started_at ? formatTime(database.started_at) : '未知'} · 统计重置：${database?.activity?.stats_reset ? formatTime(database.activity.stats_reset) : '无记录'}` },
            ...(array(database?.tables).length ? array(database.tables).slice(0, 10).map(table => ({
              label: `${table.schema}.${table.name}`,
              detail: `总占用 ${formatBytes(table.size_bytes)} · 索引 ${formatBytes(table.index_bytes)} · 估算行 ${Number(table.estimated_rows || 0).toLocaleString()} · 死元组 ${Number(table.estimated_dead_rows || 0).toLocaleString()}${table.last_vacuum_at ? ` · 上次清理 ${formatTime(table.last_vacuum_at)}` : ' · 未清理'}`,
            })) : [{ label: databaseResult.status === 'rejected' ? `数据库状态读取失败：${databaseResult.reason.message || '未知错误'}` : '选择「数据库」类别以加载状态。' }]),
          ] },
        ];
        const category = runtime.adminSettingsCategory || '';
        const categories = [
          ['general', '常规', '系统名称、积分与模型列表'], ['appearance', '外观', '默认主题与界面外观'],
          ['updates', '版本与更新', '检查版本与一键更新'], ['retention', '数据保留', '压缩、清理与聚合策略'],
          ['auth', '登录与认证', '飞书登录、OAuth 应用与邀请链接'], ['network', '网络', '代理地址与代理池'],
          ['agent', 'Blora Agent 资料', '联网搜索与链接抓取'], ['database', '数据库', 'PostgreSQL 容量、缓存与连接状态'], ['popups', '弹窗通知', '向用户广播一次性弹窗'],
        ];
        const categorySections = { general: ['常规设置'], network: ['网络与代理池'], agent: ['Agent Web 资料设置'], retention: ['数据保留', '请求额度采集'], auth: ['飞书登录'], database: ['数据库状态'] };
        const categoryActions = { general: ['编辑常规设置'], network: ['编辑代理池', '添加手动代理', '从公网 URL 导入代理列表', '检测订阅地址', '保存代理池设置'], agent: ['编辑 Agent Web 设置', '测试 Agent Web 搜索'], retention: ['编辑请求额度采集'], auth: ['编辑飞书登录'] };
        const selectedCategory = categories.find(([id]) => id === category);
        const selectedSections = selectedCategory ? settingsSections.filter(section => (categorySections[category] || []).includes(section.title)) : [];
        const actionList = [
          { label: generalResult.status === 'rejected' ? '编辑代理池（设置读取失败）' : '编辑代理池', disabled: generalResult.status === 'rejected', run: async ctx => { const values = await ctx.form('编辑代理池', [
            { name: 'subscriptionUrl', label: '订阅地址（留空表示不使用订阅）', value: subscriptionUrl },
            { name: 'manualProxyLines', label: '手动代理地址（每行一个）', value: (runtime.adminProxyPoolDraft || proxyEntries).map(entry => entry.url).filter(Boolean).join('\\n') },
          ], { description: '支持 http://、https://、socks4://、socks5://、socks5h://。地址可能含凭证；列表与确认摘要会脱敏。只有供应商启用代理池模式后才生效。' }); if (!values) return; const urls = String(values.manualProxyLines || '').split(/\r?\n/).map(value => value.trim()).filter(value => value && !value.startsWith('#')); const validProxy = value => /^(https?|socks4|socks5h?):\/\//i.test(value) && (() => { try { const url = new URL(value); return Boolean(url.hostname); } catch (_) { return false; } })(); const invalid = urls.filter(value => !validProxy(value)); if (invalid.length) { await ctx.show('代理地址格式无效', `有 ${invalid.length} 行格式无效。每行需以 http://、https://、socks4://、socks5:// 或 socks5h:// 开头。`); return; } const unique = [...new Set(urls)]; if (unique.length !== urls.length) { await ctx.show('代理地址重复', '手动代理列表包含重复地址，请去重后再保存。'); return; } runtime.adminProxyPoolDraft = unique.map((url, index) => ({ id: `draft-${index + 1}`, url, enabled: true })); runtime.adminProxyPoolSubscriptionDraft = String(values.subscriptionUrl || '').trim(); const entries = runtime.adminProxyPoolDraft; const subUrl = runtime.adminProxyPoolSubscriptionDraft; if (!await ctx.confirm('保存代理池设置', `订阅地址：${subUrl ? maskProxyUrl(subUrl) : '未配置'}\n手动代理：${entries.length} 个\n此全局配置只在供应商选择代理池模式并启用后生效。`)) return; await api('/api/admin/settings', { method: 'PUT', body: { proxy_pool_subscription_url: subUrl, proxy_pool_manual_proxies: entries } }); runtime.adminProxyPoolDraft = null; runtime.adminProxyPoolSubscriptionDraft = null; ctx.notify('代理池设置已保存。'); await ctx.refresh(); } },
          { label: '添加手动代理', run: async ctx => { const value = String(await ctx.ask('代理地址', { description: '支持 http://、https://、socks4://、socks5://、socks5h://；地址可能包含凭证。' }) || '').trim(); if (!value) return; if (!/^(https?|socks4|socks5h?):\/\//i.test(value)) { await ctx.show('代理地址格式无效', '代理地址需以 http://、https://、socks4://、socks5:// 或 socks5h:// 开头。'); return; } try { if (!new URL(value).hostname) throw new Error('missing host'); } catch (_) { await ctx.show('代理地址格式无效', '请输入包含主机名的完整代理 URL。'); return; } const entries = runtime.adminProxyPoolDraft || proxyEntries; if (entries.some(entry => entry.url === value)) { await ctx.show('代理已存在', '手动代理列表中已包含该地址。'); return; } runtime.adminProxyPoolDraft = [...entries, { id: `draft-${Date.now()}`, url: value, enabled: true }]; await ctx.refresh(); } },
          { label: '从公网 URL 导入代理列表', run: async ctx => { const url = String(await ctx.ask('代理列表 URL', { description: '服务器将访问此公网地址；仅允许通过服务端 SSRF 校验的 URL，响应最多 1MB。' }) || '').trim(); if (!url) return; if (!await ctx.confirm('确认服务器访问代理列表 URL', `服务器将向该地址发起请求并读取代理列表：\\n${maskProxyUrl(url)}\\n请确认这是你信任的公网地址。`)) return; const result = await api('/api/admin/fetch-proxies-url', { method: 'POST', body: { url } }); const entries = runtime.adminProxyPoolDraft || proxyEntries; const seen = new Set(entries.map(entry => entry.url)); const imported = array(result.proxies).filter(value => !seen.has(value)); runtime.adminProxyPoolDraft = [...entries, ...imported.map((proxyUrl, index) => ({ id: `import-${Date.now()}-${index}`, url: proxyUrl, enabled: true }))]; await ctx.show('代理列表导入结果', `获取 ${Number(result.count || 0)} 个代理；新增 ${imported.length} 个，重复项已跳过。\n当前草稿共 ${runtime.adminProxyPoolDraft.length} 个。`); await ctx.refresh(); } },
          { label: '检测订阅地址', disabled: !subscriptionUrl && !runtime.adminProxyPoolSubscriptionDraft, run: async ctx => { const url = runtime.adminProxyPoolSubscriptionDraft ?? subscriptionUrl; if (!url) { await ctx.show('尚未配置订阅地址', '先编辑代理池并填写订阅地址。'); return; } if (!await ctx.confirm('确认检测订阅地址', `服务器将访问该地址以检查订阅是否返回代理：\\n${maskProxyUrl(url)}`)) return; const result = await api('/api/admin/fetch-proxies-url', { method: 'POST', body: { url } }); await ctx.show('订阅检测结果', result.count > 0 ? `订阅可用：检测到 ${result.count} 个代理。` : '订阅请求成功，但未找到有效代理。'); } },
          { label: '保存代理池设置', toolbar: true, disabled: generalResult.status === 'rejected', run: async ctx => { const entries = runtime.adminProxyPoolDraft || proxyEntries; const subUrl = runtime.adminProxyPoolSubscriptionDraft ?? subscriptionUrl; if (!await ctx.confirm('保存代理池设置', `订阅地址：${subUrl ? maskProxyUrl(subUrl) : '未配置'}\\n手动代理：${entries.length} 个\\n此全局配置只在供应商选择代理池模式并启用后生效。`)) return; await api('/api/admin/settings', { method: 'PUT', body: { proxy_pool_subscription_url: subUrl, proxy_pool_manual_proxies: entries } }); runtime.adminProxyPoolDraft = null; runtime.adminProxyPoolSubscriptionDraft = null; ctx.notify('代理池设置已保存。'); await ctx.refresh(); } },
          { label: generalResult.status === 'rejected' ? '编辑常规设置（不可用）' : '编辑常规设置', disabled: generalResult.status === 'rejected', run: async ctx => {
            const values = await ctx.form('编辑常规设置', [
              { name: 'app_name', label: '系统名称', value: String(general['app.name'] || '') },
              { name: 'defaultBalance', label: '默认新用户积分', value: String(general.defaultBalance ?? 1000) },
              { name: 'defaultKeyExpiry', label: '默认 API Key 有效期（天）', value: String(general.defaultKeyExpiry ?? 30) },
              { name: 'billing_mode', label: '计费模式', value: general.billing_mode || 'token', options: [{ value: 'token', label: '按 Token 用量计费' }, { value: 'rate', label: '按请求计费' }] },
              { name: 'rate_price_per_request', label: '每次请求价格（积分，仅按请求计费时使用）', value: String(general.rate_price_per_request ?? 0.01) },
              { name: 'stats_refresh_interval_sec', label: '统计自动刷新间隔（3-300 秒）', value: String(general.stats_refresh_interval_sec ?? 10) },
              { name: 'login_report_enabled', label: '匿名登录状态上报', type: 'boolean', value: loginReportEnabled },
              { name: 'stats_report_enabled', label: '匿名使用统计上报', type: 'boolean', value: statsReportEnabled },
              { name: 'stats_report_granularity', label: '匿名上报粒度', value: statsGranularity, options: [{ value: 'detailed', label: '含模型与供应商明细' }, { value: 'counts', label: '仅聚合计数' }] },
            ], { description: '登录/统计上报仅发送匿名数据；仅聚合计数不会包含模型和供应商名称。默认积分须为非负数；有效期填 0 表示不设默认到期时间。' });
            if (!values) return;
            let nextModels = [...new Set(modelList.filter(value => value && value !== 'fusion'))];
            while (true) {
              const choice = await ctx.choose(`可用模型列表 · ${nextModels.length + 1} 个（fusion 固定保留）`, [...nextModels.map(model => ({ label: `移除模型 ID：${model}`, value: `remove:${model}` })), { label: '添加模型 ID', value: 'add' }, { label: '完成模型列表', value: 'done' }], { description: `当前：fusion${nextModels.length ? `、${nextModels.join('、')}` : ''}。至少保留一个非 fusion 模型。` });
              if (choice === null) return;
              if (choice === 'done') break;
              if (choice === 'add') { const modelId = String(await ctx.ask('添加模型 ID', { description: 'fusion 为固定系统模型，不能重复添加。' }) || '').trim(); if (!modelId) continue; if (modelId.toLowerCase() === 'fusion') { await ctx.show('固定模型', 'fusion 已固定保留，无需添加。'); continue; } if (nextModels.includes(modelId)) { await ctx.show('模型 ID 已存在', `${modelId} 已在可用列表中。`); continue; } nextModels.push(modelId); continue; }
              if (choice.startsWith('remove:')) { nextModels = nextModels.filter(model => model !== choice.slice(7)); if (!nextModels.length) { await ctx.show('至少保留一个模型', 'fusion 固定保留，但还必须至少保留一个非 fusion 模型。'); } }
            }
            if (!nextModels.length) { await ctx.show('模型列表无效', '至少保留一个非 fusion 模型 ID；列表尚未保存。'); return; }
            const seconds = Number(values.stats_refresh_interval_sec), defaultBalance = Number(values.defaultBalance), defaultKeyExpiry = Number(values.defaultKeyExpiry), ratePrice = Number(values.rate_price_per_request);
            if (!Number.isInteger(seconds) || seconds < 3 || seconds > 300 || !Number.isFinite(defaultBalance) || defaultBalance < 0 || !Number.isInteger(defaultKeyExpiry) || defaultKeyExpiry < 0 || !Number.isFinite(ratePrice) || ratePrice < 0) { await ctx.show('系统设置无效', '刷新间隔须为 3–300 秒整数；默认积分和请求价格须为非负数；Key 有效期须为非负整数。'); return; }
            const models = nextModels;
            const body = { 'app.name': String(values.app_name || '').trim(), defaultBalance, defaultKeyExpiry, billing_mode: values.billing_mode === 'rate' ? 'rate' : 'token', rate_price_per_request: ratePrice, stats_refresh_interval_sec: seconds, login_report_enabled: values.login_report_enabled === true, stats_report_enabled: values.stats_report_enabled === true, stats_report_granularity: values.stats_report_granularity === 'counts' ? 'counts' : 'detailed', model_list: ['fusion', ...models] };
            if (!await ctx.confirm('保存常规设置', `系统名称：${body.site_name || '未设置'}\n默认积分：${defaultBalance} · Key 有效期：${defaultKeyExpiry || '不设默认到期'} 天\n计费方式：${body.billing_mode === 'rate' ? `每请求 ${ratePrice} 积分` : '按 Token'}\n统计刷新：${seconds} 秒 · 可用模型 ${models.length + 1} 个\n登录上报：${body.login_report_enabled ? '开启' : '关闭'} · 统计上报：${body.stats_report_enabled ? '开启' : '关闭'}（${body.stats_report_granularity === 'counts' ? '仅计数' : '含模型/供应商'}）`)) return;
            await api('/api/admin/settings', { method: 'PUT', body }); ctx.notify('常规设置已保存。'); await ctx.refresh();
          } },
          { label: quotaResult.status === 'rejected' ? '编辑请求额度采集（不可用）' : '编辑请求额度采集', disabled: quotaResult.status === 'rejected', run: async ctx => {
            const values = await ctx.form('编辑请求额度采集', [
              { name: 'enabled', label: '启用逐请求额度采集', type: 'boolean', value: quotaValues.enabled === true },
              { name: 'mode', label: '采集模式', value: quotaValues.mode, options: [{ value: 'async', label: '异步持久采集（请求返回更快）' }, { value: 'strict', label: '请求前后精细采集（增加查询延迟）' }] },
              { name: 'reconciliation_seconds', label: '对账等待（秒，0-86400）', value: String(quotaValues.reconciliation_seconds) },
              { name: 'max_tries', label: '最大采集尝试次数（1-20）', value: String(quotaValues.max_tries) },
              { name: 'worker_interval_ms', label: '队列处理间隔（毫秒，500-60000）', value: String(quotaValues.worker_interval_ms) },
              { name: 'batch_size', label: '每批任务数（1-100）', value: String(quotaValues.batch_size) },
              { name: 'lease_seconds', label: '任务占用时长（秒，30-3600）', value: String(quotaValues.lease_seconds) },
            ], { description: '异步模式将采集任务放入后台队列；精细模式会在请求前后采集，可能增加请求延迟。' });
            if (!values) return;
            const body = { enabled: values.enabled === true, mode: values.mode === 'strict' ? 'strict' : 'async', reconciliation_seconds: Number(values.reconciliation_seconds), max_tries: Number(values.max_tries), worker_interval_ms: Number(values.worker_interval_ms), batch_size: Number(values.batch_size), lease_seconds: Number(values.lease_seconds) };
            const bounds = [['reconciliation_seconds', 0, 86400], ['max_tries', 1, 20], ['worker_interval_ms', 500, 60000], ['batch_size', 1, 100], ['lease_seconds', 30, 3600]];
            const invalid = bounds.find(([key, min, max]) => !Number.isInteger(body[key]) || body[key] < min || body[key] > max);
            if (invalid) { await ctx.show('请求采集配置无效', `${invalid[0]} 的有效范围为 ${invalid[1]}–${invalid[2]}，且必须为整数。`); return; }
            if (!await ctx.confirm('保存请求额度采集', `状态：${body.enabled ? '启用' : '关闭'} · 模式：${body.mode === 'async' ? '异步持久采集' : '请求前后精细采集'}\n对账等待 ${body.reconciliation_seconds} 秒 · 最多尝试 ${body.max_tries} 次\n队列间隔 ${body.worker_interval_ms} 毫秒 · 每批 ${body.batch_size} 个任务 · 占用 ${body.lease_seconds} 秒`)) return;
            await api('/api/admin/request-quota-config', { method: 'PUT', body }); ctx.notify('请求额度采集配置已保存。'); await ctx.refresh();
          } },
          { label: agentResult.status === 'rejected' ? '编辑 Agent Web 设置（不可用）' : '编辑 Agent Web 设置', disabled: agentResult.status === 'rejected', run: async ctx => { const search = agent.search || {}; const fetch = agent.fetch || {}; const values = await ctx.form('编辑 Agent Web 设置', [
            { name: 'search_enabled', label: '启用联网搜索', type: 'boolean', value: search.enabled === true },
            { name: 'provider', label: '搜索服务', value: search.provider || 'tavily', options: [{ value: 'tavily', label: 'Tavily' }, { value: 'brave', label: 'Brave Search' }, { value: 'serper', label: 'Serper' }] },
            { name: 'apiKey', label: `搜索服务 API Key（${search.hasApiKey || search.apiKey === '[configured]' ? '留空保留现有密钥' : '未配置'}）`, secret: true },
            { name: 'clearApiKey', label: '删除已保存的搜索服务 API Key', type: 'boolean', value: false },
            { name: 'maxResults', label: '最多搜索结果数（1-8）', value: String(search.maxResults ?? 5) },
            { name: 'searchTimeoutMs', label: '搜索超时（1000-15000 毫秒）', value: String(search.timeoutMs ?? 8000) },
            { name: 'fetch_enabled', label: '允许抓取链接', type: 'boolean', value: fetch.enabled !== false },
            { name: 'maxBytes', label: '单页抓取内容上限（65536-8388608 字节）', value: String(fetch.maxBytes ?? 1048576) },
            { name: 'fetchTimeoutMs', label: '链接抓取超时（1000-30000 毫秒）', value: String(fetch.timeoutMs ?? 10000) },
          ], { description: '密钥只在输入时发送，界面不会回显。已配置密钥留空表示保留；只有明确勾选“删除密钥”才会移除。' }); if (!values) return; const maxResults = Number(values.maxResults), searchTimeoutMs = Number(values.searchTimeoutMs), maxBytes = Number(values.maxBytes), fetchTimeoutMs = Number(values.fetchTimeoutMs); if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 8 || !Number.isInteger(searchTimeoutMs) || searchTimeoutMs < 1000 || searchTimeoutMs > 15000 || !Number.isInteger(maxBytes) || maxBytes < 65536 || maxBytes > 8388608 || !Number.isInteger(fetchTimeoutMs) || fetchTimeoutMs < 1000 || fetchTimeoutMs > 30000) { await ctx.show('Agent Web 参数无效', '搜索结果数须为 1-8；搜索超时为 1000-15000 毫秒；抓取上限为 65536-8388608 字节；抓取超时为 1000-30000 毫秒。'); return; } if (values.search_enabled && !(values.apiKey || search.hasApiKey || search.apiKey === '[configured]') && !values.clearApiKey) { await ctx.show('缺少搜索 API Key', '启用联网搜索前必须配置所选服务的 API Key。'); return; } if (values.clearApiKey && values.apiKey) { await ctx.show('密钥操作冲突', '请勿同时填写新密钥并勾选删除密钥。'); return; } if (!await ctx.confirm('保存 Agent Web 设置', `联网搜索：${values.search_enabled ? '开启' : '关闭'} · 服务：${values.provider}\n搜索结果：${maxResults} 条 · 搜索超时：${searchTimeoutMs} 毫秒\n链接抓取：${values.fetch_enabled ? '开启' : '关闭'} · 内容上限：${Math.round(maxBytes / 1024)} KB · 超时：${fetchTimeoutMs} 毫秒\nAPI Key：${values.clearApiKey ? '删除已保存密钥' : values.apiKey ? '更新密钥' : '保持现状'}`)) return; await api('/api/admin/agent-web', { method: 'PUT', body: { search: { enabled: values.search_enabled === true, provider: values.provider, maxResults, timeoutMs: searchTimeoutMs, ...(values.apiKey ? { apiKey: values.apiKey } : {}), ...(values.clearApiKey ? { clearApiKey: true } : {}) }, fetch: { enabled: values.fetch_enabled === true, maxBytes, timeoutMs: fetchTimeoutMs } } }); ctx.notify('Agent Web 设置已保存。'); await ctx.refresh(); } },
          { label: '查看弹窗通知', run: async ctx => { await ctx.navigate('admin-popups'); } },
          { label: '查看数据保留', run: async ctx => { await ctx.navigate('admin-retention'); } },
          { label: '查看 OAuth 应用', run: async ctx => { await ctx.navigate('admin-oauth-clients'); } },
          { label: '查看邀请链接', run: async ctx => { await ctx.navigate('admin-invites'); } },
          { label: '编辑飞书登录', run: async ctx => { const values = await ctx.form('编辑飞书登录', [{ name: 'enabled', label: '启用飞书登录', type: 'boolean', value: feishu.enabled === true }, { name: 'appId', label: 'App ID', value: feishu.appId || '' }, { name: 'appSecret', label: `App Secret（${feishu.hasAppSecret ? '留空保留现有密钥' : '尚未配置'}）`, secret: true }, { name: 'tenantKey', label: '企业 Tenant Key（留空表示不限制企业）', value: feishu.tenantKey || '' }], { description: `当前配置来源：${feishu.source === 'config' ? '配置文件/环境变量；保存后写入后台数据库并覆盖回退配置' : feishu.source === 'settings' ? '后台数据库' : '未知'}。OAuth 回调地址可在“飞书登录”详情读取。` }); if (!values) return; if (values.enabled && (!values.appId || (!values.appSecret && !feishu.hasAppSecret))) { await ctx.show('配置不完整', '启用飞书登录需要 App ID 与 App Secret。'); return; } if (!await ctx.confirm('保存飞书登录配置', `启用：${values.enabled}\nApp ID：${values.appId}\n密钥不会回显。`)) return; await api('/api/admin/feishu-login', { method: 'PUT', body: values }); ctx.notify('飞书登录配置已保存。'); await ctx.refresh(); } },
          { label: '测试 Agent Web 搜索', disabled: agentResult.status === 'rejected' || agent.search?.enabled !== true || !(agent.search?.hasApiKey || agent.search?.apiKey === '[configured]'), run: async ctx => { const query = String(await ctx.ask('测试查询词（1-400 字符）') || '').trim(); if (!query) return; if ([...query].length > 400) { await ctx.show('测试查询词无效', '查询词最多 400 个字符。'); return; } if (!await ctx.confirm('确认测试联网搜索', `搜索服务：${agent.search?.provider || 'tavily'}\n查询词：${query}\n最多返回 3 条结果；本操作会向所选搜索服务发送查询并可能计入速率限制。`)) return; const result = await api('/api/admin/agent-web/test', { method: 'POST', body: { query } }); if (result.error) { await ctx.show('Agent Web 搜索未成功', `${result.message || result.error}${result.code ? `\n错误代码：${result.code}` : ''}`); return; } const results = array(result.results).slice(0, 3); await ctx.show('Agent Web 搜索结果', [`搜索服务：${result.provider || agent.search?.provider || '未知'}`, `查询词：${result.query || query}`, `结果数：${results.length}`, ...results.flatMap((item, index) => [`${index + 1}. ${item.title || '无标题'}`, item.url && `链接：${item.url}`, item.snippet && `摘要：${item.snippet}`].filter(Boolean))].join('\\n')); } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ];
        const navActions = {
          updates: ['admin-updates', '打开版本与更新'], popups: ['admin-popups', '打开弹窗通知'],
        };
        if (!selectedCategory) {
          return { sections: [{ title: '系统设置', description: '选择一个类别以管理相关设置。', columns: [{ key: 'category', label: '设置类别', ratio: 0.3 }, { key: 'description', label: '包含内容', ratio: 0.55 }, { key: 'open', label: '操作', ratio: 0.15 }], rows: categories.map(([id, label, description]) => ({ label, cells: { category: label, description, open: 'Enter 打开' }, detail: description, run: async ctx => { if (navActions[id]) { await ctx.navigate(navActions[id][0]); return; } if (id === 'appearance') { const url = `${runtime.client.baseUrl}/admin#adminSettings`; ctx.notify(`外观设置需在网页中管理：${url}`); return; } runtime.adminSettingsCategory = id; await ctx.refresh(); } })) }], actions: [{ label: '刷新', run: ctx => ctx.refresh() }] };
        }
        const categoryActionsForPage = (categoryActions[category] || []).map(label => actionList.find(action => action.label === label)).filter(Boolean);
        const navigation = navActions[category];
        const detailActions = [
          { label: '返回设置类别', toolbar: true, run: async ctx => { runtime.adminSettingsCategory = ''; await ctx.refresh(); } },
          ...(navigation ? [{ label: navigation[1], toolbar: true, run: async ctx => ctx.navigate(navigation[0]) }] : []),
          ...categoryActionsForPage,
          { label: '刷新', run: ctx => ctx.refresh() },
        ];
        return { sections: selectedSections.length ? selectedSections : [{ title: selectedCategory[1], rows: [{ label: category === 'appearance' ? '外观设置（默认主题和界面背景）仅在网页端可用。' : `${selectedCategory[1]}设置由独立管理页面提供。` }] }], actions: detailActions };
      },
    }));
