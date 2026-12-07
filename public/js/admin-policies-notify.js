'use strict';

Object.assign(AdminPoliciesApp.prototype, {
  async loadAnalytics() {
    const pane = this.pane('Analytics');
    if (!pane) return;
    this.loading(pane);
    try {
      const isGlobalAdmin = this.host?.user?.isAdmin === true;
      const [analytics, channels, rules] = await Promise.all([
        this._request('/api/admin/policies/analytics?range=7d&group_by=policy'),
        isGlobalAdmin ? this._request('/api/admin/policy-channels') : Promise.resolve([]),
        isGlobalAdmin ? this._request('/api/admin/policy-alert-rules') : Promise.resolve([]),
      ]);
      const totals = analytics.totals || {};
      const maxHits = Math.max(1, ...(analytics.rows || []).map(row => Number(row.hits) || 0));
      pane.innerHTML = `
        <div class="policy-quick-actions" style="margin-bottom:12px;">
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" id="policyReportBtn">${t('下载审计报告')}</button>
        </div>
        <div class="policy-stat-grid">
          ${this._statCard(t('7d 命中'), totals.hits || 0, t('策略命中总数'))}
          ${this._statCard(t('7d 拦截'), totals.blocked || 0, 'decision=block')}
          ${this._statCard(t('涉及成员'), totals.members || 0, t('去重成员数'))}
          ${this._statCard(t('平均耗时'), `${Number(totals.avg_eval_ms || 0).toFixed(2)} ms`, t('策略评估耗时'))}
        </div>
        <section class="policy-card">
          <h3>${t('Top 策略')}</h3>
          ${(analytics.rows || []).map(row => `<div class="policy-bar-row">
            <span>${this.esc(row.policy_name || row.group || '-')}</span>
            <div class="policy-bar"><span style="width:${Math.round((Number(row.hits) || 0) / maxHits * 100)}%"></span></div>
            <strong>${row.hits}</strong>
          </div>`).join('') || `<p class="policy-empty">${t('暂无数据')}</p>`}
        </section>
        <section class="policy-card">
          <div class="policy-card-head"><h3>${t('通知渠道')}</h3>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" id="addChannelBtn">${t('新建渠道')}</button>
          </div>
          <div class="blora-table-wrap"><table class="blora-table">
            <thead><tr><th>${t('名称')}</th><th>${t('类型')}</th><th>${t('最低级别')}</th><th>${t('状态')}</th><th>${t('操作')}</th></tr></thead>
            <tbody>${(channels || []).map(channel => `<tr>
              <td>${this.esc(channel.name)}</td><td>${this.esc(channel.type)}</td>
              <td>${this.esc(channel.min_severity)}</td>
              <td>${channel.enabled ? `<span class="blora-badge" data-variant="success">${t('启用')}</span>` : `<span class="blora-badge" data-variant="neutral">${t('停用')}</span>`}</td>
              <td class="policy-row-actions">
                <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-channel-test="${channel.id}">${t('测试')}</button>
                <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-channel-delete="${channel.id}">${t('删除')}</button>
              </td>
            </tr>`).join('') || `<tr><td colspan="5" class="policy-empty">${t('暂无渠道')}</td></tr>`}</tbody>
          </table></div>
        </section>
        <section class="policy-card">
          <div class="policy-card-head"><h3>${t('告警规则')}</h3>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" id="addRuleBtn">${t('新建规则')}</button>
          </div>
          <div class="blora-table-wrap"><table class="blora-table">
            <thead><tr><th>${t('名称')}</th><th>${t('事件')}</th><th>${t('级别')}</th><th>${t('渠道')}</th><th>${t('静默')}</th><th>${t('操作')}</th></tr></thead>
            <tbody>${(rules || []).map(rule => `<tr>
              <td>${this.esc(rule.name)}</td><td>${this.esc(rule.event_type)}</td><td>${this.esc(rule.severity)}</td>
              <td>${(rule.channel_ids || []).join(', ') || '-'}</td><td>${rule.silence_window_seconds}s</td>
              <td><button type="button" class="blora-button" data-variant="outline" data-size="sm" data-rule-delete="${rule.id}">${t('删除')}</button></td>
            </tr>`).join('') || `<tr><td colspan="6" class="policy-empty">${t('暂无规则')}</td></tr>`}</tbody>
          </table></div>
        </section>
      `;
      if (!isGlobalAdmin) {
        pane.querySelectorAll('.policy-card').forEach(card => {
          const title = card.querySelector('h3')?.textContent || '';
          if (title.includes('通知渠道') || title.includes('告警规则')) card.style.display = 'none';
        });
      }
      pane.querySelector('#addChannelBtn')?.addEventListener('click', () => this.openChannelDialog());
      pane.querySelector('#policyReportBtn')?.addEventListener('click', async () => {
        try {
          const report = await this._request('/api/admin/policies/report?range=30d');
          const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = `crewrouter-policy-report-${new Date().toISOString().slice(0, 10)}.json`;
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (error) { this.toast(error.message, 'error'); }
      });
      pane.querySelector('#addRuleBtn')?.addEventListener('click', () => this.openRuleDialog(channels || []));
      pane.querySelectorAll('[data-channel-test]').forEach(button => {
        button.addEventListener('click', async () => {
          try {
            const result = await this._request(`/api/admin/policy-channels/${button.dataset.channelTest}/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            this.toast(result.ok ? `${t('测试成功（')}${result.latency_ms}ms）` : `${t('测试失败：')}${result.error}`, result.ok ? 'success' : 'error');
          } catch (error) { this.toast(error.message, 'error'); }
        });
      });
      pane.querySelectorAll('[data-channel-delete]').forEach(button => {
        button.addEventListener('click', async () => {
          if (!window.confirm(t('删除该渠道？'))) return;
          try {
            await this._request(`/api/admin/policy-channels/${button.dataset.channelDelete}`, { method: 'DELETE' });
            await this.loadAnalytics();
          } catch (error) { this.toast(error.message, 'error'); }
        });
      });
      pane.querySelectorAll('[data-rule-delete]').forEach(button => {
        button.addEventListener('click', async () => {
          try {
            await this._request(`/api/admin/policy-alert-rules/${button.dataset.ruleDelete}`, { method: 'DELETE' });
            await this.loadAnalytics();
          } catch (error) { this.toast(error.message, 'error'); }
        });
      });
    } catch (error) {
      this.error(pane, error);
    }
  },

  openChannelDialog() {
    const dialog = Dialog.showModal({
      title: t('新建通知渠道'),
      width: 'min(600px, 96vw)',
      content: `
        <div class="policy-editor-grid">
          <label class="blora-field"><span class="blora-field__label">${t('名称')}</span><input class="blora-input" id="chName"></label>
          <label class="blora-field"><span class="blora-field__label">${t('类型')}</span>
            <select class="blora-select" id="chType">
              ${['webhook','feishu','wecom','dingtalk','slack','telegram','email','bark','syslog','otlp'].map(value => `<option value="${value}">${value}</option>`).join('')}
            </select>
          </label>
          <label class="blora-field"><span class="blora-field__label">${t('最低级别')}</span>
            <select class="blora-select" id="chSeverity"><option value="info">info</option><option value="warning" selected>warning</option><option value="critical">critical</option></select>
          </label>
        </div>
        <label class="blora-field"><span class="blora-field__label">${t('Webhook / 机器人 URL')}</span><input class="blora-input" id="chUrl" placeholder="https://..."></label>
        <div class="policy-editor-grid">
          <label class="blora-field"><span class="blora-field__label">Secret / Token / Key</span><input class="blora-input" id="chSecret"></label>
          <label class="blora-field"><span class="blora-field__label">${t('邮件收件人')}</span><input class="blora-input" id="chTo"></label>
          <label class="blora-field"><span class="blora-field__label">Telegram chat_id</span><input class="blora-input" id="chChat"></label>
          <label class="blora-field"><span class="blora-field__label">Syslog host</span><input class="blora-input" id="chHost"></label>
          <label class="blora-field"><span class="blora-field__label">${t('Syslog 端口')}</span><input class="blora-input" type="number" id="chPort" value="514"></label>
        </div>
        <p class="policy-hint">${t('Secret 会加密存储；URL 必须通过 SSRF 校验。')}</p>
      `,
      footer: `<button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('取消')}</button><button type="button" class="blora-button" data-variant="primary" id="chCreate">${t('创建')}</button>`,
    });
    dialog.element.querySelector('#chCreate')?.addEventListener('click', async () => {
      try {
        const config = {};
        const url = dialog.element.querySelector('#chUrl').value.trim();
        const secret = dialog.element.querySelector('#chSecret').value.trim();
        const to = dialog.element.querySelector('#chTo').value.trim();
        const chat = dialog.element.querySelector('#chChat').value.trim();
        if (url) config.url = url;
        if (secret) config.secret = secret;
        if (to) config.to = to;
        if (chat) config.chat_id = chat;
        const host = dialog.element.querySelector('#chHost').value.trim();
        const port = Number(dialog.element.querySelector('#chPort').value) || 514;
        if (host) { config.host = host; config.port = port; }
        await this._request('/api/admin/policy-channels', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: dialog.element.querySelector('#chName').value,
            type: dialog.element.querySelector('#chType').value,
            min_severity: dialog.element.querySelector('#chSeverity').value,
            config,
          }),
        });
        this.toast(t('渠道已创建'));
        dialog.close('created');
        await this.loadAnalytics();
      } catch (error) { this.toast(error.message, 'error'); }
    });
  },

  openRuleDialog(channels) {
    const dialog = Dialog.showModal({
      title: t('新建告警规则'),
      width: 'min(600px, 96vw)',
      content: `
        <div class="policy-editor-grid">
          <label class="blora-field"><span class="blora-field__label">${t('名称')}</span><input class="blora-input" id="ruleName" value="${t('策略告警')}"></label>
          <label class="blora-field"><span class="blora-field__label">${t('事件')}</span>
            <select class="blora-select" id="ruleEvent"><option value="hit">hit</option><option value="block">block</option><option value="suspend">suspend</option><option value="approval">approval</option><option value="appeal">appeal</option><option value="*">${t('全部')}</option></select>
          </label>
          <label class="blora-field"><span class="blora-field__label">${t('级别')}</span>
            <select class="blora-select" id="ruleSeverity"><option value="info">info</option><option value="warning" selected>warning</option><option value="critical">critical</option></select>
          </label>
          <label class="blora-field"><span class="blora-field__label">${t('静默秒数')}</span><input class="blora-input" type="number" id="ruleSilence" value="300"></label>
        </div>
        <fieldset class="policy-dimensions"><legend>${t('发送渠道')}</legend>
          ${(channels || []).map(channel => `<label class="policy-check"><input type="checkbox" data-rule-channel="${channel.id}"> ${this.esc(channel.name)}（${this.esc(channel.type)}）</label>`).join('') || `<p class="policy-hint">${t('请先创建渠道')}</p>`}
        </fieldset>
      `,
      footer: `<button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('取消')}</button><button type="button" class="blora-button" data-variant="primary" id="ruleCreate">${t('创建')}</button>`,
    });
    dialog.element.querySelector('#ruleCreate')?.addEventListener('click', async () => {
      try {
        const channelIds = [...dialog.element.querySelectorAll('[data-rule-channel]')].filter(input => input.checked).map(input => Number(input.dataset.ruleChannel));
        await this._request('/api/admin/policy-alert-rules', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: dialog.element.querySelector('#ruleName').value,
            event_type: dialog.element.querySelector('#ruleEvent').value,
            severity: dialog.element.querySelector('#ruleSeverity').value,
            silence_window_seconds: Number(dialog.element.querySelector('#ruleSilence').value),
            channel_ids: channelIds,
          }),
        });
        this.toast(t('规则已创建'));
        dialog.close('created');
        await this.loadAnalytics();
      } catch (error) { this.toast(error.message, 'error'); }
    });
  },

  async openLoginEvents() {
    try {
      const events = await this._request('/api/admin/policy-login-events?limit=100');
      Dialog.showModal({
        title: t('登录事件'),
        width: 'min(820px, 96vw)',
        content: `<div class="blora-table-wrap"><table class="blora-table">
          <thead><tr><th>${t('时间')}</th><th>${t('成员')}</th><th>${t('方式')}</th><th>${t('结果')}</th><th>MFA</th><th>IP</th><th>${t('原因')}</th></tr></thead>
          <tbody>${(events || []).map(event => `<tr>
            <td>${this.fmt(event.created_at)}</td>
            <td>${this.esc(event.username || event.user_id || '-')}</td>
            <td>${this.esc(event.method || '-')}</td>
            <td>${event.success ? `<span class="blora-badge" data-variant="success">${t('成功')}</span>` : `<span class="blora-badge" data-variant="danger">${t('失败')}</span>`}</td>
            <td>${event.mfa ? t('是') : t('否')}</td>
            <td>${this.esc(event.ip || '-')}</td>
            <td>${this.esc(event.reason || '-')}</td>
          </tr>`).join('') || `<tr><td colspan="7" class="policy-empty">${t('暂无登录事件')}</td></tr>`}</tbody>
        </table></div>`,
        footer: `<button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('关闭')}</button>`,
      });
    } catch (error) {
      this.toast(error.message, 'error');
    }
  },

  async loadClients() {
    const pane = this.pane('Clients');
    if (!pane) return;
    this.loading(pane);
    try {
      const data = await this._request('/api/admin/policy-clients?range=24h');
      pane.innerHTML = `
        <p class="policy-hint">${t('客户端识别依赖请求头与提示词指纹；自定义提示词或 UA 可能被识别为 unknown。建议先观察再禁止。')}</p>
        <div class="blora-table-wrap">
          <table class="blora-table">
            <thead><tr><th>${t('客户端')}</th><th>${t('24h 请求')}</th><th>Token</th><th>${t('命中')}</th><th>${t('拦截')}</th><th>${t('操作')}</th></tr></thead>
            <tbody>${(data.items || []).map(item => `<tr>
              <td><strong>${this.esc(item.label)}</strong><div class="policy-desc">${this.esc(item.request_source)}</div></td>
              <td>${item.requests || 0}</td><td>${item.tokens || 0}</td><td>${item.hits || 0}</td><td>${item.blocked || 0}</td>
              <td><button type="button" class="blora-button" data-variant="outline" data-size="sm" data-client-block="${this.esc(item.request_source)}">${t('禁止该客户端')}</button></td>
            </tr>`).join('') || `<tr><td colspan="6" class="policy-empty">${this.esc(this.t('暂无客户端数据'))}</td></tr>`}</tbody>
          </table>
        </div>
      `;
      pane.querySelectorAll('[data-client-block]').forEach(button => {
        button.addEventListener('click', () => this.openClientBlockDialog(button.dataset.clientBlock));
      });
    } catch (error) {
      this.error(pane, error);
    }
  },

  openClientBlockDialog(source) {
    const dialog = Dialog.showModal({
      title: `${t('禁止客户端「')}${source}」`,
      width: 'min(560px, 96vw)',
      content: `
        <label class="blora-field"><span class="blora-field__label">${t('作用域')}</span>
          <select class="blora-select" id="cbScopeType">
            <option value="team">Team</option><option value="global">${t('全局')}</option><option value="member">${t('成员')}</option>
          </select>
        </label>
        <label class="blora-field"><span class="blora-field__label">${t('作用对象')}</span>
          <select class="blora-select" id="cbScopeId"></select>
        </label>
        <p class="policy-hint">${t('条件：')}{"clients":["${this.esc(source)}"]}</p>
      `,
      footer: `
        <button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('取消')}</button>
        <button type="button" class="blora-button" data-variant="danger" id="cbConfirm">${t('创建禁止策略')}</button>
      `,
    });
    const el = dialog.element;
    const type = el.querySelector('#cbScopeType');
    const scope = el.querySelector('#cbScopeId');
    const refresh = () => {
      if (type.value === 'global') { scope.innerHTML = `<option value="">${t('全局')}</option>`; scope.disabled = true; return; }
      scope.disabled = false;
      const list = type.value === 'team' ? this._teams : this._users;
      scope.innerHTML = list.map(item => `<option value="${item.id}">${this.esc(item.name || item.username)}</option>`).join('');
    };
    type.addEventListener('change', refresh);
    refresh();
    el.querySelector('#cbConfirm')?.addEventListener('click', async () => {
      try {
        await this._request('/api/admin/policies', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: `${t('禁止使用')} ${source}`,
            description: `${t('由客户端管控一键创建：禁止')} ${source} ${t('客户端请求。')}`,
            scope_type: type.value,
            scope_id: type.value === 'global' ? null : Number(scope.value),
            effect: 'deny', action: 'block', priority: 900, category: 'client',
            status_code: 403, conditions: { clients: [source] }, enabled: true, status: 'published',
          }),
        });
        this.toast(t('禁止策略已创建'));
        dialog.close('created');
        await this.loadPolicies();
        await this.switchTab('policies');
      } catch (error) {
        this.toast(error.message, 'error');
      }
    });
  },

  async loadHits() {
    const pane = this.pane('Hits');
    if (!pane) return;
    this.loading(pane);
    try {
      const params = new URLSearchParams({ limit: '100' });
      if (this._hitFilters.request_source) params.set('request_source', this._hitFilters.request_source);
      if (this._hitFilters.decision) params.set('decision', this._hitFilters.decision);
      if (this._hitFilters.q) params.set('q', this._hitFilters.q);
      if (this._hitFilters.range !== 'all') {
        const hours = this._hitFilters.range === '7d' ? 168 : this._hitFilters.range === '30d' ? 720 : 24;
        params.set('from', new Date(Date.now() - hours * 3600 * 1000).toISOString());
      }
      const [data, clients] = await Promise.all([
        this._request(`/api/admin/policy-hits?${params.toString()}`),
        this._request('/api/admin/policy-clients?range=7d').catch(() => ({ items: [] })),
      ]);
      pane.innerHTML = `
        <div class="policy-filter-bar">
          <input type="search" class="blora-input" id="hitSearch" placeholder="搜索成员或策略" value="${this.esc(this._hitFilters.q)}">
          <select class="blora-select" id="hitSourceFilter">
            <option value="">${t('全部客户端')}</option>
            ${(clients.items || []).map(item => `<option value="${this.esc(item.request_source)}" ${this._hitFilters.request_source === item.request_source ? 'selected' : ''}>${this.esc(item.label)}</option>`).join('')}
          </select>
          <select class="blora-select" id="hitDecisionFilter">
            <option value="">${t('全部结果')}</option>
            <option value="block" ${this._hitFilters.decision === 'block' ? 'selected' : ''}>${t('拦截')}</option>
            <option value="allow" ${this._hitFilters.decision === 'allow' ? 'selected' : ''}>${t('放行/观察')}</option>
          </select>
          <select class="blora-select" id="hitRangeFilter">
            <option value="24h" ${this._hitFilters.range === '24h' ? 'selected' : ''}>${t('最近 24 小时')}</option>
            <option value="7d" ${this._hitFilters.range === '7d' ? 'selected' : ''}>${t('最近 7 天')}</option>
            <option value="30d" ${this._hitFilters.range === '30d' ? 'selected' : ''}>${t('最近 30 天')}</option>
            <option value="all" ${this._hitFilters.range === 'all' ? 'selected' : ''}>${t('全部')}</option>
          </select>
        </div>
        <div class="blora-table-wrap">
          <table class="blora-table">
            <thead><tr><th>${t('时间')}</th><th>${t('策略')}</th><th>${t('成员')}</th><th>${t('客户端')}</th><th>${t('模型')}</th><th>IP</th><th>${t('动作')}</th><th>${t('结果')}</th><th>${t('详情')}</th></tr></thead>
            <tbody>${(data.items || []).map(hit => `<tr>
              <td>${this.fmt(hit.created_at)}</td>
              <td>${this.esc(hit.policy_name || (hit.reason === 'member_suspended' ? t('成员暂停') : '-'))}</td>
              <td>${this.esc(hit.username || hit.user_id || '-')}</td>
              <td>${this.esc(hit.request_source || '-')}</td>
              <td>${this.esc(hit.requested_model || '-')}</td>
              <td>${this.esc(hit.ip || '-')}</td>
              <td>${this.esc(hit.action)}</td>
              <td>${hit.decision === 'block' ? `<span class="blora-badge" data-variant="danger">${t('拦截')}</span>` : `<span class="blora-badge" data-variant="neutral">${t('放行')}</span>`}</td>
              <td><button type="button" class="blora-button" data-variant="outline" data-size="sm" data-hit-detail="${hit.id}">${t('查看')}</button></td>
            </tr>`).join('') || `<tr><td colspan="9" class="policy-empty">${this.esc(this.t('暂无命中记录'))}</td></tr>`}</tbody>
          </table>
        </div>
        <p class="policy-summary">${t('共')} ${data.total || 0} ${t('条记录')}</p>
      `;
      let timer = null;
      pane.querySelector('#hitSearch')?.addEventListener('input', event => {
        clearTimeout(timer);
        timer = setTimeout(() => { this._hitFilters.q = event.target.value.trim(); this.loadHits(); }, 300);
      });
      pane.querySelector('#hitSourceFilter')?.addEventListener('change', event => { this._hitFilters.request_source = event.target.value; this.loadHits(); });
      pane.querySelector('#hitDecisionFilter')?.addEventListener('change', event => { this._hitFilters.decision = event.target.value; this.loadHits(); });
      pane.querySelector('#hitRangeFilter')?.addEventListener('change', event => { this._hitFilters.range = event.target.value; this.loadHits(); });
      pane.querySelectorAll('[data-hit-detail]').forEach(button => {
        button.addEventListener('click', async () => {
          try {
            const hit = await this._request(`/api/admin/policy-hits/${button.dataset.hitDetail}`);
            Dialog.showModal({
              title: t('命中详情'),
              width: 'min(760px, 96vw)',
              content: `<pre class="policy-json">${this.esc(JSON.stringify(hit, null, 2))}</pre>`,
              footer: `<button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('关闭')}</button>`,
            });
          } catch (error) {
            this.toast(error.message, 'error');
          }
        });
      });
    } catch (error) {
      this.error(pane, error);
    }
  },

  async loadSettings() {
    const pane = this.pane('Settings');
    if (!pane) return;
    this.loading(pane);
    try {
      const data = await this._request('/api/admin/policy-settings');
      const settings = data.global || {};
      this._settings = data;
      const dimensions = new Set(settings.allowlist_dimensions || []);
      pane.innerHTML = `
        <div class="policy-settings-grid">
          <label class="blora-field"><span class="blora-field__label">${t('执行模式')}</span>
            <select class="blora-select" id="psMode">
              <option value="enforce" ${settings.enforcement_mode !== 'shadow' ? 'selected' : ''}>${t('强制执行')}</option>
              <option value="shadow" ${settings.enforcement_mode === 'shadow' ? 'selected' : ''}>${t('观察模式（只记录）')}</option>
            </select>
          </label>
          <label class="blora-field"><span class="blora-field__label">${t('失败模式')}</span>
            <select class="blora-select" id="psFailMode">
              <option value="open" ${settings.fail_mode !== 'closed' ? 'selected' : ''}>${t('失败放行（open）')}</option>
              <option value="closed" ${settings.fail_mode === 'closed' ? 'selected' : ''}>${t('失败拒绝（closed）')}</option>
            </select>
          </label>
          <label class="blora-field"><span class="blora-field__label">${t('命中保留天数')}</span>
            <input class="blora-input" type="number" id="psRetention" min="1" max="3650" value="${settings.hit_retention_days || 90}">
          </label>
          <label class="blora-field"><span class="blora-field__label">${t('默认时区')}</span>
            <input class="blora-input" id="psTimezone" value="${this.esc(settings.default_timezone || 'Asia/Shanghai')}">
          </label>
        </div>
        <fieldset class="policy-dimensions">
          <legend>${t('白名单维度（开启后，未匹配到 allow 规则的请求会被拦截）')}</legend>
          ${['clients','models','providers','ips','protocols'].map(value => `<label class="policy-check"><input type="checkbox" data-dimension="${value}" ${dimensions.has(value) ? 'checked' : ''}> ${value}</label>`).join('')}
        </fieldset>
        <div class="policy-settings-grid">
          <label class="policy-check"><input type="checkbox" id="psNotifyAdmins" ${settings.notify_admins !== false ? 'checked' : ''}> ${t('命中时通知管理员')}</label>
          <label class="policy-check"><input type="checkbox" id="psNotifyMember" ${settings.notify_member !== false ? 'checked' : ''}> ${t('命中时通知被拦截成员')}</label>
        </div>
        <div class="policy-quick-actions">
          <button type="button" class="blora-button" data-variant="primary" id="psSaveBtn">${t('保存设置')}</button>
          ${this.host?.user?.isAdmin === true ? `<button type="button" class="blora-button" data-variant="outline" id="psKillBtn">${settings.kill_switch ? t('解除紧急停止') : t('紧急停止全部策略')}</button>` : ''}
        </div>
        <p class="policy-hint">${t('紧急停止会立即放行所有请求；恢复后策略重新生效。多进程实例最多 10 秒内感知。')}</p>
      `;
      pane.querySelector('#psSaveBtn')?.addEventListener('click', async () => {
        try {
          const allowlist = [...pane.querySelectorAll('[data-dimension]')].filter(input => input.checked).map(input => input.dataset.dimension);
          await this._request('/api/admin/policy-settings', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              team_id: this.host?.user?.isAdmin === true ? null : (this._settings?.team?.team_id ?? null),
              enforcement_mode: pane.querySelector('#psMode').value,
              fail_mode: pane.querySelector('#psFailMode').value,
              hit_retention_days: Number(pane.querySelector('#psRetention').value),
              default_timezone: pane.querySelector('#psTimezone').value.trim() || 'Asia/Shanghai',
              allowlist_dimensions: allowlist,
              notify_admins: pane.querySelector('#psNotifyAdmins').checked,
              notify_member: pane.querySelector('#psNotifyMember').checked,
            }),
          });
          this.toast(t('策略设置已保存'));
          await this.loadSettings();
        } catch (error) {
          this.toast(error.message, 'error');
        }
      });
      pane.querySelector('#psKillBtn')?.addEventListener('click', () => this.toggleKillSwitch(settings.kill_switch));
    } catch (error) {
      this.error(pane, error);
    }
  },

  async toggleKillSwitch(current) {
    try {
      const enabled = current === undefined ? !(this._settings?.global?.kill_switch) : !current;
      if (enabled && !window.confirm(t('紧急停止会立即放行所有请求，确定继续？'))) return;
      await this._request('/api/admin/policy-settings/kill-switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      this.toast(enabled ? t('已紧急停止全部策略') : t('已恢复策略执行'));
      await this.loadOverview();
      if (this.tab === 'settings') await this.loadSettings();
    } catch (error) {
      this.toast(error.message, 'error');
    }
  },

  openSimulator() {
    const dialog = Dialog.showModal({
      title: t('策略模拟器'),
      width: 'min(720px, 96vw)',
      content: `
        <p class="policy-hint">${t('对单条策略草稿进行匹配预览，不会写入命中记录。')}</p>
        <label class="blora-field"><span class="blora-field__label">${t('策略条件 JSON')}</span>
          <textarea class="blora-textarea" id="simConditions" rows="10" spellcheck="false">${this.esc(JSON.stringify({ clients: ['claude_code'] }, null, 2))}</textarea>
        </label>
        <div class="policy-editor-grid">
          <input class="blora-input" id="simClient" value="claude_code" aria-label="${t('客户端')}">
          <input class="blora-input" id="simModel" value="claude-fable-5" aria-label="${t('模型')}">
          <input class="blora-input" id="simIp" value="203.0.113.9" aria-label="IP">
          <input class="blora-input" id="simPrompt" value="" placeholder="${t('提示词（可选）')}" aria-label="${t('提示词')}">
        </div>
        <button type="button" class="blora-button" data-variant="secondary" data-size="sm" id="simRun">${t('运行')}</button>
        <pre class="policy-preview-result" id="simResult"></pre>
      `,
      footer: `<button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('关闭')}</button>`,
    });
    const root = dialog.element;
    root.querySelector('#simRun')?.addEventListener('click', async () => {
      const resultEl = root.querySelector('#simResult');
      try {
        const conditions = JSON.parse(root.querySelector('#simConditions').value || '{}');
        const result = await this._request('/api/admin/policies/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            policy: { name: t('模拟策略'), scope_type: 'team', scope_id: this._teams[0]?.id || 1, effect: 'deny', action: 'block', conditions },
            sample: {
              client: root.querySelector('#simClient').value,
              model: root.querySelector('#simModel').value,
              ip: root.querySelector('#simIp').value,
              prompt: root.querySelector('#simPrompt').value,
              at: new Date().toISOString(),
            },
          }),
        });
        resultEl.textContent = JSON.stringify(result, null, 2);
      } catch (error) {
        resultEl.textContent = error.message;
      }
    });
  }
});
