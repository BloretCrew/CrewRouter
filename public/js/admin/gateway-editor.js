// public/js/admin/gateway-editor.js — 网关系统向导与操作（添加/编辑/同步/启停/删除）。
(function (parts) {
  'use strict';
  const intervalOptions = [
    [3600, '每 1 小时'], [21600, '每 6 小时'], [43200, '每 12 小时'],
    [86400, '每 24 小时'], [604800, '每 7 天'],
  ];

  Object.assign(parts, {
    async showAddGatewayWizard(source = 'panel') {
      return this._openGatewayEditor(null, source);
    },

    async editGatewayById(gatewayId, source = 'panel') {
      try {
        const res = await fetch(`/api/admin/gateways/${encodeURIComponent(gatewayId)}`);
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          this.showToast(err.error || t('网关不存在'), 'error');
          return;
        }
        const gateway = await res.json();
        await this._openGatewayEditor(gateway, source);
      } catch (error) {
        this.showToast(t('加载网关详情失败') + ': ' + error.message, 'error');
      }
    },

    async _openGatewayEditor(existing, source = 'panel') {
      const self = this;
      const isEdit = !!existing;
      const options = existing?.options || {};
      const selectedSet = new Set((existing?.providers || []).map(p => p.gateway_provider_key));
      const initialOptions = {
        include_chat: options.include_chat !== false,
        include_media: options.include_media !== false,
        include_groups: options.include_groups !== false,
      };
      const interval = Number(existing?.model_sync_interval_sec || 21600);
      const body = `
        <div class="gateway-editor" style="display:flex;flex-direction:column;gap:14px;min-width:0;">
          <div class="form-group">
            <label for="gatewayType">${escapeHtml(t('网关类型'))}</label>
            <blora-select id="gatewayType" ${isEdit ? 'disabled' : ''}>
              <blora-option value="magpie">Magpie</blora-option>
              <blora-option value="crewrouter" disabled>${escapeHtml(t('CrewRouter（即将支持）'))}</blora-option>
            </blora-select>
          </div>
          <div class="form-group">
            <label for="gatewayName">${escapeHtml(t('网关名称'))}</label>
            <input type="text" id="gatewayName" class="input" maxlength="255" value="${escapeHtml(existing?.name || '')}" placeholder="${escapeHtml(t('例如：本机 Magpie'))}">
          </div>
          <div class="form-group">
            <label for="gatewayBaseUrl">${escapeHtml(t('网关地址'))}</label>
            <input type="text" id="gatewayBaseUrl" class="input" value="${escapeHtml(existing?.base_url || '')}" placeholder="http://127.0.0.1:3425">
            <small style="color:var(--muted-foreground);display:block;margin-top:4px;">${escapeHtml(t('填写根地址；如需访问本机或内网地址，请先在「系统设置 → 私有上游地址」添加对应 origin。'))}</small>
          </div>
          <div class="form-group">
            <label for="gatewayApiKey">${escapeHtml(t('网关 Key'))}</label>
            <input type="password" id="gatewayApiKey" class="input" value="" placeholder="${escapeHtml(existing?.has_key ? t('已配置，留空保留原值') : t('输入 Magpie 网关 Key'))}" autocomplete="off">
          </div>
          <div class="form-group">
            <label>${escapeHtml(t('纳入范围'))}</label>
            <div style="display:flex;flex-wrap:wrap;gap:12px;">
              <label style="display:flex;align-items:center;gap:6px;"><input type="checkbox" id="gatewayIncludeChat" ${initialOptions.include_chat ? 'checked' : ''}> <span>${escapeHtml(t('聊天模型'))}</span></label>
              <label style="display:flex;align-items:center;gap:6px;"><input type="checkbox" id="gatewayIncludeMedia" ${initialOptions.include_media ? 'checked' : ''}> <span>${escapeHtml(t('媒体与检索模型'))}</span></label>
              <label style="display:flex;align-items:center;gap:6px;"><input type="checkbox" id="gatewayIncludeGroups" ${initialOptions.include_groups ? 'checked' : ''}> <span>${escapeHtml(t('路由组'))}</span></label>
            </div>
          </div>
          <div class="form-group" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap;">
            <div style="flex:1;min-width:160px;">
              <label for="gatewayModelSyncEnabled">${escapeHtml(t('定时同步'))}</label>
              <blora-select id="gatewayModelSyncEnabled">
                <blora-option value="false">${escapeHtml(t('关闭'))}</blora-option>
                <blora-option value="true">${escapeHtml(t('开启'))}</blora-option>
              </blora-select>
            </div>
            <div style="flex:1;min-width:160px;">
              <label for="gatewayModelSyncInterval">${escapeHtml(t('同步间隔'))}</label>
              <blora-select id="gatewayModelSyncInterval">
                ${intervalOptions.map(([value, label]) => `<blora-option value="${value}">${escapeHtml(t(label))}</blora-option>`).join('')}
              </blora-select>
            </div>
          </div>
          <div class="form-group">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <button type="button" class="blora-button" id="gatewayPreviewBtn" data-variant="secondary" data-size="sm">${escapeHtml(t('检测并预览'))}</button>
              <span id="gatewayPreviewStatus" style="font-size:12px;color:var(--muted-foreground);"></span>
            </div>
            <div id="gatewayPreviewResult" style="margin-top:10px;display:flex;flex-direction:column;gap:8px;"></div>
          </div>
          <div id="gatewayEditorError" role="alert" style="display:none;color:var(--destructive);font-size:13px;"></div>
        </div>`;
      const modal = Dialog.showModal({
        title: isEdit ? t('编辑网关') : t('添加网关系统'),
        content: body,
        footer: `<div style="display:flex;gap:8px;justify-content:flex-end;">
          <button type="button" class="blora-button" id="gatewayCancelBtn" data-variant="secondary">${escapeHtml(t('取消'))}</button>
          <button type="button" class="blora-button" id="gatewaySaveBtn" data-variant="primary">${escapeHtml(isEdit ? t('保存') : t('添加'))}</button>
        </div>`,
        width: 640,
      });
      const root = modal.element;
      const $ = id => root.querySelector(`#${id}`);
      if (isEdit) {
        const setVal = (id, value) => { const el = $(id); if (el) el.value = value; };
        // blora-select 的 value 写入兼容原生 select
        setTimeout(() => {
          const tEl = $('gatewayType'); if (tEl) { tEl.value = existing.type || 'magpie'; tEl.setAttribute('disabled', ''); }
          setVal('gatewayModelSyncEnabled', existing.model_sync_enabled ? 'true' : 'false');
          setVal('gatewayModelSyncInterval', String(intervalOptions.some(([v]) => v === interval) ? interval : 21600));
        }, 0);
      }
      let preview = null;
      const showError = message => {
        const el = $('gatewayEditorError');
        if (!el) return;
        el.style.display = message ? 'block' : 'none';
        el.textContent = message || '';
      };
      const readPayload = () => ({
        type: (($('gatewayType')?.value || 'magpie') + '').trim() || 'magpie',
        name: ($('gatewayName')?.value || '').trim(),
        base_url: ($('gatewayBaseUrl')?.value || '').trim(),
        api_key: ($('gatewayApiKey')?.value || '').trim(),
        options: {
          include_chat: !!$('gatewayIncludeChat')?.checked,
          include_media: !!$('gatewayIncludeMedia')?.checked,
          include_groups: !!$('gatewayIncludeGroups')?.checked,
        },
        model_sync_enabled: ($('gatewayModelSyncEnabled')?.value === 'true'),
        model_sync_interval_sec: parseInt($('gatewayModelSyncInterval')?.value || '21600', 10),
      });
      const renderPreview = data => {
        const container = $('gatewayPreviewResult');
        if (!container) return;
        if (!data || !Array.isArray(data.providers) || !data.providers.length) {
          container.innerHTML = `<div style="font-size:12px;color:var(--muted-foreground);">${escapeHtml(t('网关没有可用模型'))}</div>`;
          return;
        }
        const kindLabels = { chat: '聊天', image: '图像', video: '视频', embedding: '嵌入', rerank: '重排', speech: '语音合成', transcription: '语音转写' };
        const existingKeys = isEdit ? selectedSet : null;
        container.innerHTML = `<div style="font-size:12px;color:var(--muted-foreground);">${escapeHtml(t('共 {models} 个模型，{providers} 个子供应商').replace('{models}', String(data.total_models || 0)).replace('{providers}', String(data.providers.length)))}</div>` +
          data.providers.map(p => {
            const checked = isEdit ? (existingKeys.has(p.provider_key) ? 'checked' : '') : 'checked';
            const kinds = Object.entries(p.kinds || {}).map(([k, n]) => `${t(kindLabels[k] || k)}${n}`).join(' · ');
            const samples = (p.sample_models || []).slice(0, 3).join('、');
            return `<label style="display:flex;gap:10px;align-items:flex-start;padding:8px 10px;border:1px solid var(--border);border-radius:8px;cursor:pointer;">
              <input type="checkbox" data-gateway-provider="${escapeHtml(p.provider_key)}" ${checked} ${isEdit ? 'disabled' : ''}>
              <span style="flex:1;min-width:0;">
                <strong style="display:block;word-break:break-all;">${escapeHtml(p.provider_key === 'group' ? t('路由组') : (p.name || p.provider_key))}</strong>
                <small style="display:block;color:var(--muted-foreground);">${escapeHtml(p.provider_key)} · ${escapeHtml(t('{count} 个模型', { count: p.model_count }))}${p.provider_kind === 'group' ? ' · ' + escapeHtml(t('路由组')) : ''}</small>
                <small style="display:block;color:var(--muted-foreground);">${escapeHtml(kinds)}${samples ? ' · ' + escapeHtml(samples) : ''}</small>
              </span>
            </label>`;
          }).join('');
      };
      $('gatewayPreviewBtn').addEventListener('click', async () => {
        const btn = $('gatewayPreviewBtn');
        const status = $('gatewayPreviewStatus');
        showError('');
        const payload = readPayload();
        if (!payload.base_url) { showError(t('请填写网关地址')); return; }
        btn.disabled = true;
        status.textContent = t('正在检测…');
        try {
          const reqBody = { ...payload };
          if (isEdit && !payload.api_key) reqBody.id = existing.id;
          const res = await fetch('/api/admin/gateways/preview', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(reqBody),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            preview = null;
            $('gatewayPreviewResult').innerHTML = '';
            status.textContent = '';
            showError(data.error || t('检测失败'));
            return;
          }
          preview = data;
          status.textContent = t('检测成功') + (data.version ? ` · Magpie ${data.version}` : '');
          renderPreview(data);
        } catch (error) {
          showError(error.message || t('检测失败'));
          status.textContent = '';
        } finally { btn.disabled = false; }
      });
      $('gatewayCancelBtn').addEventListener('click', () => modal.close());
      $('gatewaySaveBtn').addEventListener('click', async () => {
        showError('');
        const payload = readPayload();
        if (!payload.name) { showError(t('请填写网关名称')); return; }
        if (!payload.base_url) { showError(t('请填写网关地址')); return; }
        if (!isEdit && !preview) { showError(t('请先点击「检测并预览」')); return; }
        const btn = $('gatewaySaveBtn');
        btn.disabled = true;
        try {
          let res;
          if (isEdit) {
            const updateBody = { ...payload };
            if (!payload.api_key) delete updateBody.api_key;
            res = await fetch(`/api/admin/gateways/${encodeURIComponent(existing.id)}`, {
              method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(updateBody),
            });
          } else {
            const selected = [...root.querySelectorAll('[data-gateway-provider]')].filter(el => el.checked).map(el => el.dataset.gatewayProvider);
            if (!selected.length) { showError(t('请至少选择一个子供应商')); btn.disabled = false; return; }
            res = await fetch('/api/admin/gateways', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...payload, selected_providers: selected }),
            });
          }
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            showError(data.error || t('保存失败'));
            return;
          }
          modal.close();
          self.showToast(isEdit ? t('网关已保存') : t('网关系统已添加'), 'success');
          if (source === 'library' && self.modelLibrary?.catalogChanged) {
            self.modelLibrary.catalogChanged({ teams: true });
          } else if (typeof self.loadProviders === 'function') {
            await self.loadProviders();
          }
        } catch (error) {
          showError(error.message || t('保存失败'));
        } finally { btn.disabled = false; }
      });
    },

    async syncGateway(gatewayId) {
      try {
        const res = await fetch(`/api/admin/gateways/${encodeURIComponent(gatewayId)}/sync`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          this.showToast(data.error || t('同步失败'), 'error');
          return false;
        }
        const added = data.models_added || 0;
        const disabled = data.models_disabled || 0;
        this.showToast(`${t('网关同步完成')} · ${t('新增')} ${added} · ${t('禁用')} ${disabled}`, 'success');
        this._notifyModelsCatalogChanged?.();
        if (this.currentPage === 'adminProviders' && typeof this.loadProviders === 'function') {
          await this.loadProviders({ resetPage: false });
        }
        return true;
      } catch (error) {
        this.showToast(t('同步失败') + ': ' + error.message, 'error');
        return false;
      }
    },

    async toggleGateway(gatewayId, enabled) {
      try {
        const res = await fetch(`/api/admin/gateways/${encodeURIComponent(gatewayId)}/toggle`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !!enabled }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          this.showToast(data.error || t('操作失败'), 'error');
          return false;
        }
        this.showToast(enabled ? t('网关已启用') : t('网关已停用'), 'success');
        this._notifyModelsCatalogChanged?.();
        return true;
      } catch (error) {
        this.showToast(t('操作失败') + ': ' + error.message, 'error');
        return false;
      }
    },

    async deleteGateway(gatewayId) {
      const ok = await Dialog.confirm(
        t('删除网关'),
        t('确定要删除此网关吗？') + '<br><br><strong style="color:var(--destructive);">' + t('将同时删除该网关下的全部子供应商与模型') + '</strong>' + t('，并清理 Team 绑定、API Key 模型绑定等关联数据。此操作不可撤销。'),
        { confirmText: t('确认删除'), danger: true }
      );
      if (!ok) return false;
      try {
        const res = await fetch(`/api/admin/gateways/${encodeURIComponent(gatewayId)}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          this.showToast(data.error || t('删除失败'), 'error');
          return false;
        }
        this.showToast(t('网关已删除'), 'success');
        this._notifyModelsCatalogChanged?.();
        return true;
      } catch (error) {
        this.showToast(t('删除失败') + ': ' + error.message, 'error');
        return false;
      }
    },
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
