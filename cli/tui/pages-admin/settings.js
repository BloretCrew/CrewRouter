'use strict';
const { text, kpiCard, formatTime, array } = require('./shared');
module.exports = (runtime, adminOnly) => ({
      id: 'settings', label: '设置', description: '个人资料、API 签名及网页专属设置状态。',
      async load(api) {
        const [signature, profile, pluginOptinResult, hookResult, notificationResult, notificationsResult] = await Promise.allSettled([api('/api/user/signature'), api('/auth/me'), api('/api/user/plugin-pref-optin'), api('/api/user/hook-notify-rules'), api('/api/user/notification-settings'), api('/api/user/notifications', { query: { limit: 50 } })]);
        const signatureData = signature.status === 'fulfilled' ? signature.value : {};
        const user = profile.status === 'fulfilled' ? profile.value : {};
        const pluginOptedIn = pluginOptinResult.status === 'fulfilled' && pluginOptinResult.value?.optedIn === true;
        const hookSettings = hookResult.status === 'fulfilled' ? hookResult.value : {};
        const hookSelection = hookSettings.selection || { harnesses: [], eventTypes: [] };
        const notificationSettings = notificationResult.status === 'fulfilled' ? notificationResult.value : {};
        const notifications = notificationsResult.status === 'fulfilled' ? array(notificationsResult.value) : [];
        const unreadNotifications = notifications.filter(item => !item.read_at).length;
        const harnessNames = { claude_code: 'Claude Code', codex: 'Codex', grok: 'Grok', opencode: 'OpenCode', qwen_code: 'Qwen Code', hermes: 'Hermes', openclaw: 'OpenClaw', deepseek_harness: 'DeepSeek Harness' };
        const availableHarnesses = Array.isArray(hookSettings.available?.harnesses) && hookSettings.available.harnesses.length ? hookSettings.available.harnesses : Object.keys(harnessNames);
        const hookEventNames = { session_start: '会话开始', session_end: '会话结束', prompt_submit: '用户提问', tool_use: '工具调用', tool_use_failure: '工具失败', permission_denied: '权限拒绝', notification: '客户端通知', response_stop: '回复完成', response_stop_failure: '回复中断', subagent_start: '子代理开始', subagent_stop: '子代理结束', pre_compact: '即将压缩', post_compact: '压缩完成' };
        const availableEvents = Array.isArray(hookSettings.available?.eventTypes) && hookSettings.available.eventTypes.length ? hookSettings.available.eventTypes.filter(value => value !== '*') : Object.keys(hookEventNames);
        let localHooks = [];
        let hookSpool = { count: 0, bytes: 0, dir: '' };
        try {
          localHooks = require('../../lib/hooks/adapters').detectHooks();
          hookSpool = require('../../lib/hooks/spool').spoolStats();
        } catch (_) { /* local hook status is optional */ }
        const managedHooks = localHooks.filter(item => item.managed);
        const togglePluginOptinAction = { label: pluginOptedIn ? '关闭插件偏好授权' : '允许插件读取我的偏好', disabled: pluginOptinResult.status === 'rejected', run: async ctx => { if (pluginOptinResult.status === 'rejected') return; const enabled = !pluginOptedIn; if (!await ctx.confirm(enabled ? '允许插件读取偏好' : '撤销插件偏好授权', enabled ? '拥有 preferences:read 权限的已安装插件将可以读取你的界面偏好。' : '插件将立即失去读取界面偏好的权限。')) return; await api('/api/user/plugin-pref-optin', { method: 'PUT', body: { enabled } }); ctx.notify(enabled ? '插件偏好读取已授权。' : '插件偏好授权已撤销。'); await ctx.refresh(); } };
        const toggleHookPushAction = { label: hookSettings.pushEnabled ? '关闭事件推送' : '开启事件推送', disabled: hookResult.status === 'rejected', run: async ctx => { if (hookResult.status === 'rejected') return; const enabled = hookSettings.pushEnabled !== true; if (!await ctx.confirm(enabled ? '开启事件推送' : '关闭事件推送', enabled ? '已选择的客户端事件将推送到站内通知；Bark 推送还需配置并开启 Bark。' : '客户端上报事件将不再触发通知。')) return; await api('/api/user/hook-notify-rules/push-enabled', { method: 'PUT', body: { enabled } }); ctx.notify(enabled ? '事件推送已开启。' : '事件推送已关闭。'); await ctx.refresh(); } };
        const digestEnabled = hookSettings.digest?.enabled !== false;
        const digestWindow = Number(hookSettings.digest?.windowSeconds) > 0 ? Number(hookSettings.digest.windowSeconds) : 60;
        const toggleHookNotifyDigestAction = { label: digestEnabled ? '关闭合并推送' : '开启合并推送', disabled: hookResult.status === 'rejected', run: async ctx => { if (hookResult.status === 'rejected') return; const enabled = !digestEnabled; if (!await ctx.confirm(enabled ? '开启合并推送' : '关闭合并推送', enabled ? `事件会在安静 ${digestWindow} 秒后合并成一条摘要；摘要会列出待处理与错误明细，并统计工具调用次数。` : '客户端事件将逐条推送通知，可能一次收到大量消息。')) return; await api('/api/user/hook-notify-rules/digest', { method: 'PUT', body: { enabled } }); ctx.notify(enabled ? '合并推送已开启。' : '合并推送已关闭。'); await ctx.refresh(); } };
        const editNotificationAction = { label: notificationResult.status === 'rejected' ? '编辑通知设置（不可用）' : '编辑通知设置', toolbar: 'page', disabled: notificationResult.status === 'rejected', run: async ctx => {
            const values = await ctx.form('编辑通知设置', [
              { name: 'barkEnabled', label: '启用 Bark 通知', type: 'boolean', value: notificationSettings.barkEnabled === true },
              { name: 'barkServerKey', label: 'Bark Server Key（留空保持现有）', secret: true, value: '' },
              { name: 'barkEndpoint', label: 'Bark 服务地址', value: notificationSettings.barkEndpoint || 'https://api.day.app' },
              { name: 'notifyQuota', label: '额度不足通知', type: 'boolean', value: notificationSettings.notifyQuota !== false },
              { name: 'notifyErrors', label: '请求异常通知', type: 'boolean', value: notificationSettings.notifyErrors !== false },
            ], { description: `${notificationSettings.barkServerKey ? 'Server Key 已配置；留空会保留现有密钥。' : '尚未配置 Server Key。'}站内通知开关与 Bark 开关分别生效。` });
            if (!values) return;
            if (!await ctx.confirm('保存通知设置', `Bark：${values.barkEnabled ? '开启' : '关闭'} · 额度通知：${values.notifyQuota ? '开启' : '关闭'} · 异常通知：${values.notifyErrors ? '开启' : '关闭'}\nServer Key：${values.barkServerKey ? '将更新' : '保持现状'}`)) return;
            await api('/api/user/notification-settings', { method: 'PUT', body: { barkEnabled: values.barkEnabled === true, ...(values.barkServerKey ? { barkServerKey: values.barkServerKey } : {}), barkEndpoint: values.barkEndpoint, notifyQuota: values.notifyQuota === true, notifyErrors: values.notifyErrors === true } });
            ctx.notify('通知设置已保存。'); await ctx.refresh();
          } };
        const editSignatureAction = { label: '编辑 API 签名', toolbar: 'page', run: async ctx => {
            const values = await ctx.form('编辑 API 签名', [
              { name: 'enabled', label: '启用 AI 回复签名', type: 'boolean', value: signatureData.enabled === true },
              { name: 'template', label: '签名模板（最多 2000 字符）', value: signatureData.template || '' },
            ], { description: '关闭总开关会使所有 API Key 不注入用户级签名。API Key 的单独覆盖仍由 Key 设置控制。' });
            if (!values) return;
            if (String(values.template || '').length > 2000) { await ctx.show('签名模板过长', '签名模板最多 2000 个字符。'); return; }
            if (!await ctx.confirm('保存 API 签名', `总开关：${values.enabled ? '开启' : '关闭'}\n模板长度：${String(values.template || '').length} 个字符`)) return;
            await api('/api/user/signature', { method: 'PUT', body: { enabled: values.enabled === true, template: String(values.template || '') } });
            ctx.notify('API 签名设置已保存。'); await ctx.refresh();
          } };
        const editEmailAction = { label: '修改邮箱', toolbar: 'page', run: async ctx => { const email = await ctx.ask('新邮箱地址', { defaultValue: user.email || '' }); if (email === null) return; await api('/api/user/settings', { method: 'PUT', body: { email } }); ctx.notify('邮箱设置已更新。'); await ctx.refresh(); } };
        const openBrowserAction = { label: '在浏览器打开完整设置', toolbar: 'page', run: async ctx => { const url = `${runtime.client.baseUrl}/console#settings`; const opened = require('../../lib/context').openBrowser(url); ctx.notify(opened ? '已在浏览器打开完整设置。' : `请在浏览器访问：${url}`); } };
        const selectedHarnessIds = (hookSelection.harnesses || []).filter(value => value !== '*');
        const selectedEventIds = (hookSelection.eventTypes || []).filter(value => value !== '*');
        const harnessLabel = selectedHarnessIds.length ? selectedHarnessIds.map(value => harnessNames[value] || value).join('、') : '全部客户端';
        const hookEventsLabel = selectedEventIds.length ? selectedEventIds.map(value => hookEventNames[value] || value).join('、') : '全部支持事件';
        const sigVariables = Array.isArray(signatureData.defaults?.variables) ? signatureData.defaults.variables.map(item => typeof item === 'string' ? item : item.name || item.key).join('、') : '';
        return { pageToolbar: true, pageToolbarLayout: 'chips', sections: [
          { title: '个人资料', cards: [
            kpiCard({ label: 'Bark 通知', value: notificationSettings.barkEnabled === true ? '已开启' : '已关闭', borderFg: notificationSettings.barkEnabled === true ? 'sage' : 'line', valueFg: notificationSettings.barkEnabled === true ? 'sage' : 'mute' }),
            kpiCard({ label: '站内通知', value: `${notifications.length} 条`, detail: `未读 ${unreadNotifications} 条`, borderFg: unreadNotifications ? 'amber' : 'line', valueFg: unreadNotifications ? 'amber' : 'fg' }),
            kpiCard({ label: 'AI 回复签名', value: signatureData.enabled ? '已启用' : '已关闭', borderFg: signatureData.enabled ? 'sage' : 'line', valueFg: signatureData.enabled ? 'sage' : 'mute' }),
            kpiCard({ label: '插件授权', value: pluginOptedIn ? '已授权' : '未授权', borderFg: pluginOptedIn ? 'sage' : 'line', valueFg: pluginOptedIn ? 'sage' : 'mute' }),
            kpiCard({ label: '事件推送', value: hookSettings.pushEnabled === true ? '已开启' : '已关闭', borderFg: hookSettings.pushEnabled === true ? 'sage' : 'line', valueFg: hookSettings.pushEnabled === true ? 'sage' : 'mute' }),
          ], rows: [
            { label: `用户名：${text(user.username, '未知')}`, spans: [{ text: '用户名：', fg: 'dim' }, { text: text(user.username, '未知'), fg: 'fg', bold: true }] },
            { label: `邮箱：${text(user.email, '未设置')}`, spans: [{ text: '邮箱：', fg: 'dim' }, { text: text(user.email, '未设置'), fg: user.email ? 'rose' : 'mute' }], run: editEmailAction.run },
            { label: `头像：${user.avatar ? '已设置' : '未设置'}`, detail: '头像上传需要网页文件选择器。', hideDetail: true, spans: [{ text: '头像：', fg: 'dim' }, { text: user.avatar ? '已设置' : '未设置', fg: user.avatar ? 'sage' : 'mute' }, { text: ' · 网页端支持上传头像', fg: 'dim' }] },
            ...(profile.status === 'rejected' ? [{ label: profile.reason.message || '账户资料暂不可用' }] : []),
          ] },
          { title: '通知', description: 'Bark 推送设置与通知偏好。', hideRows: true, cardPickTitle: '通知配置', cards: [
            kpiCard({ label: 'Bark 推送', value: notificationSettings.barkEnabled === true ? '已开启' : '已关闭', detail: `${notificationSettings.barkServerKey ? '密钥已配置' : '密钥未配置'} · ${notificationSettings.barkEndpoint || 'https://api.day.app'}`, borderFg: notificationSettings.barkEnabled === true ? 'sage' : 'line', valueFg: notificationSettings.barkEnabled === true ? 'sage' : 'mute', extraLines: [{ spans: [{ text: '[ Enter 编辑通知设置 ]', fg: 'rose' }] }] }),
            kpiCard({ label: '额度不足通知', value: notificationSettings.notifyQuota === false ? '关闭' : '开启', borderFg: notificationSettings.notifyQuota === false ? 'line' : 'sage', valueFg: notificationSettings.notifyQuota === false ? 'mute' : 'sage' }),
            kpiCard({ label: '请求异常通知', value: notificationSettings.notifyErrors === false ? '关闭' : '开启', borderFg: notificationSettings.notifyErrors === false ? 'line' : 'sage', valueFg: notificationSettings.notifyErrors === false ? 'mute' : 'sage' }),
          ].map((card, index) => index === 0 ? { ...card, run: editNotificationAction.run } : card), rows: [
            { label: `Bark 通知：${notificationSettings.barkEnabled === true ? '已开启' : '已关闭'}`, detail: `Server Key：${notificationSettings.barkServerKey ? '已配置（不显示密钥）' : '未配置'} · 服务地址：${notificationSettings.barkEndpoint || 'https://api.day.app'}` },
            { label: `通知偏好：额度不足${notificationSettings.notifyQuota === false ? '关闭' : '开启'} · 请求异常${notificationSettings.notifyErrors === false ? '关闭' : '开启'}` },
            { label: `站内通知：${notifications.length} 条（未读 ${unreadNotifications} 条）`, detail: notificationsResult.status === 'rejected' ? `通知列表读取失败：${notificationsResult.reason.message || '未知错误'}` : '当前仅汇总最近 50 条。' },
            ...(notificationResult.status === 'rejected' ? [{ label: `通知设置读取失败：${notificationResult.reason.message || '未知错误'}` }] : []),
          ] },
          { title: '我的通知', tableMinWidth: 60, columns: [
            { key: 'state', label: '状态', ratio: 0.12 },
            { key: 'title', label: '标题', ratio: 0.28 },
            { key: 'body', label: '内容', ratio: 0.42 },
            { key: 'time', label: '时间', ratio: 0.18 },
          ], rows: notifications.length ? notifications.map(item => ({
            label: `${item.read_at ? '已读' : '未读'} · ${item.title || '通知'}`,
            detail: `${item.body || ''}${item.created_at ? ` · ${formatTime(item.created_at)}` : ''}`,
            hideDetail: true,
            cellColors: { state: item.read_at ? 'dim' : 'amber', title: item.read_at ? 'dim' : 'fg', body: 'mute', time: 'dim' },
            cells: { state: item.read_at ? '已读' : '● 未读', title: item.title || '通知', body: item.body || '—', time: item.created_at ? formatTime(item.created_at) : '—' },
            run: async ctx => {
              const choice = await ctx.choose('通知操作', [
                ...(item.read_at ? [] : [{ label: '标记已读', value: 'read' }]),
                { label: '删除通知', value: 'delete' },
              ]);
              if (!choice) return;
              if (choice === 'read') await api(`/api/user/notifications/${encodeURIComponent(item.id)}/read`, { method: 'PUT', body: {} });
              if (choice === 'delete') {
                if (!await ctx.confirm('删除通知', `删除「${item.title || '通知'}」？`)) return;
                await api(`/api/user/notifications/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
              }
              ctx.notify(choice === 'read' ? '通知已标记为已读。' : '通知已删除。');
              await ctx.refresh();
            },
          })) : [{ label: notificationsResult.status === 'rejected' ? '站内通知暂不可用。' : '暂无通知。' }] },
          { title: 'API 签名', description: '签名会按用户设置注入 AI 回复；API Key 可单独继承或覆盖。', hideRows: true, cardPickTitle: 'API 签名', cards: [
            { ...kpiCard({ label: 'AI 回复签名', value: signatureData.enabled ? '已启用' : '已关闭', detail: `模板：${text(signatureData.template, '未设置模板')}`, borderFg: signatureData.enabled ? 'sage' : 'line', valueFg: signatureData.enabled ? 'sage' : 'mute', extraLines: [{ spans: [{ text: '[ Enter 编辑签名 ]', fg: 'rose' }] }] }), run: editSignatureAction.run },
            ...(sigVariables ? [kpiCard({ label: '可用变量', value: `${signatureData.defaults.variables.length} 个`, detail: sigVariables, borderFg: 'line', valueFg: 'fg' })] : []),
          ], rows: [
            { label: `AI 回复签名：${signatureData.enabled ? '已启用' : '已关闭'}` },
            { label: '签名模板', detail: text(signatureData.template, '未设置模板') },
            ...(sigVariables ? [{ label: `可用变量：${sigVariables}` }] : []),
            ...(signature.status === 'rejected' ? [{ label: signature.reason.message || '签名设置暂不可用' }] : []),
          ] },
          { title: '插件授权', description: '控制已安装插件可读取的个人数据范围。', hideRows: true, cardPickTitle: '插件授权', cards: [
            { ...kpiCard({ label: '插件偏好授权', value: pluginOptedIn ? '已授权' : '未授权', detail: pluginOptedIn ? '拥有 preferences:read 权限的插件可读取偏好' : '插件无法读取个人偏好', borderFg: pluginOptedIn ? 'sage' : 'line', valueFg: pluginOptedIn ? 'sage' : 'mute', extraLines: [{ spans: [{ text: `[ Enter ${pluginOptedIn ? '关闭授权' : '允许授权'} ]`, fg: 'rose' }] }] }), run: togglePluginOptinAction.run },
          ], rows: [
            { label: `允许插件读取我的偏好：${pluginOptedIn ? '已授权' : '未授权'}`, detail: '开启后，声明 preferences:read 权限的插件可通过接口读取你的界面偏好；关闭后立即失效。' },
            ...(pluginOptinResult.status === 'rejected' ? [{ label: `授权状态读取失败：${pluginOptinResult.reason.message || '未知错误'}` }] : []),
          ] },
          { title: '事件通知', description: '客户端上报的事件可推送到站内通知与 Bark。', hideRows: true, cardPickTitle: '事件通知', cards: [
            { ...kpiCard({ label: '事件推送总开关', value: hookSettings.pushEnabled === true ? '已开启' : '已关闭', borderFg: hookSettings.pushEnabled === true ? 'sage' : 'line', valueFg: hookSettings.pushEnabled === true ? 'sage' : 'mute', extraLines: [{ spans: [{ text: `[ Enter ${hookSettings.pushEnabled ? '关闭' : '开启'} ]`, fg: 'rose' }] }] }), run: toggleHookPushAction.run },
            { ...kpiCard({ label: '合并推送', value: digestEnabled ? '已开启' : '已关闭', detail: digestEnabled ? `安静 ${digestWindow} 秒后合并成一条摘要` : '逐条推送，可能一次收到多条', borderFg: digestEnabled ? 'sage' : 'line', valueFg: digestEnabled ? 'sage' : 'mute', extraLines: [{ spans: [{ text: `[ Enter ${digestEnabled ? '关闭' : '开启'} ]`, fg: 'rose' }] }] }), run: toggleHookNotifyDigestAction.run },
            kpiCard({ label: '订阅客户端', value: harnessLabel, borderFg: 'line', valueFg: 'fg' }),
            kpiCard({ label: '订阅事件', value: hookEventsLabel, borderFg: 'line', valueFg: 'fg' }),
          ], rows: [
            { label: `事件推送总开关：${hookSettings.pushEnabled === true ? '已开启' : '已关闭'}` },
            { label: `合并推送：${digestEnabled ? `已开启（安静 ${digestWindow} 秒）` : '已关闭'}`, detail: digestEnabled ? '事件会合并成一条摘要，包含待处理/错误明细与工具调用次数。' : '每条匹配事件都会立即推送。' },
            { label: `客户端：${harnessLabel}` },
            { label: `事件：${hookEventsLabel}`, detail: '支持会话开始/结束、用户提问、工具调用/失败、权限拒绝、客户端通知、回复完成/中断、子代理开始/结束、压缩前后；留空表示全部。' },
            { label: `本地 Harness Hook：${managedHooks.length}/${localHooks.length} 已接入`, detail: `待上报 ${hookSpool.count} 条（${hookSpool.bytes} 字节）· ${hookSpool.dir || 'spool 目录未知'}\n${localHooks.map(item => `${item.name}：${item.managed ? '已接入' : item.detected ? '未接入' : '未检测到'}`).join(' · ')}` },
            ...(hookResult.status === 'rejected' ? [{ label: `事件通知设置读取失败：${hookResult.reason.message || '未知错误'}` }] : []),
          ] },
          { title: '安全设置', description: '双重认证（2FA）与通行密钥管理。', rows: [{ label: '打开独立安全设置页面', run: async ctx => { await ctx.navigate('security-settings'); } }] },
          { title: '网页专属设置', hideRows: true, cards: [
            kpiCard({ label: '全局代理池', value: '网页网络设置', detail: '管理员网页「设置 → 网络」配置，供应商启用代理池后生效', borderFg: 'line', valueFg: 'fg' }),
            kpiCard({ label: '界面背景与主题', value: '浏览器配置', detail: '壁纸上传及主题插件选择需要浏览器图形界面', borderFg: 'line', valueFg: 'fg' }),
            kpiCard({ label: 'API 签名预览', value: '网页即时预览', detail: 'TUI 显示签名模板；网页端支持实时变量渲染预览', borderFg: 'line', valueFg: 'fg' }),
          ], rows: [
            { label: '全局代理池（网页网络设置）', detail: '在管理员网页「设置 → 网络」配置订阅地址或手动代理；只有供应商选择“代理池”模式并启用后才生效，遇到 IP 限速时可自动切换代理。此处不读取或修改代理地址。' },
            { label: '界面背景与主题', detail: '壁纸上传及主题插件选择需要浏览器图形界面。' },
            { label: 'API 签名预览', detail: 'TUI 显示签名模板；依赖网页即时预览的变量渲染在此不支持。' },
          ] },
        ], actions: [
          togglePluginOptinAction,
          toggleHookPushAction,
          toggleHookNotifyDigestAction,
          { label: '选择事件推送范围', disabled: hookResult.status === 'rejected', run: async ctx => { if (hookResult.status === 'rejected') return; const harnesses = availableHarnesses; const events = availableEvents; const selectedHarnesses = new Set((hookSelection.harnesses || []).filter(value => value !== '*')); const selectedEvents = new Set((hookSelection.eventTypes || []).filter(value => value !== '*')); const selectSet = async (title, values, selected, labels) => { while (true) { const value = await ctx.choose(title, [...values.map(id => ({ label: `${selected.has(id) ? '☑' : '☐'} ${labels[id] || id}`, value: id })), { label: `完成选择（${selected.size} 项）`, value: '__done__' }], { description: '不选择任何项表示全部。' }); if (value === null) return false; if (value === '__done__') return true; if (selected.has(value)) selected.delete(value); else selected.add(value); } }; if (!await selectSet('选择接收事件的客户端', harnesses, selectedHarnesses, harnessNames)) return; if (!await selectSet('选择要推送的事件', events, selectedEvents, hookEventNames)) return; const nextHarnesses = [...selectedHarnesses]; const nextEvents = [...selectedEvents]; if (!await ctx.confirm('保存事件推送范围', `客户端：${nextHarnesses.length ? nextHarnesses.map(value => harnessNames[value]).join('、') : '全部'}\n事件：${nextEvents.length ? nextEvents.map(value => hookEventNames[value] || value).join('、') : '全部支持事件'}`)) return; await api('/api/user/hook-notify-rules/selection', { method: 'PUT', body: { harnesses: nextHarnesses, eventTypes: nextEvents } }); ctx.notify('事件推送范围已保存。'); await ctx.refresh(); } },
          { label: '安装本地 Harness Hook', disabled: localHooks.length === 0 || localHooks.every(item => item.managed), run: async ctx => {
            if (!localHooks.length) return;
            const id = await ctx.choose('选择要安装 Hook 的 Harness', localHooks.map(item => ({ label: `${item.name}（${item.managed ? '已接入' : item.detected ? '未接入' : '未检测到配置目录'}）`, value: item.id })));
            if (!id) return;
            const target = localHooks.find(item => item.id === id);
            if (target.managed) { ctx.notify(`${target.name} 已接入 CrewRouter Hook。`); return; }
            if (!await ctx.confirm('安装 Harness Hook', `将把 CrewRouter 上报 Hook 写入：\n${target.config_path}\n\n已有其他 Hook 会保留，修改前会创建备份。`)) return;
            const result = require('../../lib/hooks/adapters').installHooks(id, { dryRun: false });
            ctx.notify(result.wrote ? `已为 ${result.name} 安装 Harness Hook。` : `${result.name} 的 Hook 已是最新。`);
            await ctx.refresh();
          } },
          { label: '卸载本地 Harness Hook', disabled: managedHooks.length === 0, run: async ctx => {
            const id = await ctx.choose('选择要卸载 Hook 的 Harness', managedHooks.map(item => ({ label: item.name, value: item.id })));
            if (!id) return;
            const target = managedHooks.find(item => item.id === id);
            if (!await ctx.confirm('卸载 Harness Hook', `将只移除 CrewRouter 写入的 Hook：\n${target.config_path}`)) return;
            const result = require('../../lib/hooks/adapters').uninstallHooks(id, { dryRun: false });
            ctx.notify(result.wrote ? `已移除 ${result.name} 的 CrewRouter Hook。` : `${result.name} 没有需要移除的 Hook。`);
            await ctx.refresh();
          } },
          { label: '补发离线 Hook 事件', disabled: hookSpool.count === 0, run: async ctx => {
            const { flushSpool, clientSender } = require('../../lib/hooks/reporter');
            const result = await flushSpool({ send: clientSender(runtime) });
            ctx.notify(result.failed > 0 ? `补发失败：${result.error || '未知错误'}（剩余 ${result.count} 条）` : `已补发 ${result.sent} 条 Hook 事件。`);
            await ctx.refresh();
          } },
          editNotificationAction,
          { label: '发送测试 Bark 通知', disabled: notificationResult.status === 'rejected' || notificationSettings.barkEnabled !== true || !notificationSettings.barkServerKey, run: async ctx => { if (!await ctx.confirm('发送测试 Bark 通知', `将通过已配置的 Bark 服务发送一条测试消息到设备。\n服务地址：${notificationSettings.barkEndpoint || 'https://api.day.app'}`)) return; const result = await api('/api/user/notification-settings/test', { method: 'POST' }); await ctx.show('测试 Bark 通知', result.message || '测试通知已发送。'); } },
          { label: '清空站内通知', disabled: notifications.length === 0 || notificationsResult.status === 'rejected', run: async ctx => { if (!await ctx.confirm('清空站内通知', `将删除服务器保存的站内通知（当前最近 50 条中 ${notifications.length} 条）。此操作不可恢复。`)) return; await api('/api/user/notifications', { method: 'DELETE' }); ctx.notify('站内通知已清空。'); await ctx.refresh(); } },
          editSignatureAction,
          { label: '恢复默认签名模板', disabled: !signatureData.defaults || !signatureData.defaults.template, run: async ctx => {
            const template = String(signatureData.defaults?.template || '');
            if (!template) { await ctx.show('默认模板不可用', '服务器未返回默认签名模板。'); return; }
            if (!await ctx.confirm('恢复默认签名模板', `将把签名模板恢复为服务器默认值：\n${template}`)) return;
            await api('/api/user/signature', { method: 'PUT', body: { enabled: signatureData.enabled === true, template } });
            ctx.notify('签名模板已恢复为默认值。'); await ctx.refresh();
          } },
          editEmailAction,
          openBrowserAction,
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    });
