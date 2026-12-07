'use strict';

Object.assign(AdminPoliciesApp.prototype, {
  openEditor(policy = null) {
    const draft = policy || {
      name: '', description: '', scope_type: 'team', scope_id: this._teams[0]?.id || '',
      effect: 'deny', action: 'block', priority: 100, category: 'combined',
      conditions: {}, action_options: {}, ladder: [], status_code: 403,
      notify_channels: { inapp: true, webhook: false, email: false }, enabled: true,
      status: 'published', auto_publish_at: null,
    };
    const dialog = Dialog.showModal({
      title: policy ? t('编辑策略') : t('新建策略'),
      width: 'min(960px, 96vw)',
      content: `
        <div class="policy-editor">
          <div class="policy-editor-grid">
            <label class="blora-field"><span class="blora-field__label">${t('名称')}</span>
              <input class="blora-input" id="peName" maxlength="120" value="${this.esc(draft.name)}">
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('分类')}</span>
              <select class="blora-select" id="peCategory">
                ${['client','identity','model','provider','network','time','usage','capacity','content','session','combined']
                  .map(value => `<option value="${value}" ${draft.category === value ? 'selected' : ''}>${value}</option>`).join('')}
              </select>
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('作用域')}</span>
              <select class="blora-select" id="peScopeType">
                <option value="global" ${draft.scope_type === 'global' ? 'selected' : ''}>${t('全局')}</option>
                <option value="team" ${draft.scope_type === 'team' ? 'selected' : ''}>Team</option>
                <option value="member" ${draft.scope_type === 'member' ? 'selected' : ''}>${t('成员')}</option>
              </select>
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('作用对象')}</span>
              <select class="blora-select" id="peScopeId"></select>
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('效果')}</span>
              <select class="blora-select" id="peEffect">
                <option value="deny" ${draft.effect === 'deny' ? 'selected' : ''}>${t('禁止')}</option>
                <option value="allow" ${draft.effect === 'allow' ? 'selected' : ''}>${t('允许（白名单）')}</option>
              </select>
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('动作')}</span>
              <select class="blora-select" id="peAction">
                ${['block','warn','shadow','notify','throttle','queue','downgrade','approval','suspend','revoke_key','custom']
                  .map(value => `<option value="${value}" ${draft.action === value ? 'selected' : ''}>${value}</option>`).join('')}
              </select>
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('优先级（越大越优先）')}</span>
              <input class="blora-input" type="number" id="pePriority" min="0" max="1000" value="${draft.priority}">
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('状态码')}</span>
              <select class="blora-select" id="peStatusCode">
                <option value="403" ${Number(draft.status_code) === 403 ? 'selected' : ''}>403 Forbidden</option>
                <option value="429" ${Number(draft.status_code) === 429 ? 'selected' : ''}>429 Too Many Requests</option>
              </select>
            </label>
          </div>
          <label class="blora-field"><span class="blora-field__label">${t('描述')}</span>
            <input class="blora-input" id="peDescription" maxlength="4000" value="${this.esc(draft.description || '')}">
          </label>
          <div class="policy-quick-conditions">
            <span>${t('快速添加：')}</span>
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-quick-condition="client">${t('客户端')}</button>
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-quick-condition="model">${t('模型')}</button>
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-quick-condition="ip">IP</button>
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-quick-condition="time">${t('工作时间')}</button>
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-quick-condition="usage">${t('每日用量')}</button>
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-quick-condition="tools">${t('MCP 工具')}</button>
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-quick-condition="login">${t('登录 MFA')}</button>
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-quick-condition="output">${t('输出关键词')}</button>
          </div>
          <label class="blora-field"><span class="blora-field__label">${t('条件 JSON')}</span>
            <textarea class="blora-textarea" id="peConditions" rows="10" spellcheck="false">${this.esc(JSON.stringify(draft.conditions || {}, null, 2))}</textarea>
          </label>
          <div class="policy-editor-grid">
            <label class="blora-field"><span class="blora-field__label">${t('分组')}</span>
              <select class="blora-select" id="peGroup">
                <option value="">${t('无分组')}</option>
                ${(this._groups || []).map(group => `<option value="${group.id}" ${Number(draft.group_id) === Number(group.id) ? 'selected' : ''}>${this.esc(group.name)}</option>`).join('')}
              </select>
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('标签（逗号分隔）')}</span>
              <input class="blora-input" id="peTags" value="${this.esc((draft.tags || []).join(', '))}">
            </label>
          </div>
          <div class="policy-editor-grid">
            <label class="blora-field"><span class="blora-field__label">${t('状态')}</span>
              <select class="blora-select" id="peStatus">
                <option value="draft" ${draft.status === 'draft' ? 'selected' : ''}>${t('草稿')}</option>
                <option value="published" ${draft.status === 'published' || !draft.status ? 'selected' : ''}>${t('已发布')}</option>
                <option value="archived" ${draft.status === 'archived' ? 'selected' : ''}>${t('已归档')}</option>
              </select>
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('定时发布（本地）')}</span>
              <input class="blora-input" type="datetime-local" id="peAutoPublish" value="${this._localInput(draft.auto_publish_at)}">
            </label>
          </div>
          <div class="policy-editor-grid">
            <label class="blora-field"><span class="blora-field__label">${t('限速毫秒')}</span>
              <input class="blora-input" type="number" id="peThrottleMs" value="${draft.action_options?.throttle_ms ?? ''}">
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('排队等待毫秒')}</span>
              <input class="blora-input" type="number" id="peQueueWaitMs" value="${draft.action_options?.queue_wait_ms ?? ''}">
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('并发上限')}</span>
              <input class="blora-input" type="number" id="peQueueMax" value="${draft.action_options?.queue_max ?? ''}">
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('降级模型')}</span>
              <input class="blora-input" id="peDowngradeTo" value="${this.esc(draft.action_options?.downgrade_to || '')}">
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('暂停秒数')}</span>
              <input class="blora-input" type="number" id="peSuspendSeconds" value="${draft.action_options?.suspend_seconds ?? ''}">
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('策略 RPM')}</span>
              <input class="blora-input" type="number" id="peRpm" value="${draft.action_options?.rpm ?? ''}">
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('策略 TPM')}</span>
              <input class="blora-input" type="number" id="peTpm" value="${draft.action_options?.tpm ?? ''}">
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('自定义消息')}</span>
              <input class="blora-input" id="peCustomMessage" value="${this.esc(draft.action_options?.custom_message || '')}">
            </label>
          </div>
          <div class="policy-editor-grid">
            <label class="blora-field"><span class="blora-field__label">${t('动作参数 JSON')}</span>
              <textarea class="blora-textarea" id="peOptions" rows="5" spellcheck="false">${this.esc(JSON.stringify(draft.action_options || {}, null, 2))}</textarea>
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('阶梯 JSON（可选）')}</span>
              <textarea class="blora-textarea" id="peLadder" rows="5" spellcheck="false">${this.esc(JSON.stringify(draft.ladder || [], null, 2))}</textarea>
            </label>
          </div>
          <div class="policy-editor-grid">
            <label class="blora-field"><span class="blora-field__label">${t('开始时间（本地）')}</span>
              <input class="blora-input" type="datetime-local" id="peStartsAt" value="${this._localInput(draft.starts_at)}">
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('结束时间（本地）')}</span>
              <input class="blora-input" type="datetime-local" id="peEndsAt" value="${this._localInput(draft.ends_at)}">
            </label>
          </div>
          <label class="policy-check"><input type="checkbox" id="peEnabled" ${draft.enabled !== false ? 'checked' : ''}> ${t('启用策略')}</label>
          <label class="policy-check"><input type="checkbox" id="peWebhook" ${draft.notify_channels?.webhook ? 'checked' : ''}> ${t('命中时发送 Webhook/告警渠道')}</label>
          <div class="policy-preview">
            <h4>${t('模拟预览')}</h4>
            <div class="policy-preview-grid">
              <input class="blora-input" id="peSampleClient" value="claude_code" aria-label="${t('客户端')}">
              <input class="blora-input" id="peSampleModel" value="claude-fable-5" aria-label="${t('模型')}">
              <input class="blora-input" id="peSampleIp" value="203.0.113.9" aria-label="IP">
              <input class="blora-input" id="peSampleTime" type="datetime-local" value="${this._localInput(new Date())}" aria-label="${t('时间')}">
            </div>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" id="pePreviewBtn">${t('运行预览')}</button>
            <pre class="policy-preview-result" id="pePreviewResult"></pre>
          </div>
        </div>
      `,
      footer: `
        <button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('取消')}</button>
        <button type="button" class="blora-button" data-variant="primary" id="peSaveBtn">${policy ? t('保存') : t('创建')}</button>
      `,
    });

    const el = dialog.element;
    const scopeType = el.querySelector('#peScopeType');
    const scopeId = el.querySelector('#peScopeId');
    const refreshScope = () => {
      const type = scopeType.value;
      if (type === 'global') {
        scopeId.innerHTML = `<option value="">${t('全局（所有团队）')}</option>`;
        scopeId.disabled = true;
        return;
      }
      scopeId.disabled = false;
      const list = type === 'team' ? this._teams : this._users;
      scopeId.innerHTML = list.map(item => `<option value="${item.id}" ${Number(item.id) === Number(draft.scope_id) ? 'selected' : ''}>${this.esc(item.name || item.username)}</option>`).join('');
    };
    scopeType.addEventListener('change', refreshScope);
    refreshScope();

    const quickSnippets = {
      client: { clients: ['claude_code'] },
      model: { models: ['claude-*'] },
      ip: { ips: ['10.0.0.0/8'] },
      time: {
        schedule: {
          timezone: 'Asia/Shanghai',
          weekly: {
            mon: [['09:00', '18:00']], tue: [['09:00', '18:00']],
            wed: [['09:00', '18:00']], thu: [['09:00', '18:00']],
            fri: [['09:00', '18:00']], sat: [], sun: [],
          },
          dates: [], exclude_dates: [],
        },
      },
      usage: { usage: { metric: 'requests', window: 'day', aggregate: 'member', gte: 100 } },
      tools: { tools: { names: ['mcp__github__*'] } },
      login: { login: { require_mfa: true } },
      output: { output: { contains: ['secret'] } },
    };
    el.querySelectorAll('[data-quick-condition]').forEach(button => {
      button.addEventListener('click', () => {
        const textarea = el.querySelector('#peConditions');
        try {
          const current = JSON.parse(textarea.value || '{}');
          Object.assign(current, quickSnippets[button.dataset.quickCondition] || {});
          textarea.value = JSON.stringify(current, null, 2);
        } catch (_) {
          this.toast(t('当前条件 JSON 无效，请先修正'), 'error');
        }
      });
    });

    el.querySelector('#pePreviewBtn')?.addEventListener('click', async () => {
      const resultEl = el.querySelector('#pePreviewResult');
      try {
        const payload = {
          policy: this._collectEditor(el, false),
          sample: {
            client: el.querySelector('#peSampleClient').value,
            model: el.querySelector('#peSampleModel').value,
            ip: el.querySelector('#peSampleIp').value,
            at: el.querySelector('#peSampleTime').value ? new Date(el.querySelector('#peSampleTime').value).toISOString() : new Date().toISOString(),
            semantics: 'primary',
          },
        };
        const result = await this._request('/api/admin/policies/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        resultEl.textContent = JSON.stringify(result, null, 2);
      } catch (error) {
        resultEl.textContent = error.message;
      }
    });

    el.querySelector('#peSaveBtn')?.addEventListener('click', async () => {
      const button = el.querySelector('#peSaveBtn');
      try {
        if (button.disabled) return;
        button.disabled = true;
        const payload = this._collectEditor(el, true);
        if (policy) {
          await this._request(`/api/admin/policies/${policy.id}`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
          });
          this.toast(t('策略已保存'));
        } else {
          await this._request('/api/admin/policies', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
          });
          this.toast(t('策略已创建'));
        }
        dialog.close('saved');
        await this.loadPolicies();
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        button.disabled = false;
      }
    });
  },

  _localInput(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const pad = num => String(num).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  },

  _collectEditor(el, forSave) {
    const parseJson = (id, fallback) => {
      const raw = el.querySelector(id)?.value?.trim();
      if (!raw) return fallback;
      try {
        return JSON.parse(raw);
      } catch (_) {
        throw new Error(`${id} ${t('不是合法 JSON')}`);
      }
    };
    const scopeType = el.querySelector('#peScopeType').value;
    const scopeIdValue = el.querySelector('#peScopeId').value;
    const startsAt = el.querySelector('#peStartsAt').value;
    const endsAt = el.querySelector('#peEndsAt').value;
    const autoPublish = el.querySelector('#peAutoPublish').value;
    const actionOptions = parseJson('#peOptions', {});
    const numberField = (id) => {
      const raw = el.querySelector(id)?.value;
      if (raw === '' || raw == null) return null;
      const value = Number(raw);
      return Number.isFinite(value) ? value : null;
    };
    for (const [id, key] of [
      ['#peThrottleMs', 'throttle_ms'], ['#peQueueWaitMs', 'queue_wait_ms'],
      ['#peQueueMax', 'queue_max'], ['#peSuspendSeconds', 'suspend_seconds'],
      ['#peRpm', 'rpm'], ['#peTpm', 'tpm'],
    ]) {
      const value = numberField(id);
      if (value != null) actionOptions[key] = value;
    }
    const downgradeTo = el.querySelector('#peDowngradeTo')?.value?.trim();
    if (downgradeTo) actionOptions.downgrade_to = downgradeTo;
    const customMessage = el.querySelector('#peCustomMessage')?.value?.trim();
    if (customMessage) actionOptions.custom_message = customMessage;
    const payload = {
      name: el.querySelector('#peName').value.trim(),
      description: el.querySelector('#peDescription').value,
      scope_type: scopeType,
      scope_id: scopeType === 'global' ? null : Number(scopeIdValue),
      effect: el.querySelector('#peEffect').value,
      action: el.querySelector('#peAction').value,
      priority: Number(el.querySelector('#pePriority').value),
      category: el.querySelector('#peCategory').value,
      status_code: Number(el.querySelector('#peStatusCode').value),
      conditions: parseJson('#peConditions', {}),
      action_options: actionOptions,
      ladder: parseJson('#peLadder', []),
      notify_channels: { inapp: true, webhook: el.querySelector('#peWebhook').checked, email: false },
      starts_at: startsAt ? new Date(startsAt).toISOString() : null,
      ends_at: endsAt ? new Date(endsAt).toISOString() : null,
      auto_publish_at: autoPublish ? new Date(autoPublish).toISOString() : null,
      status: el.querySelector('#peStatus')?.value || (forSave ? 'published' : 'draft'),
      group_id: el.querySelector('#peGroup')?.value ? Number(el.querySelector('#peGroup').value) : null,
      tags: (el.querySelector('#peTags')?.value || '').split(',').map(item => item.trim()).filter(Boolean).slice(0, 50),
      enabled: el.querySelector('#peEnabled').checked,
    };
    return payload;
  },

  async openTemplatePicker() {
    try {
      const templates = await this._request('/api/admin/policies/templates');
      const dialog = Dialog.showModal({
        title: t('从模板创建策略'),
        width: 'min(820px, 96vw)',
        content: `
          <div class="policy-template-toolbar">
            <label class="blora-field"><span class="blora-field__label">${t('作用域')}</span>
              <select class="blora-select" id="tplScopeType">
                <option value="team">Team</option><option value="global">${t('全局')}</option><option value="member">${t('成员')}</option>
              </select>
            </label>
            <label class="blora-field"><span class="blora-field__label">${t('作用对象')}</span>
              <select class="blora-select" id="tplScopeId"></select>
            </label>
          </div>
          <div class="policy-template-grid">
            ${templates.map(template => `<button type="button" class="policy-template-card" data-template="${this.esc(template.key)}">
              <strong>${this.esc(template.name)}</strong>
              <small>${this.esc(template.description)}</small>
              <span class="blora-badge" data-variant="info">${this.esc(template.category)}</span>
            </button>`).join('')}
          </div>
        `,
        footer: `<button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('关闭')}</button>`,
      });
      const el = dialog.element;
      const type = el.querySelector('#tplScopeType');
      const scope = el.querySelector('#tplScopeId');
      const refresh = () => {
        if (type.value === 'global') {
          scope.innerHTML = `<option value="">${t('全局')}</option>`;
          scope.disabled = true;
          return;
        }
        scope.disabled = false;
        const list = type.value === 'team' ? this._teams : this._users;
        scope.innerHTML = list.map(item => `<option value="${item.id}">${this.esc(item.name || item.username)}</option>`).join('');
      };
      type.addEventListener('change', refresh);
      refresh();
      el.querySelectorAll('[data-template]').forEach(card => {
        card.addEventListener('click', async () => {
          try {
            await this._request('/api/admin/policies/from-template', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                key: card.dataset.template,
                scope_type: type.value,
                scope_id: type.value === 'global' ? null : Number(scope.value),
              }),
            });
            this.toast(t('已从模板创建策略'));
            dialog.close('created');
            await this.loadPolicies();
            await this.switchTab('policies');
          } catch (error) {
            this.toast(error.message, 'error');
          }
        });
      });
    } catch (error) {
      this.toast(error.message, 'error');
    }
  }
});
