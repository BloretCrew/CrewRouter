'use strict';
const { kpiCard, formatTime, array, display } = require('./shared');

const renderMessage = message => {
  const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
  const tools = array(message.tool_calls).map(call => `工具调用：${call.function?.name || call.name || '未知'}`).join('\n');
  const attachments = array(message.attachments).map(item => `附件：${item.filename || item.kind || '文件'}`).join('\n');
  return [`${message.role || 'unknown'}：${content || '（空）'}`, tools, attachments].filter(Boolean).join('\n');
};

module.exports = runtime => ({
  id: 'blora-agent', label: 'Blora Agent', description: '对话、图像、管理线程与待审批工具调用。',
  async load(api) {
    const isAdmin = runtime.client?.isAdmin === true;
    const modeOptions = [['chat', '对话'], ['imagine', '图像'], ...(isAdmin ? [['manage', '管理线程']] : [])];
    const requestedMode = runtime.bloraMode || 'chat';
    const mode = modeOptions.some(([value]) => value === requestedMode) ? requestedMode : 'chat';
    if (runtime.bloraMode !== mode) runtime.bloraMode = mode;
    let items = [];
    let loadError = null;
    try {
      if (mode === 'imagine') items = array(await api('/api/agent/images'));
      else if (mode === 'manage') items = array(await api('/api/agent/manage/threads'));
      else items = array(await api('/api/conversations'));
    } catch (error) {
      loadError = error;
    }

    const openManageThread = async (item, ctx) => {
      const detail = await api(`/api/agent/manage/threads/${encodeURIComponent(item.id)}`);
      const messages = array(detail.messages).map(renderMessage).join('\n\n');
      await ctx.show(`管理线程 · ${item.title || item.id}`, [
        detail.model_id && `模型：${detail.model_id}`,
        array(detail.attachments).length ? `附件：${array(detail.attachments).map(att => att.filename || att.kind || '文件').join('、')}` : '',
        messages || '暂无消息。',
      ].filter(Boolean).join('\n\n'));
      const approval = detail.approval && detail.approval.status === 'pending' ? detail.approval : null;
      if (!approval) return;
      const decision = await ctx.choose(`待审批 · ${approval.tool_name || '工具调用'}`, [
        { label: '允许执行', value: 'allow' },
        { label: '拒绝执行', value: 'deny' },
        { label: '稍后处理', value: 'later' },
      ], { description: String(JSON.stringify(approval.arguments || {}, null, 2)).slice(0, 1500) });
      if (decision !== 'allow' && decision !== 'deny') return;
      if (!await ctx.confirm(decision === 'allow' ? '允许工具调用' : '拒绝工具调用', `${approval.tool_name || '工具调用'}\n${approval.preview ? String(approval.preview).slice(0, 500) : ''}`)) return;
      try {
        await api(`/api/agent/manage/approvals/${encodeURIComponent(approval.id)}`, { method: 'POST', body: { decision, model: detail.model_id } });
      } catch (error) {
        // 审批接口以 SSE 流返回结果，CLI 可能无法按 JSON 解析；重新读取线程确认是否已处理。
        const refreshed = await api(`/api/agent/manage/threads/${encodeURIComponent(item.id)}`).catch(() => null);
        if (!refreshed || (refreshed.approval && refreshed.approval.status === 'pending')) throw error;
      }
      ctx.notify(decision === 'allow' ? '审批已允许。' : '审批已拒绝。');
      await ctx.refresh();
    };

    const rowsByMode = {
      chat: item => ({
        label: display(item.title || `对话 #${item.id}`, item.model),
        detail: display(item.updated_at && `更新 ${formatTime(item.updated_at)}`, item.created_at && `创建 ${formatTime(item.created_at)}`),
        run: async ctx => {
          const detail = await api(`/api/conversations/${encodeURIComponent(item.id)}`);
          const messages = array(detail.messages).map(renderMessage).join('\n\n');
          await ctx.show(`对话 · ${item.title || item.id}`, [
            detail.model && `模型：${detail.model}`,
            detail.system_prompt && `系统提示词：${String(detail.system_prompt).slice(0, 800)}`,
            messages || '暂无消息。',
          ].filter(Boolean).join('\n\n'));
        },
      }),
      imagine: item => ({
        label: display(String(item.prompt || '图片').slice(0, 60), item.model_id),
        detail: display(item.created_at && formatTime(item.created_at), item.url),
        run: async ctx => ctx.show('图像详情', [
          `提示词：${item.prompt || '—'}`,
          item.model_id && `模型：${item.model_id}`,
          item.size && `尺寸：${item.size}`,
          item.url && `图片地址：${item.url}`,
          item.created_at && `创建时间：${formatTime(item.created_at)}`,
        ].filter(Boolean).join('\n')),
      }),
      manage: item => ({
        label: display(item.title || `线程 #${item.id}`, item.model_id, item.approval_status === 'pending' ? '待审批' : ''),
        detail: display(item.updated_at && `更新 ${formatTime(item.updated_at)}`, item.created_at && `创建 ${formatTime(item.created_at)}`),
        run: ctx => openManageThread(item, ctx),
      }),
    };

    const rows = items.map(rowsByMode[mode]);
    const pendingApprovals = mode === 'manage' ? items.filter(item => item.approval_status === 'pending').length : 0;
    const failureHint = loadError && (loadError.statusCode === 404 || loadError.status === 404)
      ? '当前版本未启用该功能。'
      : loadError ? (loadError.message || '加载失败') : '';
    const modeLabel = modeOptions.find(([value]) => value === mode)?.[1] || '对话';

    return {
      sections: [{
        title: `Blora Agent · ${modeLabel}`,
        description: mode === 'manage' ? '管理线程可查看消息并处理待审批的工具调用；审批结果以服务端记录为准。' : mode === 'imagine' ? '图像历史记录与管理入口。' : '当前账号的对话历史。',
        cards: [kpiCard({ label: mode === 'imagine' ? '图片数' : mode === 'manage' ? '线程数' : '对话数', value: String(items.length), borderFg: 'rose', valueFg: 'rose' }), ...(mode === 'manage' ? [kpiCard({ label: '待审批', value: String(pendingApprovals), borderFg: pendingApprovals ? 'amber' : 'line', valueFg: pendingApprovals ? 'amber' : 'fg' })] : [])],
        actionLayout: 'chips',
        rows: rows.length ? rows : [{ label: failureHint || (mode === 'imagine' ? '还没有图片。' : mode === 'manage' ? '暂无管理线程。' : '还没有对话。') }],
      }],
      actions: [
        ...modeOptions.map(([value, label]) => ({ label: `${value === mode ? '● ' : '○ '}${label}`, run: async ctx => { runtime.bloraMode = value; await ctx.refresh(); } })),
        { label: '刷新', run: ctx => ctx.refresh() },
      ],
    };
  },
});