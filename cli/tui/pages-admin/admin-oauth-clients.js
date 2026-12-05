'use strict';
const { array, display, editOAuthClient } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-oauth-clients', label: 'OAuth 客户端', description: '供 OAuth 2.0 + PKCE 客户端使用；内置客户端和配置文件客户端只读。',
      async load(api) {
        const payload = await api('/api/admin/oauth-clients');
        const clients = array(payload && payload.clients);
        const scopes = array(payload && payload.scopes);
        const renderClient = client => {
          const source = ({ builtin: '内置', config: '配置文件', database: '数据库' })[client.source] || '未知来源';
          const type = client.type === 'confidential' ? '机密客户端' : '公共客户端';
          const redirects = client.allow_loopback_any_path ? '允许任意回环路径' : `${array(client.redirect_uris).length} 个回调地址`;
          return {
            label: display(client.name, type, source, client.enabled ? '启用' : '停用'),
            detail: display(`客户端 ID：${client.client_id}`, `权限：${array(client.scopes).join('、') || '无'}`, redirects, client.has_secret ? `密钥：已设置（前缀 ${client.secret_hint || '隐藏'}…）` : '密钥：不使用', `图标：${client.logo_uri || '默认图标'}`, client.description || '无说明'),
            run: async ctx => {
              const options = [{ label: '查看详情', value: 'detail' }];
              if (client.editable) options.push({ label: '编辑', value: 'edit' }, { label: '删除', value: 'delete' });
              if (client.editable && client.type === 'confidential') options.push({ label: '轮换密钥', value: 'rotate' });
              const choice = await ctx.choose(`OAuth 应用 · ${client.name}`, options);
              if (choice === 'detail') await ctx.show(`OAuth 应用 · ${client.name}`, `${type}\n来源：${source}\n客户端 ID：${client.client_id}\n权限：${array(client.scopes).join('、') || '无'}\n回调地址：${client.allow_loopback_any_path ? '任意回环路径' : array(client.redirect_uris).join('\n') || '无'}\n密钥：${client.has_secret ? `已设置（前缀 ${client.secret_hint || '隐藏'}…）` : '不使用'}\n图标：${client.logo_uri || '默认图标'}\n启用：${client.enabled ? '是' : '否'}\n说明：${client.description || '无'}`);
              if (choice === 'edit') await editOAuthClient(ctx, api, client, scopes);
              if (choice === 'delete') { if (!await ctx.confirm('删除 OAuth 应用', `${client.name}（${client.client_id}）\n关联授权码与全部令牌将立即失效。此操作不可撤销。`)) return; const result = await api(`/api/admin/oauth-clients/${encodeURIComponent(client.client_id)}`, { method: 'DELETE' }); ctx.notify(`OAuth 应用已删除；${result.revokedTokens || 0} 个令牌已失效。`); await ctx.refresh(); }
              if (choice === 'rotate') { if (!await ctx.confirm('轮换客户端密钥', `${client.name}\n旧密钥及关联令牌将立即失效，新密钥只显示一次。`)) return; const result = await api(`/api/admin/oauth-clients/${encodeURIComponent(client.client_id)}/rotate-secret`, { method: 'POST', body: {} }); await ctx.show('客户端密钥（仅显示一次）', `${result.warning || '请立即安全保存此密钥。'}\n\n${result.client_secret || ''}\n\n已失效令牌：${result.revokedTokens || 0}`); await ctx.refresh(); }
            },
          };
        };
        return { sections: [
          { title: 'OAuth 应用', description: `${clients.length} 个客户端 · ${scopes.length} 种可分配权限`, columns: [{ key: 'name', label: '应用' }, { key: 'type', label: '类型' }, { key: 'scopes', label: '权限 / 回调' }, { key: 'secret', label: '客户端密钥' }, { key: 'status', label: '状态' }, { key: 'actions', label: '操作' }], rows: clients.map(client => ({ ...renderClient(client), cells: { name: display(client.name, client.client_id), type: `${client.type === 'confidential' ? '机密客户端' : '公共客户端'} · ${({ builtin: '内置', config: '配置文件', database: '数据库' })[client.source] || '未知来源'}`, scopes: `${array(client.scopes).join(', ') || '无'} · ${client.allow_loopback_any_path ? '任意回环路径' : `${array(client.redirect_uris).length} 个回调`}`, secret: client.has_secret ? `已设置 ${client.secret_hint || ''}…` : '不使用', status: client.enabled ? '启用' : '停用', actions: client.editable ? '管理' : '只读' } })) },
          { title: '可分配权限', rows: scopes.map(scope => ({ label: scope.scope, detail: scope.description })) },
        ], actions: [
          { label: '新建 OAuth 应用', toolbar: true, run: ctx => editOAuthClient(ctx, api, null, scopes) },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
