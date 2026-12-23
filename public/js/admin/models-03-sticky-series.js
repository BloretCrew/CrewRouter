// public/js/admin/models-03-sticky-series.js — extracted model admin methods.
(function (parts) {
  'use strict';
    const safeSeriesIconUrl = value => {
      const shared = window.ModelIcon?.safeIconUrl?.(value);
      if (shared) return shared;
      const raw = String(value ?? '').trim();
      if (!raw || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return '';
      if (raw.startsWith('/')) {
        if (raw.startsWith('//') || /[?#]/.test(raw)) return '';
        if (!/^\/icons\/[a-z0-9_./-]+$/i.test(raw)) return '';
        return raw.split('/').some(segment => segment === '.' || segment === '..') ? '' : raw;
      }
      if (!/^https?:\/\//i.test(raw)) return '';
      try {
        const url = new URL(raw);
        return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname ? url.href : '';
      } catch (_) { return ''; }
    };
  Object.assign(parts, {
    showBatchSetSeriesModal() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      document.getElementById('batchSetSeriesCount').textContent = ids.length;

      const listEl = document.getElementById('batchSetSeriesModelsList');
      const selectedModels = this.modelsData.filter(m => ids.includes(m.id));
      setHTML(listEl, selectedModels.map(m => {
        const seriesIconHtml = window.ModelIcon?.modelIconHtml(m, {
          className: 'ml-batch-series-icon',
          escape: escapeHtml
        }) || '';
        return `
        <div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border);">
          <span class="ml-batch-model-name">${seriesIconHtml}<span>${escapeHtml(m.upstream_model_id || m.name || m.id)}</span></span>
          <span style="color:var(--muted-foreground);">${t('当前系列:')} ${escapeHtml(m.series || t('无'))}</span>
        </div>
      `;
      }).join(''));

      document.getElementById('batchSeriesValue').value = '';
      document.getElementById('batchSetSeriesStatus').style.display = 'none';

      this.showModal('batchSetSeriesModal');
    },

    async executeBatchSetSeries() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const series = document.getElementById('batchSeriesValue').value.trim();
      const statusEl = document.getElementById('batchSetSeriesStatus');

      try {
        const response = await fetch('/api/admin/models/batch-update-series', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids, series })
        });

        if (response.ok) {
          const result = await response.json();
          statusEl.style.display = 'block';
          statusEl.style.background = 'rgba(34,197,94,0.1)';
          statusEl.style.color = 'var(--success)';
          statusEl.textContent = `${t('成功设置')}${result.updated || ids.length}${t('个模型的系列')}`;
          setTimeout(() => {
            this.closeModals();
            this.loadModels();
          }, 1500);
        } else {
          const err = await response.json().catch(() => ({}));
          statusEl.style.display = 'block';
          statusEl.style.background = 'rgba(239,68,68,0.1)';
          statusEl.style.color = 'var(--destructive)';
          statusEl.textContent = err.error || t('设置失败');
        }
      } catch (error) {
        console.error(t('批量设置系列失败:'), error);
        statusEl.style.display = 'block';
        statusEl.style.background = 'rgba(239,68,68,0.1)';
        statusEl.style.color = 'var(--destructive)';
        statusEl.textContent = t('网络错误: ') + error.message;
      }
    },

    // 系列图标管理

    async showSeriesIconsModal() {
      this.showModal('seriesIconsModal');
      await this.loadSeriesNames();
      await this.loadSeriesIcons();
    },

    async loadSeriesNames() {
      try {
        const select = document.getElementById('newSeriesName');
        setHTML(select, '<blora-option value="">' + t('选择系列...') + '</blora-option>');
        const response = await fetch('/api/admin/series-icon-options');
        const options = response.ok ? await response.json() : [];
        const byName = new Map();
        for (const option of Array.isArray(options) ? options : []) {
          const name = typeof option === 'string'
            ? option
            : String(option?.name || option?.value || option?.series || option?.label || '').trim();
          if (!name) continue;
          const iconUrl = typeof option === 'object' && option
            ? String(option.series_icon_url || option.icon_url || '').trim()
            : '';
          const normalized = typeof option === 'object' && option
            ? {
                ...option,
                value: name,
                label: String(option.label || option.name || name),
                name,
                series: String(option.series || option.model_series || name),
                model_series: String(option.model_series || option.series || name),
                series_icon_url: iconUrl,
                icon_url: String(option.icon_url || iconUrl)
              }
            : { value: name, label: name, name, series: name, model_series: name, series_icon_url: '', icon_url: '' };
          if (!byName.has(name) || (!byName.get(name).series_icon_url && iconUrl)) byName.set(name, normalized);
        }
        this.modelsData.forEach(m => {
          const name = String(m?.series || '').trim();
          if (!name || byName.has(name)) return;
          byName.set(name, {
            ...m,
            value: name,
            label: name,
            name,
            series: name,
            model_series: name
          });
        });
        const series = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
        series.forEach(item => {
          const icon = window.ModelIcon?.modelIconOptionAttr?.(item, escapeHtml) || '';
          appendHTML(select, `<blora-option value="${escapeHtml(item.name)}"${icon}>${escapeHtml(item.label || item.name)}</blora-option>`);
        });
      } catch (error) {
        console.error(t('加载系列列表失败:'), error);
      }
    },

    async loadSeriesIcons() {
      try {
        const response = await fetch('/api/admin/series-icons');
        if (!response.ok) return;
        const icons = await response.json();
        const listEl = document.getElementById('seriesIconsList');
        if (icons.length === 0) {
          setHTML(listEl, '<div style="text-align:center;color:var(--muted-foreground);padding:20px;">' + t('暂无系列图标') + '</div>');
          return;
        }
        setHTML(listEl, icons.map((icon, index) => {
          const iconUrl = safeSeriesIconUrl(icon.icon_url);
          const iconName = String(icon.name ?? '');
          return `
          <div style="display:flex;align-items:center;gap:12px;padding:12px;border:1px solid var(--border);border-radius:8px;margin-bottom:8px;">
            ${iconUrl ? `<img src="${escapeHtml(iconUrl)}" style="width:32px;height:32px;object-fit:contain;border-radius:4px;" onerror="this.style.display='none'">` : '<div style="width:32px;height:32px;background:var(--muted);border-radius:4px;display:flex;align-items:center;justify-content:center;font-size:12px;color:var(--muted-foreground);">' + t('无') + '</div>'}
            <div style="flex:1;">
              <div style="font-weight:500;">${escapeHtml(iconName)}</div>
              <div style="font-size:12px;color:var(--muted-foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(iconUrl || t('未设置图标'))}</div>
            </div>
            <button type="button" class="blora-button" title="${t('编辑')}" data-series-icon-edit="${escapeHtml(iconName)}" data-series-icon-url="${escapeHtml(iconUrl)}" data-variant="secondary" data-size="icon">
              <span data-fluent-icon="edit-16-regular" data-fluent-size="16" aria-hidden="true"></span>
            </button>
            <button type="button" class="blora-button" title="${t('删除')}" data-series-icon-delete="${escapeHtml(iconName)}" data-variant="secondary" data-size="icon">
              <span data-fluent-icon="delete-16-regular" data-fluent-size="16" aria-hidden="true"></span>
            </button>
          </div>
        `;
        }).join(''));
        listEl.querySelectorAll('[data-series-icon-edit]').forEach(button => {
          button.addEventListener('click', () => this.editSeriesIcon(
            button.getAttribute('data-series-icon-edit') || '',
            button.getAttribute('data-series-icon-url') || ''
          ));
        });
        listEl.querySelectorAll('[data-series-icon-delete]').forEach(button => {
          button.addEventListener('click', () => this.deleteSeriesIcon(button.getAttribute('data-series-icon-delete') || ''));
        });
      } catch (error) {
        console.error(t('加载系列图标失败:'), error);
      }
    },

    async addSeriesIcon() {
      const name = document.getElementById('newSeriesName').value.trim();
      const icon_url = document.getElementById('newSeriesIconUrl').value.trim();
      if (!name) {
        alert(t('请输入系列名称'));
        return;
      }
      try {
        const response = await fetch('/api/admin/series-icons', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, icon_url })
        });
        if (response.ok) {
          document.getElementById('newSeriesName').value = '';
          document.getElementById('newSeriesIconUrl').value = '';
          await this.loadSeriesIcons();
        } else {
          alert(t('添加失败'));
        }
      } catch (error) {
        alert(t('网络错误: ') + error.message);
      }
    },

    editSeriesIcon(name, currentUrl) {
      const newUrl = prompt(`${t('设置 "')}${name}${t('" 的图标 URL:')}`, currentUrl);
      if (newUrl === null) return;
      fetch('/api/admin/series-icons', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, icon_url: newUrl })
      }).then(() => this.loadSeriesIcons());
    },

    async deleteSeriesIcon(name) {
      if (!await confirm(`${t('确定要删除系列 "')}${name}${t('" 的图标配置吗？')}`)) return;
      try {
        await fetch(`/api/admin/series-icons/${encodeURIComponent(name)}`, { method: 'DELETE' });
        await this.loadSeriesIcons();
      } catch (error) {
        alert(t('删除失败: ') + error.message);
      }
    },

    // 按参考价百分比批量设置价格

    showBatchAdjustByRefModal() {
      const count = this.selectedModels.size;
      if (count === 0) return;
      document.getElementById('batchAdjustByRefCount').textContent = count;
      document.getElementById('batchRefInputPct').value = '100';
      document.getElementById('batchRefOutputPct').value = '100';
      document.getElementById('batchAdjustByRefPreview').style.display = 'none';
      clearChildren(document.getElementById('batchAdjustByRefPreviewBody'));
      document.getElementById('batchAdjustByRefStatus').style.display = 'none';
      document.getElementById('batchAdjustByRefConfirmBtn').style.display = 'none';
      this.showModal('batchAdjustByRefModal');
    },

    async previewBatchAdjustByRef() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const inputPct = parseFloat(document.getElementById('batchRefInputPct').value);
      const outputPct = parseFloat(document.getElementById('batchRefOutputPct').value);

      if (isNaN(inputPct) || isNaN(outputPct)) {
        alert(t('请输入有效的百分比'));
        return;
      }

      try {
        const response = await fetch('/api/admin/models/batch-adjust-by-reference-preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids, input_pct: inputPct, output_pct: outputPct })
        });

        if (response.ok) {
          const data = await response.json();
          const tbody = document.getElementById('batchAdjustByRefPreviewBody');
          setHTML(tbody, data.preview.map(m => {
            const modelLabel = m.name || m.upstream_model_id || m.id;
            const modelHtml = window.ModelIcon?.modelDisplayHtml?.(m, modelLabel, { className: 'ml-batch-series-icon', escape: escapeHtml }) || escapeHtml(modelLabel);
            return `
            <tr>
              <td style="padding:6px 8px;border-bottom:1px solid var(--border);">${modelHtml}${m.upstream_model_id && m.upstream_model_id !== modelLabel ? `<div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;">${escapeHtml(m.upstream_model_id)}</div>` : ''}</td>
              <td style="padding:6px 8px;text-align:right;border-bottom:1px solid var(--border);">¥${m.current_input.toFixed(4)}</td>
              <td style="padding:6px 8px;text-align:right;border-bottom:1px solid var(--border);color:var(--muted-foreground);">${m.ref_input > 0 ? '¥' + m.ref_input.toFixed(4) : '-'}</td>
              <td style="padding:6px 8px;text-align:right;border-bottom:1px solid var(--border);font-weight:600;color:var(--brand-blue);">${m.new_input != null ? '¥' + m.new_input.toFixed(4) : '-'}</td>
              <td style="padding:6px 8px;text-align:right;border-bottom:1px solid var(--border);">¥${m.current_output.toFixed(4)}</td>
              <td style="padding:6px 8px;text-align:right;border-bottom:1px solid var(--border);color:var(--muted-foreground);">${m.ref_output > 0 ? '¥' + m.ref_output.toFixed(4) : '-'}</td>
              <td style="padding:6px 8px;text-align:right;border-bottom:1px solid var(--border);font-weight:600;color:var(--brand-blue);">${m.new_output != null ? '¥' + m.new_output.toFixed(4) : '-'}</td>
            </tr>
          `;
          }).join(''));
          document.getElementById('batchAdjustByRefPreview').style.display = 'block';
          document.getElementById('batchAdjustByRefConfirmBtn').style.display = 'inline-flex';
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('预览失败'));
        }
      } catch (error) {
        console.error(t('预览失败:'), error);
        alert(t('预览失败: ') + error.message);
      }
    },

    async executeBatchAdjustByRef() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const inputPct = parseFloat(document.getElementById('batchRefInputPct').value);
      const outputPct = parseFloat(document.getElementById('batchRefOutputPct').value);

      if (isNaN(inputPct) || isNaN(outputPct)) {
        alert(t('请输入有效的百分比'));
        return;
      }

      if (!await confirm(`${t('确定要将选中的')}${ids.length}${t('个模型的价格设置为参考价的')}${inputPct}%/${outputPct}${t('% 吗？')}`)) {
        return;
      }

      const statusEl = document.getElementById('batchAdjustByRefStatus');
      try {
        const response = await fetch('/api/admin/models/batch-adjust-by-reference', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids, input_pct: inputPct, output_pct: outputPct })
        });

        if (response.ok) {
          const result = await response.json();
          statusEl.style.display = 'block';
          statusEl.style.color = 'var(--success)';
          statusEl.textContent = `${t('成功设置')}${result.updated || ids.length}${t('个模型的价格')}`;
          this.loadModels();
          setTimeout(() => this.closeModals(), 1500);
        } else {
          const err = await response.json().catch(() => ({}));
          statusEl.style.display = 'block';
          statusEl.style.color = 'var(--destructive)';
          statusEl.textContent = err.error || t('设置失败');
        }
      } catch (error) {
        console.error(t('按参考价设置价格失败:'), error);
        statusEl.style.display = 'block';
        statusEl.style.color = 'var(--destructive)';
        statusEl.textContent = t('设置失败: ') + error.message;
      }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
