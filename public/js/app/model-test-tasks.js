// public/js/app/model-test-tasks.js — background model test jobs shared by all library entry points.
(function (parts) {
  'use strict';
  const API = '/api/user/model-tests';
  const active = job => ['pending', 'running'].includes(job.status);
  let dismissed = new Set();
  try { dismissed = new Set(JSON.parse(localStorage.getItem('modelTestDismissed') || '[]').filter(value => typeof value === 'string')); } catch (_) { /* Storage may be unavailable. */ }
  let jobs = new Map();
  let timer;
  let syncing;
  let syncError = '';
  let selectedJob = '';
  let resultDialog;

  async function refreshLibraryResults() {
    for (const team of syncApp?._libraryData?.teams || []) {
      for (const provider of team.providers || []) {
        let changed = false;
        for (const model of provider.models || []) {
          const latest = [...jobs.values()].filter(job => active(job) || job.status === 'completed')
            .flatMap(job => job.results || []).filter(result => result.modelId === model.model_id && result.tested_at)
            .sort((a, b) => new Date(b.tested_at) - new Date(a.tested_at))[0];
          if (!latest || (model.test_tested_at && new Date(latest.tested_at) <= new Date(model.test_tested_at))) continue;
          syncApp._updateModelTestResult(model.model_id, latest, { refreshLists: false });
          model.test_tested_at = latest.tested_at;
          changed = true;
        }
        if (changed) {
          provider.test_summary = syncApp._computeProviderTestSummary(provider);
          syncApp._refreshProviderTestSummary(team, provider);
        }
      }
    }
    syncApp?._refreshExpandedProviderLists?.();
  }

  async function request(path, body) {
    const headers = {};
    if (body !== undefined) {
      const csrf = await fetch('/api/csrf-token', { credentials: 'same-origin' });
      if (!csrf.ok) throw new Error(t('无法读取安全令牌，请重试'));
      headers['Content-Type'] = 'application/json';
      const token = (await csrf.json()).token;
      if (token) headers['X-CSRF-Token'] = token;
    }
    const response = await fetch(`${API}${path}`, {
      method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error?.message || data.error || `HTTP ${response.status}`);
    return data;
  }
  const button = (action, label, variant, id) => `<button type="button" class="blora-button" data-variant="${variant}" data-size="sm" onclick="app.${action}('${escapeHtml(id)}')">${t(label)}</button>`;
  const jobStatus = job => ({ pending: t('等待测试'), running: t('正在测试模型...'), completed: t('模型测试完成'),
    failed: t('模型测试失败'), canceled: t('已取消'), interrupted: t('执行中断') }[job.status] || job.status);

  function updateTaskBar() {
    const parent = document.getElementById('modelLibraryTaskBar');
    const root = document.getElementById('modelTestTaskBar');
    if (!parent || !root) return;
    const visible = [...jobs.values()].filter(job => active(job) || !dismissed.has(job.id));
    setHTML(root, `${syncError ? `<div class="trace-error" role="status">${t('状态暂不可用')}：${escapeHtml(syncError)}</div>` : ''}${visible.map(job => {
      const results = job.results || [];
      const passed = results.filter(result => result.ok).length;
      const failed = results.length - passed;
      return `<article class="blora-card session-task-bar model-test-task" data-variant="flat" aria-live="polite">
        <div class="model-test-task__body">${active(job) ? '<span class="blora-spinner" data-size="sm" aria-hidden="true"></span>' : ''}
          <strong>${escapeHtml(jobStatus(job))}${results.length ? ` · ${t('通过')} ${passed}${failed ? ` · ${t('失败')} ${failed}` : ''}` : ''}</strong>
          <span class="session-task-bar__text">${t('已完成')} ${job.completed}/${job.total}${active(job) ? ` · ${t('可离开此页，完成后在此查看')}` : ''}</span>
          ${job.error ? `<small class="model-test-task__error">${escapeHtml(job.error)}</small>` : ''}
        </div>
        <div class="session-task-bar__actions">
          ${button('openModelTestTask', results.length ? '查看结果' : '查看进度', results.length ? 'primary' : 'secondary', job.id)}
          ${active(job) ? button('cancelModelTestTask', '取消测试', 'secondary', job.id) : button('dismissModelTestTask', '关闭通知', 'secondary', job.id)}
        </div></article>`;
    }).join('')}`);
    root.hidden = !root.childElementCount;
    parent.style.display = (root.childElementCount || document.getElementById('modelTraceTaskBar')?.childElementCount
      || document.getElementById('sessionSummaryTaskBar')?.childElementCount) ? '' : 'none';
  }

  function storeJob(job) {
    if (!job?.id) return;
    const previous = jobs.get(job.id);
    if (previous && !active(previous) && active(job)) return;
    jobs.set(job.id, job);
  }

  async function sync() {
    if (syncing) return syncing;
    syncing = (async () => {
      try {
        const data = await request('?limit=20');
        for (const job of data.jobs || []) if (!jobs.has(job.id) || job.completed >= jobs.get(job.id).completed) jobs.set(job.id, job);
        const refreshed = await request('?limit=20');
        for (const job of refreshed.jobs || []) if (!jobs.has(job.id) || job.completed >= jobs.get(job.id).completed) jobs.set(job.id, job);
        const ids = [...jobs.values()].filter(active).map(job => job.id);
        if (selectedJob && !ids.includes(selectedJob) && jobs.get(selectedJob) && active(jobs.get(selectedJob))) ids.push(selectedJob);
        await Promise.all(ids.map(async id => {
          const data = await request(`/${encodeURIComponent(id)}`);
          storeJob(data.job);
        }));
        syncError = '';
        await refreshLibraryResults();
      } catch (error) { syncError = error.message; }
      finally {
        updateTaskBar();
        renderResultDialog();
        syncing = null;
        schedule();
      }
    })();
    return syncing;
  }
  function schedule() {
    clearTimeout(timer);
    if (!syncError) timer = setTimeout(sync, document.hidden ? 30000 : [...jobs.values()].some(active) ? 3000 : 30000);
  }

  function renderResultDialog() {
    if (!resultDialog) return;
    const job = jobs.get(selectedJob);
    if (!job) return;
    const title = document.getElementById('modelTestTitle');
    if (title) title.textContent = job.total === 1 ? t('模型测试结果') : t('模型测试结果') + ` (${job.total})`;
    const body = document.getElementById('modelTestModalBody');
    if (!body) return;
    if (active(job)) {
      setHTML(body, `<div class="model-test-task__progress" role="status">
        <p>${t('测试进行中')} · ${t('已完成')} ${job.completed}/${job.total}</p>
        <blora-progress value="${job.total ? job.completed / job.total * 100 : 0}" label="${t('已完成')} ${job.completed}/${job.total}"></blora-progress>
        <p>${t('关闭窗口后测试会继续，可在模型库顶部查看进度')}</p>
        ${button('cancelModelTestTask', '取消测试', 'secondary', job.id)}</div>`);
      return;
    }
    if (!job.results.length) {
      setHTML(body, `<p role="alert">${escapeHtml(job.error || jobStatus(job))}</p>`);
      return;
    }
    if (resultDialog === document.getElementById('modelTestModal') && !job.total) closeResultDialog();
    this._renderTestResults(job.results, job.total, { title: jobStatus(job) });
  }

  function closeResultDialog() {
    const modal = document.getElementById('modelTestModal');
    if (modal?.close) modal.close('api');
    else modal?.removeAttribute('open');
  }

  function ensureListener() {
    const modal = document.getElementById('modelTestModal');
    if (!modal || modal.dataset.modelTestListener) return;
    modal.dataset.modelTestListener = '1';
    modal.addEventListener('blora-close', () => { if (resultDialog === modal) resultDialog = null; });
    window.addEventListener('crewrouter:model-test-updated', () => {
      if (document.getElementById('modelTestTaskBar')) sync();
    });
    if (parent !== window) parent.postMessage({ type: 'crewrouter:model-test-ready' }, location.origin);
  }

  let syncApp;

  class ModelTestTasks {
    constructor(app) {
      this.app = app;
      syncApp = app;
      this._sync = sync;
      this._cancel = async (id) => {
        const data = await request(`/${encodeURIComponent(id)}/cancel`, {});
        jobs.set(data.job.id, data.job);
        updateTaskBar(); renderResultDialog(); schedule();
      };
      this._dismiss = id => {
        dismissed.add(id);
        try { localStorage.setItem('modelTestDismissed', JSON.stringify([...dismissed].slice(-200))); } catch (_) { /* Storage may be unavailable. */ }
        updateTaskBar();
      };
      this._open = async id => {
        selectedJob = id; ensureListener(); resultDialog = document.getElementById('modelTestModal');
        const job = jobs.get(id);
        if (job) renderResultDialog();
        if (!job || active(job)) {
          if (job) this.app.showModal('modelTestModal');
          try {
            const data = await request(`/${encodeURIComponent(id)}`);
            // Read completion status before displaying the result, avoiding stale running cards.
            if (active(job) && active(data.job)) storeJob(data.job);
            const current = jobs.get(id);
            if (!current || data.job.completed >= (current.completed || 0)) jobs.set(id, data.job);
            if (!active(data.job)) await this.app.refreshModelTestResults?.();
            renderResultDialog(); this.app.showModal('modelTestModal'); updateTaskBar(); schedule();
          } catch (error) { jobs.delete(id); updateTaskBar(); if (resultDialog) setHTML(document.getElementById('modelTestModalBody'), `<p role="alert">${escapeHtml(error.message)}</p>`); }
        } else {
          renderResultDialog(); this.app.showModal('modelTestModal');
        }
      };
      ensureListener();
      document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
      // Start independently even when the model library is opened from another console tab.
      window.__crewRouterModelTestSync = sync;
      sync();
    }
    async start(modelIds) {
      const requestId = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const data = await request('', { modelIds, requestId });
      storeJob(data.job); updateTaskBar(); schedule();
      return data.job;
    }
    async startAndOpen(modelIds, buttonEl) {
      if (buttonEl) { buttonEl.disabled = true; setHTML(buttonEl, loadingSpinnerHtml('sm')); }
      try {
        const job = await this.start(modelIds);
        await this._open(job.id);
      } catch (error) {
        this.app.showToast(error.message, 'error');
      } finally {
        if (buttonEl) { buttonEl.disabled = false; setHTML(buttonEl, `<span data-fluent-icon="question-circle-16-regular" data-fluent-size="16" aria-hidden="true"></span> ${t('测试')}`); }
      }
    }
  }

  parts._initModelTestTasks = function () {
    ensureListener();
    this._modelTestTasks ||= new ModelTestTasks(this);
    return this._modelTestTasks;
  };
  parts.testModel = async function (modelId, buttonEl) {
    if (!modelId) { alert(t('模型 ID 为空，请刷新重试')); return; }
    document.getElementById('modelTestBatchInput').value = '';
    const confirmed = await this._confirmTest();
    if (!confirmed) return;
    await this._initModelTestTasks().startAndOpen([modelId], buttonEl);
  };
  parts._startModelTestBatch = async function (modelIds) {
    if (!modelIds.length) return;
    await this._initModelTestTasks().startAndOpen([...new Set(modelIds)]);
  };
  parts.openModelTestTask = function (id) { return this._initModelTestTasks()._open(id); };
  parts.cancelModelTestTask = function (id) { return this._initModelTestTasks()._cancel(id).catch(error => this.showToast(error.message, 'error')); };
  parts.dismissModelTestTask = function (id) { return this._initModelTestTasks()._dismiss(id); };
  parts.refreshModelTestResults = async function () {
    await refreshLibraryResults();
  };
  const previousRestore = parts._renderTestResults;
  parts._renderTestResults = function (results, totalCount, options = {}) {
    const modal = document.getElementById('modelTestModal');
    if (modal?.open) { selectedJob = ''; resultDialog = null; }
    const body = document.getElementById('modelTestModalBody');
    setHTML(body, '');
    previousRestore.call(this, results, totalCount);
    if (options.title && body) {
      const status = document.createElement('p'); status.textContent = options.title; body.prepend(status);
    }
  };
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
