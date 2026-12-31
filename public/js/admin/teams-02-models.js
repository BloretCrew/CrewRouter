(function (parts) {
  'use strict';
  Object.assign(parts, {
    _teamModelProviderKey(m) {
      return String(m.provider_id || m.provider || m.provider_name || 'unknown');
    },

    _teamModelProviderLabel(m) {
      return (m.provider_name && String(m.provider_name).trim())
        || (m.provider && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(m.provider) ? m.provider : '')
        || t('未知供应商');
    },

    _teamModelDisplayName(m) {
      return (m.upstream_model_id && String(m.upstream_model_id).trim())
        || (m.name && String(m.name).trim())
        || (m.alias && String(m.alias).trim())
        || t('未命名模型');
    },

    _groupTeamModelsByProvider(models) {
      const groups = new Map();
      (models || []).forEach(m => {
        const key = this._teamModelProviderKey(m);
        if (!groups.has(key)) {
          groups.set(key, {
            key,
            label: this._teamModelProviderLabel(m),
            providerId: m.provider_id || m.provider || '',
            providerEnabled: m.provider_enabled !== false,
            models: []
          });
        }
        groups.get(key).models.push(m);
      });
      return [...groups.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
    },

    _renderTeamModelLibraryItem(teamId, m) {
      const displayName = this._teamModelDisplayName(m);
      const modelId = m.model_id;
      const modelMult = window.ModelMultiplier.format(m.model_multiplier);
      const isDisabled = !m.enabled;
      const isProviderDisabled = m.provider_enabled === false;
      const seriesIconHtml = window.ModelIcon?.modelIconHtml(m, {
        className: 'ml-model-series-icon',
        escape: escapeHtml
      }) || '';
      const benchmarkRankings = window.BenchmarkRankings?.render
        ? window.BenchmarkRankings.render(m, { t, locale: document.documentElement.lang || undefined })
        : '';


      const safeModelId = String(modelId).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

      return `
        <div class="model-library-item admin-team-model-item ${isDisabled ? 'is-disabled' : ''}" data-model-id="${escapeHtml(modelId)}" style="cursor:default;${isDisabled ? 'opacity:0.72;' : ''}">
          <div class="model-library-item-info">
            <div class="model-library-item-name">
              ${seriesIconHtml}
              <span title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</span>
                          <div class="model-item-badges">
                ${renderProviderNameTag(m.provider_name || m.provider)}
                ${m.series ? `<span class="model-item-badge series">${escapeHtml(m.series)}</span>` : ''}
                ${isDisabled ? '<span class="blora-badge model-item-badge" data-variant="neutral">' + t('未启用') + '</span>' : '<span class="blora-badge model-item-badge" data-variant="success">' + t('已启用') + '</span>'}
                ${isProviderDisabled ? '<span class="blora-badge model-item-badge" data-variant="danger">' + t('供应商禁用') + '</span>' : ''}
              </div>
            </div>
            ${m.alias && m.alias !== displayName ? `<div class="model-library-item-desc">${escapeHtml(m.alias)}</div>` : ''}
            ${m.description ? `<div class="model-library-item-desc">${escapeHtml(m.description)}</div>` : ''}
            ${benchmarkRankings}
            <div class="model-library-item-price">
              <span class="model-price-item">
                <span class="model-price-label">${t('倍率')}</span>
                <span class="model-price-value">${modelMult}</span>
              </span>
              ${m.input_price_per_1k_tokens != null ? `
                <span class="model-price-item">
                  <span class="model-price-label">${t('输入')}</span>
                  <span class="model-price-value">¥${parseFloat(m.input_price_per_1k_tokens || 0).toFixed(4)}</span>
                </span>` : ''}
              ${m.output_price_per_1k_tokens != null ? `
                <span class="model-price-item">
                  <span class="model-price-label">${t('输出')}</span>
                  <span class="model-price-value">¥${parseFloat(m.output_price_per_1k_tokens || 0).toFixed(4)}</span>
                </span>` : ''}
            </div>
          </div>
          <div class="model-library-item-actions" style="margin-left:0;margin-top:10px;justify-content:flex-end;">
            <button class="blora-button ${m.enabled ? 'btn-secondary' : 'btn-primary'}"
              onclick="adminApp.toggleTeamModel(${teamId}, '${safeModelId}', ${!m.enabled})" data-variant="secondary" data-size="sm">
              ${m.enabled ? t('禁用') : t('启用')}
            </button>
          </div>
        </div>
      `;
    },

    renderTeamModels(teamId, teamModels) {
      const container = document.getElementById('teamModelsList');
      if (!container) return;

      this._teamModelsTeamId = teamId;
      this._teamModelsFlat = Array.isArray(teamModels) ? teamModels : (this._teamModelsFlat || []);
      this._teamModelProviderCollapsed = this._teamModelProviderCollapsed || {};

      const all = this._teamModelsFlat;
      this._updateTeamModelProviderFilter(all);

      if (!all.length) {
        setHTML(container, `
          <div class="empty-state model-library-empty" style="padding:48px 20px;text-align:center;">
            <span data-fluent-icon="box-32-regular" data-fluent-size="32" style="margin-bottom:16px;opacity:0.5;color:var(--muted-foreground)" aria-hidden="true"></span>
            <p style="font-size:15px;color:var(--muted-foreground);margin:0;">${t('暂无已启用模型')}</p>
            <p style="font-size:13px;color:var(--muted-foreground);margin:8px 0 0;opacity:0.7;">${t('请先在「模型管理」中启用模型')}</p>
          </div>`);
        const countEl = document.getElementById('teamModelListCount');
        if (countEl) countEl.textContent = '';
        const stickyCount = document.getElementById('adminTeamModelsStickyCount');
        if (stickyCount) stickyCount.textContent = '';
        return;
      }

      const q = this._searchQ('teamModelListSearchInput');
      const providerFilter = document.getElementById('teamModelProviderFilter')?.value || '';
      const statusFilter = document.getElementById('teamModelStatusFilter')?.value || '';

      let filtered = all;
      if (providerFilter) {
        filtered = filtered.filter(m => this._teamModelProviderKey(m) === providerFilter);
      }
      if (statusFilter === 'enabled') {
        filtered = filtered.filter(m => m.enabled);
      } else if (statusFilter === 'disabled') {
        filtered = filtered.filter(m => !m.enabled);
      }
      if (q) {
        filtered = filtered.filter(m => this._matchSearch(
          q,
          m.upstream_model_id,
          m.name,
          m.alias,
          m.provider_name,
          m.provider,
          m.series,
          m.description
        ));
      }

      const enabledTotal = all.filter(m => m.enabled).length;
      const enabledFiltered = filtered.filter(m => m.enabled).length;
      const countText = filtered.length === all.length
        ? `${t('共')}${all.length}${t('个 · 本 Team 已启用')}${enabledTotal}`
        : `${t('显示')}${filtered.length} / ${all.length}${t('· 已启用')}${enabledFiltered}`;
      const countEl = document.getElementById('teamModelListCount');
      if (countEl) countEl.textContent = countText;
      const stickyCount = document.getElementById('adminTeamModelsStickyCount');
      if (stickyCount) stickyCount.textContent = countText;
      this._syncAdminTeamModelsStickyControlsFromMain();

      if (!filtered.length) {
        setHTML(container, '<div class="empty-state" style="padding:40px;text-align:center;"><p style="color:var(--muted-foreground);margin:0;">' + t('未找到匹配的模型') + '</p></div>');
        return;
      }

      const groups = this._groupTeamModelsByProvider(filtered);
      const hasActiveFilter = !!(q || providerFilter || statusFilter);

      // 有筛选时默认展开匹配供应商；无筛选时保持折叠状态（首次默认折叠）
      setHTML(container, `
        <div class="model-library-team" data-team-id="${teamId}">
          <div class="model-library-team-content">
            ${groups.map((group) => {
              const collapsedKey = `${teamId}::${group.key}`;
              let collapsed = this._teamModelProviderCollapsed[collapsedKey];
              if (collapsed === undefined) {
                collapsed = !hasActiveFilter;
                this._teamModelProviderCollapsed[collapsedKey] = collapsed;
              } else if (hasActiveFilter) {
                collapsed = false;
              }
              const totalCount = group.models.length;
              const enabledCount = group.models.filter(m => m.enabled).length;
              // 全启用绿 / 全未启用红 / 半启用黄
              const countColor = totalCount === 0
                ? 'var(--muted-foreground)'
                : (enabledCount === 0
                  ? 'var(--destructive, var(--danger))'
                  : (enabledCount === totalCount ? 'var(--success)' : 'var(--warning)'));
              const countTitle = enabledCount === 0
                ? t('本供应商模型均未启用')
                : (enabledCount === totalCount ? t('本供应商模型已全部启用') : t('本供应商模型部分启用'));
              const safeCollapsedKey = String(collapsedKey).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
              const safeProviderKey = String(group.key).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
              return `
                <div class="model-library-provider ${collapsed ? 'collapsed' : ''} ${group.providerEnabled ? '' : 'provider-disabled'}"
                     data-team-provider-key="${escapeHtml(collapsedKey)}"
                     data-provider-key="${escapeHtml(group.key)}">
                  <div class="model-library-provider-header" onclick="adminApp.toggleTeamModelProvider('${safeCollapsedKey}')">
                    <div class="model-library-provider-title">
                      <span class="collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                      ${renderProviderNameTag(group.label)}
                      ${!group.providerEnabled ? '<span style="color:var(--destructive);font-size:11px;font-weight:500;">' + t('供应商已禁用') + '</span>' : ''}
                    </div>
                    <div class="model-library-provider-actions" onclick="event.stopPropagation()">
                      <button type="button" class="blora-button" style="padding:3px 8px;font-size:11px;"
                        title="${t('启用全部')}"
                        onclick="adminApp.batchToggleTeamModelsByProvider('${safeProviderKey}', true)" data-variant="primary" data-size="sm">${t('全部启用')}</button>
                      <button type="button" class="blora-button" style="padding:3px 8px;font-size:11px;"
                        title="${t('禁用全部')}"
                        onclick="adminApp.batchToggleTeamModelsByProvider('${safeProviderKey}', false)" data-variant="secondary" data-size="sm">${t('全部禁用')}</button>
                      <span class="provider-model-count" title="${countTitle}"
                        style="color:${countColor};font-weight:600;">${totalCount} ${t('个模型 ·')} ${enabledCount} ${t('启用')}</span>
                    </div>
                  </div>
                  <div class="model-library-list">
                    ${group.models.map(m => this._renderTeamModelLibraryItem(teamId, m)).join('')}
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `);
    },

    toggleTeamModelProvider(collapsedKey) {
      this._teamModelProviderCollapsed = this._teamModelProviderCollapsed || {};
      const next = !this._teamModelProviderCollapsed[collapsedKey];
      this._teamModelProviderCollapsed[collapsedKey] = next;
      const el = document.querySelector(`.model-library-provider[data-team-provider-key="${CSS.escape(collapsedKey)}"]`);
      if (el) el.classList.toggle('collapsed', next);
    },

    expandAllTeamModelProviders() {
      const teamId = this._teamModelsTeamId;
      if (!teamId) return;
      this._teamModelProviderCollapsed = this._teamModelProviderCollapsed || {};
      document.querySelectorAll('#teamModelsList .model-library-provider').forEach(el => {
        const key = el.getAttribute('data-team-provider-key');
        if (key) this._teamModelProviderCollapsed[key] = false;
        el.classList.remove('collapsed');
      });
    },

    collapseAllTeamModelProviders() {
      const teamId = this._teamModelsTeamId;
      if (!teamId) return;
      this._teamModelProviderCollapsed = this._teamModelProviderCollapsed || {};
      document.querySelectorAll('#teamModelsList .model-library-provider').forEach(el => {
        const key = el.getAttribute('data-team-provider-key');
        if (key) this._teamModelProviderCollapsed[key] = true;
        el.classList.add('collapsed');
      });
    },

    async toggleTeamModel(teamId, modelId, enabled) {
      try {
        const res = await fetch(`/api/admin/teams/${teamId}/models/${modelId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled })
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || t('操作失败'));
        }
        // 本地更新状态，避免整表刷新丢失折叠状态
        const row = (this._teamModelsFlat || []).find(m => String(m.model_id) === String(modelId));
        if (row) row.enabled = enabled;
        this.renderTeamModels(teamId, this._teamModelsFlat);
      } catch (e) { alert(e.message || t('操作失败')); }
    },

    _getFilteredTeamModels() {
      const all = this._teamModelsFlat || [];
      const q = this._searchQ('teamModelListSearchInput');
      const providerFilter = document.getElementById('teamModelProviderFilter')?.value || '';
      const statusFilter = document.getElementById('teamModelStatusFilter')?.value || '';

      let filtered = all;
      if (providerFilter) {
        filtered = filtered.filter(m => this._teamModelProviderKey(m) === providerFilter);
      }
      if (statusFilter === 'enabled') {
        filtered = filtered.filter(m => m.enabled);
      } else if (statusFilter === 'disabled') {
        filtered = filtered.filter(m => !m.enabled);
      }
      if (q) {
        filtered = filtered.filter(m => this._matchSearch(
          q, m.upstream_model_id, m.name, m.alias, m.provider_name, m.provider, m.series, m.description
        ));
      }
      return filtered;
    },

    async _batchToggleTeamModels(body, confirmMsg) {
      const teamId = this._teamModelsTeamId;
      if (!teamId) { alert(t('请先选择 Team')); return; }
      if (confirmMsg && !await confirm(confirmMsg)) return;

      try {
        const res = await fetch(`/api/admin/teams/${teamId}/models/batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('批量操作失败'));

        const updatedIds = new Set((data.modelIds || []).map(String));
        const nextEnabled = !!body.enabled;
        (this._teamModelsFlat || []).forEach(m => {
          if (updatedIds.has(String(m.model_id))) m.enabled = nextEnabled;
        });
        this.renderTeamModels(teamId, this._teamModelsFlat);

        const action = nextEnabled ? t('启用') : t('禁用');
        const cleared = data.cleared_keys ? `${t('，清理')}${data.cleared_keys}${t('个 Key 绑定')}` : '';
        alert(`${t('已')}${action} ${data.updated || 0}${t('个模型')}${cleared}`);
        return data;
      } catch (e) {
        alert(e.message || t('批量操作失败'));
      }
    },

    async batchToggleTeamModelsByProvider(providerKey, enabled) {
      if (!providerKey) return;
      const models = (this._teamModelsFlat || []).filter(m => this._teamModelProviderKey(m) === providerKey);
      if (!models.length) { alert(t('该供应商下没有可操作的模型')); return; }
      const label = this._teamModelProviderLabel(models[0]) || providerKey;
      const action = enabled ? t('启用') : t('禁用');
      // 优先用 provider 字段（服务端按 provider id / 名称匹配）
      const providerParam = models[0].provider_id || models[0].provider || providerKey;
      await this._batchToggleTeamModels(
        { enabled, provider: providerParam },
        `${t('确定对本 Team')}${action}${t('供应商「')}${label}${t('」下的')}${models.length}${t('个模型？')}`
      );
    },

    async batchToggleFilteredTeamModels(enabled) {
      const filtered = this._getFilteredTeamModels();
      if (!filtered.length) { alert(t('当前筛选结果为空')); return; }
      const action = enabled ? t('启用') : t('禁用');
      const modelIds = filtered.map(m => m.model_id);
      await this._batchToggleTeamModels(
        { enabled, modelIds },
        `${t('确定对本 Team')}${action}${t('当前筛选的')}${modelIds.length}${t('个模型？')}`
      );
    },

    async batchEnableTeamModelsByName() {
      const teamId = this._teamModelsTeamId;
      if (!teamId) { alert(t('请先选择 Team')); return; }

      const content = `
        <div style="display:grid;gap:12px;">
          <p style="margin:0;font-size:13px;color:var(--muted-foreground);line-height:1.5;">
            ${t('按关键字匹配模型的上游 ID、名称、别名或系列（不区分大小写），对本 Team 批量启用。')}
          </p>
          <div class="form-group" style="margin:0;">
            <label>${t('名称关键字')}</label>
            <input type="text" id="teamModelBatchNameInput" class="form-input" placeholder="${t('例如：claude、gpt-4、gemini')}" autofocus>
          </div>
          <div class="form-group" style="margin:0;">
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
              <input type="checkbox" id="teamModelBatchNameDisable" >
              <span>${t('改为批量禁用（取消勾选则为启用）')}</span>
            </label>
          </div>
        </div>
      `;
      const modal = Dialog.showModal({
        title: t('按名称批量启用/禁用'),
        content,
        footer: `<button class="blora-button" id="confirmTeamModelBatchName" data-variant="primary">${t('执行')}</button>`
      });

      const input = document.getElementById('teamModelBatchNameInput');
      if (input) {
        input.focus();
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') document.getElementById('confirmTeamModelBatchName')?.click();
        });
      }

      document.getElementById('confirmTeamModelBatchName').onclick = async () => {
        const namePattern = (document.getElementById('teamModelBatchNameInput')?.value || '').trim();
        if (!namePattern) { alert(t('请输入名称关键字')); return; }
        const enabled = !document.getElementById('teamModelBatchNameDisable')?.checked;
        const action = enabled ? t('启用') : t('禁用');
        // 预估匹配数（本地）
        const q = namePattern.toLowerCase();
        const preview = (this._teamModelsFlat || []).filter(m =>
          [m.upstream_model_id, m.name, m.alias, m.series].some(v => v && String(v).toLowerCase().includes(q))
        );
        if (!preview.length) { alert(t('没有匹配的模型')); return; }
        if (!await confirm(`${t('将对本 Team')}${action}${t('约')}${preview.length}${t('个匹配「')}${namePattern}${t('」的模型，是否继续？')}`)) return;
        modal.close();
        await this._batchToggleTeamModels({ enabled, namePattern });
      };
    },

    async showEditTeamModal(teamId) {
      try {
        const res = await fetch('/api/admin/teams');
        const teams = await res.json();
        if (!res.ok) throw new Error(t('加载 Team 信息失败'));
        const team = teams.find(t => Number(t.id) === Number(teamId));
        if (!team) { alert(t('Team 不存在')); return; }

        const content = `
          <div style="display:grid;gap:12px;">
            <div class="form-group">
              <label for="editTeamNameInput">${t('Team 名称')}</label>
              <input type="text" id="editTeamNameInput" class="form-input" value="${escapeHtml(team.name)}" maxlength="100" required>
            </div>
            <div class="form-group">
              <label>${t('描述')}</label>
              <textarea id="editTeamDescInput" class="form-input" rows="3">${escapeHtml(team.description || '')}</textarea>
            </div>
            <div class="form-group">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                <input type="checkbox" id="editTeamDefaultInput" ${team.is_default ? 'checked' : ''}>
                <span>${t('设为默认 Team（新用户自动加入）')}</span>
              </label>
            </div>
            <div class="form-group">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                <input type="checkbox" id="editTeamHideQuotaInput" ${team.hide_provider_quota ? 'checked' : ''}>
                <span>${t('隐藏供应商额度（本 Team 成员在模型库不显示供应商额度区块）')}</span>
              </label>
            </div>
            <div class="form-group" style="border-top:1px solid var(--border);padding-top:12px;">
              <label style="display:block;font-weight:600;margin-bottom:4px;">${t('临时额度福利（限额翻倍 / 自定义倍率）')}</label>
              <p style="margin:0 0 8px;font-size:12px;color:var(--muted-foreground);">${t('在指定日期区间（含首尾两天）内，本 Team 的限额额度按倍率放大；如 1月1日 到 1月3日 设置 2.5 倍，积分页会在原进度条下多显示 1.5 根进度条。')}</p>
              <div id="editTeamBonusesList" style="display:grid;gap:8px;margin-bottom:8px;"></div>
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                <input type="date" id="bonusStartDate" class="form-input" style="flex:1;min-width:140px;" aria-label="${t('开始日期')}">
                <span style="color:var(--muted-foreground);">~</span>
                <input type="date" id="bonusEndDate" class="form-input" style="flex:1;min-width:140px;" aria-label="${t('结束日期')}">
                <input type="number" id="bonusMultiplier" class="form-input" min="0.1" max="100" step="0.1" placeholder="${t('倍率 如 2 或 2.5')}" style="width:130px;" aria-label="${t('福利倍率')}">
                <button type="button" class="blora-button" id="addTeamBonusBtn" data-variant="secondary" data-size="sm">${t('添加福利')}</button>
              </div>
            </div>
          </div>
        `;
        const modal = Dialog.showModal({
          title: t('编辑 Team'),
          content: content,
          footer: `<button class="blora-button" id="confirmEditTeam" data-variant="primary">${t('保存')}</button>`
        });

        let draftBonuses = Array.isArray(team.quota_bonuses)
          ? team.quota_bonuses.map(b => ({ ...b }))
          : (typeof team.quota_bonuses === 'string' ? (() => { try { const p = JSON.parse(team.quota_bonuses); return Array.isArray(p) ? p : []; } catch { return []; } })() : []);
        const bonusesListEl = document.getElementById('editTeamBonusesList');
        const renderBonuses = () => {
          if (!bonusesListEl) return;
          bonusesListEl.innerHTML = draftBonuses.length ? draftBonuses.map((b, idx) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border:1px solid var(--border);border-radius:8px;">
              <span style="font-size:13px;">${escapeHtml(b.start_date)} ~ ${escapeHtml(b.end_date)} <strong style="margin-left:6px;">×${b.multiplier}</strong></span>
              <button type="button" class="blora-button" data-variant="danger" data-size="sm" data-bonus-idx="${idx}">${t('移除')}</button>
            </div>
          `).join('') : `<span style="font-size:12px;color:var(--muted-foreground);">${t('暂未配置临时福利')}</span>`;
          bonusesListEl.querySelectorAll('[data-bonus-idx]').forEach(btn => {
            btn.onclick = () => {
              draftBonuses.splice(Number(btn.dataset.bonusIdx), 1);
              renderBonuses();
            };
          });
        };
        renderBonuses();

        document.getElementById('addTeamBonusBtn').onclick = () => {
          const start_date = document.getElementById('bonusStartDate').value;
          const end_date = document.getElementById('bonusEndDate').value;
          const multiplier = Number(document.getElementById('bonusMultiplier').value);
          if (!start_date || !end_date || start_date > end_date) { alert(t('请选择有效的开始与结束日期')); return; }
          if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 100) { alert(t('福利倍率需大于 0 且不超过 100')); return; }
          draftBonuses.push({ start_date, end_date, multiplier: Math.round(multiplier * 10000) / 10000 });
          draftBonuses.sort((a, b) => a.start_date.localeCompare(b.start_date));
          document.getElementById('bonusMultiplier').value = '';
          renderBonuses();
        };

        document.getElementById('confirmEditTeam').onclick = async () => {
          const name = document.getElementById('editTeamNameInput').value.trim();
          const description = document.getElementById('editTeamDescInput').value.trim();
          const is_default = document.getElementById('editTeamDefaultInput').checked;
          const hide_provider_quota = document.getElementById('editTeamHideQuotaInput').checked;
          const quota_bonuses = draftBonuses;
          if (!name) { alert(t('名称不能为空')); return; }
          const saveBtn = document.getElementById('confirmEditTeam');
          saveBtn.disabled = true;
          try {
            const response = await fetch(`/api/admin/teams/${teamId}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name, description, is_default, hide_provider_quota, quota_bonuses })
            });
            if (!response.ok) {
              const error = await response.json().catch(() => ({}));
              alert(error.error || t('保存失败'));
              return;
            }
            modal.close();
            await this.loadTeams();
            await this.showTeamDetail(teamId);
          } catch (e) { alert(t('保存失败')); }
          finally { if (saveBtn.isConnected) saveBtn.disabled = false; }
        };
      } catch (e) { alert(t('加载 Team 信息失败')); }
    },

    async deleteTeam(teamId) {
      if (!await confirm(t('确定删除此 Team？成员将被移除但不会被删除。'))) return;
      try {
        await fetch(`/api/admin/teams/${teamId}`, { method: 'DELETE' });
        document.getElementById('teamDetailPanel').style.display = 'none';
        this.currentTeamId = null;
        this._syncAdminTeamModelsStickyVisibility(false);
        await this.loadTeams();
        this._initAdminTeamsStickyBar();
      } catch (e) { alert(t('删除失败')); }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
