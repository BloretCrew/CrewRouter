// public/js/app/shortcuts-03-runs.js — 快捷指令手动运行、结果展示与运行历史/步骤时间线。
(function (parts) {
  'use strict';

  function esc(value) {
    return escapeHtml(value == null ? '' : String(value));
  }

  function pretty(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value, null, 2); } catch (_) { return String(value); }
  }

  Object.assign(parts, {
    _scRunState() { return this._shortcutRun || null; },
    _scRunsState() { return this._shortcutRuns || null; },

    _scOutputHtml(output) {
      if (output == null || output === '') return `<div class="rg-editor__section-hint">${t('没有输出')}</div>`;
      if (typeof output === 'string') return `<pre class="sc-preview__pre">${esc(output)}</pre>`;
      if (typeof output === 'object' && typeof output.text === 'string' && Object.keys(output).length <= 3) {
        return `<pre class="sc-preview__pre">${esc(output.text)}</pre>`;
      }
      return `<pre class="sc-preview__pre">${esc(pretty(output))}</pre>`;
    },

    _scStepsHtml(steps) {
      const list = Array.isArray(steps) ? steps : [];
      if (!list.length) return `<div class="rg-editor__section-hint">${t('没有步骤记录')}</div>`;
      return list.map(step => {
        const status = step.status || '';
        const ok = status === 'success';
        return `<div class="sc-step ${ok ? 'is-ok' : 'is-fail'}">
          <div class="sc-step__head">
            <span class="sc-step__index">${esc(step.step_index ?? step.stepIndex ?? '')}</span>
            <span class="sc-step__title">${esc(step.action_type || step.actionType || '')}${step.action_id || step.actionId ? ` · ${esc(step.action_id || step.actionId)}` : ''}</span>
            <span class="sc-step__status">${esc(status)}${step.duration_ms != null ? ` · ${esc(step.duration_ms)}ms` : ''}</span>
          </div>
          ${step.error ? `<div class="rg-editor__error">${esc(step.error)}</div>` : ''}
          <div class="rg-editor__row">
            ${step.input != null ? `<div class="rg-editor__field"><div class="rg-editor__label">${t('输入')}</div><pre class="sc-preview__pre sc-preview__pre--sm">${esc(pretty(step.input))}</pre></div>` : ''}
            ${step.output != null ? `<div class="rg-editor__field"><div class="rg-editor__label">${t('输出')}</div><pre class="sc-preview__pre sc-preview__pre--sm">${esc(pretty(step.output))}</pre></div>` : ''}
          </div>
        </div>`;
      }).join('');
    },

    openShortcutRun(id) {
      const item = (this._scState().data?.shortcuts || []).find(s => String(s.id) === String(id));
      const dialog = Dialog.showModal({
        title: `<span>${esc(`${t('运行快捷指令')}：${item?.name || id}`)}</span>`,
        width: 'min(760px, 96vw)',
        content: `<div id="scRunBody"></div>`,
      });
      this._shortcutRun = { id, dialog, inputText: '你好，请帮我总结一下今天的安排', running: false, result: null, error: '', inputError: '' };
      dialog.promise.finally(() => {
        if (this._shortcutRun?.dialog === dialog) this._shortcutRun = null;
      });
      this._renderShortcutRun();
    },

    _renderShortcutRun() {
      const state = this._scRunState();
      const host = state?.dialog?.element?.querySelector('#scRunBody');
      if (!state || !host) return;
      const result = state.result;
      let resultHtml = '';
      if (state.error) resultHtml = `<div class="rg-editor__error">${esc(state.error)}</div>`;
      else if (result) {
        const run = result.run || result;
        resultHtml = `<div class="sc-run-result">
          <div class="sc-run-result__meta">${t('状态')}: ${esc(run.status || 'success')}${run.durationMs != null ? ` · ${esc(run.durationMs)}ms` : ''}${run.runId ? ` · Run #${esc(run.runId)}` : ''}</div>
          <div class="rg-editor__label">${t('输出')}</div>
          ${this._scOutputHtml(run.output)}
          ${run.variables && Object.keys(run.variables).length ? `<div class="rg-editor__label">${t('变量')}</div><pre class="sc-preview__pre sc-preview__pre--sm">${esc(pretty(run.variables))}</pre>` : ''}
          ${run.requestPatch && Object.keys(run.requestPatch).length ? `<div class="rg-editor__label">${t('请求改写')}</div><pre class="sc-preview__pre sc-preview__pre--sm">${esc(pretty(run.requestPatch))}</pre>` : ''}
          <div class="rg-editor__label">${t('步骤')}</div>
          ${this._scStepsHtml(run.steps || [])}
          <div class="rg-editor__actions">
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.openShortcutRuns('${esc(state.id)}')">${t('查看全部运行历史')}</button>
          </div>
        </div>`;
      }
      setHTML(host, `
        <div class="rg-editor sc-run">
          <label class="rg-editor__field">
            <span class="rg-editor__label">${t('输入文本（也可粘贴 JSON 作为输入）')}</span>
            <textarea id="scRunInput" class="rg-editor__input" rows="3" placeholder="${esc(t('输入内容...'))}">${esc(state.inputText || '')}</textarea>
          </label>
          ${state.inputError ? `<div class="rg-editor__error">${esc(state.inputError)}</div>` : ''}
          <div class="rg-editor__actions">
            <button type="button" class="blora-button" data-variant="secondary" onclick="app._scRunState()?.dialog?.close?.()">${esc(t('关闭'))}</button>
            <button type="button" class="blora-button" data-variant="primary" onclick="app._scSubmitRun()" ${state.running ? 'disabled' : ''}>${state.running ? esc(t('运行中...')) : esc(t('运行'))}</button>
          </div>
          ${resultHtml}
        </div>`);
      window.FluentIcons?.mount?.(host);
    },

    async _scSubmitRun() {
      const state = this._scRunState();
      if (!state || state.running) return;
      const inputEl = state.dialog?.element?.querySelector('#scRunInput');
      const text = String(inputEl?.value || '');
      state.inputText = text;
      let input = text;
      const trimmed = text.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          input = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length && !parsed.text) ? { text: '', ...parsed } : parsed;
        } catch (_) {
          state.inputError = t('看起来是 JSON，但格式无效，已按纯文本发送');
        }
      } else {
        state.inputError = '';
      }
      state.running = true;
      state.error = '';
      state.result = null;
      this._renderShortcutRun();
      try {
        const result = await this._scApi(`/api/user/shortcuts/${encodeURIComponent(state.id)}/run`, {
          method: 'POST',
          body: { input },
        });
        if (this._scRunState() !== state) return;
        state.result = result;
      } catch (error) {
        if (this._scRunState() !== state) return;
        state.error = error.message || t('运行失败');
      } finally {
        state.running = false;
        if (this._scRunState() === state) this._renderShortcutRun();
        this.loadShortcuts();
      }
    },

    async openShortcutRuns(id) {
      const item = (this._scState().data?.shortcuts || []).find(s => String(s.id) === String(id));
      const dialog = Dialog.showModal({
        title: `<span>${esc(`${t('运行历史')}：${item?.name || id}`)}</span>`,
        width: 'min(820px, 96vw)',
        content: `<div id="scRunsBody"></div>`,
      });
      this._shortcutRuns = { id, dialog, loading: true, error: '', runs: [], selectedRunId: null, detail: null, detailLoading: false, detailError: '' };
      dialog.promise.finally(() => {
        if (this._shortcutRuns?.dialog === dialog) this._shortcutRuns = null;
      });
      this._renderShortcutRuns();
      await this._scLoadRuns(id);
    },

    async _scLoadRuns(id) {
      const state = this._scRunsState();
      if (!state) return;
      state.loading = true;
      state.error = '';
      this._renderShortcutRuns();
      try {
        const data = await this._scApi(`/api/user/shortcuts/${encodeURIComponent(id)}/runs`);
        if (this._scRunsState() !== state) return;
        state.runs = Array.isArray(data.runs) ? data.runs : [];
      } catch (error) {
        if (this._scRunsState() !== state) return;
        state.error = error.message || t('加载运行历史失败');
      } finally {
        state.loading = false;
        if (this._scRunsState() === state) this._renderShortcutRuns();
      }
    },

    async _scSelectRun(runId) {
      const state = this._scRunsState();
      if (!state) return;
      state.selectedRunId = runId;
      state.detailLoading = true;
      state.detailError = '';
      state.detail = null;
      this._renderShortcutRuns();
      try {
        const data = await this._scApi(`/api/user/shortcuts/runs/${encodeURIComponent(runId)}`);
        if (this._scRunsState() !== state) return;
        state.detail = data;
      } catch (error) {
        if (this._scRunsState() !== state) return;
        state.detailError = error.message || t('加载运行详情失败');
      } finally {
        state.detailLoading = false;
        if (this._scRunsState() === state) this._renderShortcutRuns();
      }
    },

    _renderShortcutRuns() {
      const state = this._scRunsState();
      const host = state?.dialog?.element?.querySelector('#scRunsBody');
      if (!state || !host) return;
      const runsHtml = state.loading
        ? `<div class="rg-editor__section-hint">${t('加载中...')}</div>`
        : state.error
          ? `<div class="rg-editor__error">${esc(state.error)}</div>`
          : state.runs.length
            ? `<div class="sc-runs-list">${state.runs.map(run => `
                <button type="button" class="sc-run-item${String(state.selectedRunId) === String(run.id) ? ' is-selected' : ''}" onclick="app._scSelectRun(${Number(run.id)})">
                  <span class="sc-run-item__status ${run.status === 'success' ? 'is-ok' : 'is-fail'}">${esc(run.status)}</span>
                  <span class="sc-run-item__id">#${esc(run.id)}</span>
                  <span class="sc-run-item__trigger">${esc(run.trigger_type || 'manual')}</span>
                  <span class="sc-run-item__time">${esc(run.started_at ? new Date(run.started_at).toLocaleString() : '')}</span>
                  <span class="sc-run-item__duration">${run.duration_ms != null ? `${esc(run.duration_ms)}ms` : ''}</span>
                </button>`).join('')}</div>`
            : `<div class="rg-editor__section-hint">${t('还没有运行记录')}</div>`;
      let detailHtml = '';
      if (state.detailLoading) detailHtml = `<div class="rg-editor__section-hint">${t('加载详情...')}</div>`;
      else if (state.detailError) detailHtml = `<div class="rg-editor__error">${esc(state.detailError)}</div>`;
      else if (state.detail) {
        const run = state.detail.run || {};
        const artifacts = state.detail.artifacts || [];
        detailHtml = `<div class="sc-run-detail">
          <div class="sc-run-result__meta">${t('状态')}: ${esc(run.status)}${run.error ? ` · ${esc(run.error)}` : ''}${run.duration_ms != null ? ` · ${esc(run.duration_ms)}ms` : ''}</div>
          <div class="rg-editor__row">
            <div class="rg-editor__field"><div class="rg-editor__label">${t('输入')}</div><pre class="sc-preview__pre sc-preview__pre--sm">${esc(pretty(run.input))}</pre></div>
            <div class="rg-editor__field"><div class="rg-editor__label">${t('输出')}</div>${this._scOutputHtml(run.output)}</div>
          </div>
          ${artifacts.length ? `<div class="rg-editor__label">${t('产物文件')}</div><div class="sc-artifacts">${artifacts.map(art => `<a class="blora-button" data-variant="secondary" data-size="sm" href="/api/user/shortcuts/runs/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(art.id)}" download>${esc(art.name || `artifact-${art.id}`)} (${esc(art.mime || '')}, ${esc(art.size || 0)}B)</a>`).join('')}</div>` : ''}
          <div class="rg-editor__label">${t('步骤时间线')}</div>
          ${this._scStepsHtml(state.detail.steps || [])}
        </div>`;
      } else {
        detailHtml = `<div class="rg-editor__section-hint">${t('选择左侧一条运行记录查看步骤详情')}</div>`;
      }
      setHTML(host, `
        <div class="sc-runs">
          <div class="sc-runs__list-col">${runsHtml}</div>
          <div class="sc-runs__detail-col">
            <div class="rg-editor__actions" style="justify-content:flex-start;">
              <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app._scLoadRuns('${esc(state.id)}')">${t('刷新')}</button>
              <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.openShortcutRun('${esc(state.id)}')">${t('手动运行')}</button>
            </div>
            ${detailHtml}
          </div>
        </div>`);
      window.FluentIcons?.mount?.(host);
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
