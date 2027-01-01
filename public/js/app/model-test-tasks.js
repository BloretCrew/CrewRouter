// public/js/app/model-test-tasks.js — durable model-test jobs shared by every library entry point.
(function (parts) {
  'use strict';
  const API = '/api/user/model-tests';
  const ACTIVE = new Set(['pending', 'running']);
  const TERMINAL = new Set(['completed', 'failed', 'canceled', 'interrupted']);
  const active = job => ACTIVE.has(job?.status);
  const errorText = error => {
    if (error == null) return '';
    if (typeof error === 'string') return error;
    if (typeof error === 'object') return String(error.message || error.error || error.code || JSON.stringify(error));
    return String(error);
  };
  const tr = (key, vars) => typeof window.t === 'function' ? window.t(key, vars) : String(key);
  const previousRenderTestResults = parts._renderTestResults;
  const uniqueModelIds = modelIds => [...new Set((Array.isArray(modelIds) ? modelIds : [])
    .filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))];
  const modelScopeKey = modelIds => JSON.stringify(uniqueModelIds(modelIds).sort());

  let dismissed = new Set();
  try {
    dismissed = new Set(JSON.parse(localStorage.getItem('modelTestDismissed') || '[]').filter(value => typeof value === 'string'));
  } catch (_) { /* Storage may be unavailable. */ }
  const jobs = new Map();
  const starting = new Map();
  const announced = new Set();
  let syncing = null;
  let timer = null;
  let syncError = '';
  let selectedJob = '';
  let resultDialog = null;
  let syncApp = null;
  let jobsVersion = 0;
  let latestCacheVersion = -1;
  let latestCacheMap = null;

  function jobStatus(job) {
    return {
      pending: tr('等待测试'),
      running: tr('正在测试模型...'),
      completed: tr('模型测试完成'),
      failed: tr('模型测试失败'),
      canceled: tr('已取消'),
      interrupted: tr('执行中断'),
    }[job?.status] || job?.status || '';
  }

  function jsString(value) {
    return String(value ?? '')
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'")
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029')
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026');
  }

  function cssEscape(value) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, char => `\\${char}`);
  }

  function button(action, label, variant, id) {
    return `<button type="button" class="blora-button" data-variant="${variant}" data-size="sm" onclick="app.${action}('${jsString(id)}')">${escapeHtml(tr(label))}</button>`;
  }

  function resultSummary(job) {
    const results = Array.isArray(job?.results) ? job.results : [];
    const passed = results.filter(result => result?.ok).length;
    return { results, passed, failed: results.length - passed };
  }

  function jobTimestamp(job) {
    const ms = Date.parse(job?.finished_at || job?.created_at || '');
    return Number.isFinite(ms) ? ms : 0;
  }

  function jobScopeKey(job) {
    return Array.isArray(job?.model_ids) && job.model_ids.length ? modelScopeKey(job.model_ids) : `id:${job.id}`;
  }

  function visibleTaskJobs() {
    // 同一批模型只展示一个通知：进行中的优先，否则取最新完成的任务。
    // 先按组收敛再判断 dismissed，避免关闭最新通知后又冒出同组的旧通知。
    const byScope = new Map();
    for (const job of jobs.values()) {
      if (!job?.id) continue;
      const key = jobScopeKey(job);
      const current = byScope.get(key);
      if (!current || (active(job) && !active(current))
        || (active(job) === active(current) && jobTimestamp(job) >= jobTimestamp(current))) {
        byScope.set(key, job);
      }
    }
    const visible = [...byScope.values()].filter(job => active(job) || !dismissed.has(job.id));
    const finished = visible.filter(job => !active(job)).sort((a, b) => jobTimestamp(b) - jobTimestamp(a));
    return [...visible.filter(active), ...finished];
  }

  function updateTaskBar() {
    const parent = document.getElementById('modelLibraryTaskBar');
    const root = document.getElementById('modelTestTaskBar');
    if (!parent || !root) return;
    const ordered = visibleTaskJobs();
    const html = `${syncError ? `<div class="trace-error" role="status">${escapeHtml(tr('状态暂不可用'))}：${escapeHtml(syncError)}</div>` : ''}${ordered.map(job => {
      const { results, passed, failed } = resultSummary(job);
      const finished = !active(job);
      return `<article class="blora-card session-task-bar model-test-task" data-variant="flat" data-status="${escapeHtml(job.status)}" aria-live="polite">
        <div class="model-test-task__body">${active(job) ? '<span class="blora-spinner" data-size="sm" aria-hidden="true"></span>' : ''}
          <strong>${escapeHtml(jobStatus(job))}${results.length ? ` · ${escapeHtml(tr('测试通过'))} ${passed}${failed ? ` · ${escapeHtml(tr('测试失败'))} ${failed}` : ''}` : ''}</strong>
          <span class="session-task-bar__text">${escapeHtml(tr('已完成'))} ${Number(job.completed) || 0}/${Number(job.total) || 0}${active(job) ? ` · ${escapeHtml(tr('可离开此页，完成后在此查看'))}` : ''}</span>
          ${job.error ? `<small class="model-test-task__error">${escapeHtml(errorText(job.error))}</small>` : ''}
        </div>
        <div class="session-task-bar__actions">
          ${button('openModelTestTask', finished ? '查看结果' : '查看进度', finished && results.length ? 'primary' : 'secondary', job.id)}
          ${active(job) ? button('cancelModelTestTask', '取消测试', 'secondary', job.id) : button('dismissModelTestTask', '关闭通知', 'secondary', job.id)}
        </div></article>`;
    }).join('')}`;
    const changed = root._crTaskBarHtml !== html;
    if (changed) {
      root._crTaskBarHtml = html;
      setHTML(root, html);
    }
    root.hidden = !root.childElementCount;
    parent.style.display = (root.childElementCount
      || document.getElementById('modelTraceTaskBar')?.childElementCount
      || document.getElementById('sessionSummaryTaskBar')?.childElementCount) ? '' : 'none';
    if (changed) window.CrewRouterLiquid?.requestScan?.(root);
  }

  function announceCompletion(job, previous) {
    if (!previous || !active(previous) || !TERMINAL.has(job.status) || announced.has(job.id)) return;
    const { passed, failed } = resultSummary(job);
    if (job.status === 'completed') {
      announced.add(job.id);
      const message = tr('模型测试完成 · 通过 {passed} · 失败 {failed}').replace('{passed}', String(passed)).replace('{failed}', String(failed));
      const type = failed ? 'warning' : 'success';
      if (typeof window.CrewRouterLiquid?.toast === 'function') window.CrewRouterLiquid.toast(message, type, { title: tr('模型测试完成') });
      else syncApp?.showToast?.(message, type);
    } else if (job.status === 'failed') {
      announced.add(job.id);
      const message = errorText(job.error) || tr('模型测试失败');
      if (typeof window.CrewRouterLiquid?.toast === 'function') window.CrewRouterLiquid.toast(message, 'error', { title: tr('模型测试失败') });
      else syncApp?.showToast?.(message, 'error');
    }
  }

  function storeJob(job) {
    if (!job?.id) return;
    const previous = jobs.get(job.id);
    if (previous && !active(previous) && active(job)) return;
    jobs.set(job.id, job);
    jobsVersion++;
    if (previous) announceCompletion(job, previous);
  }

  function latestJobResults() {
    if (latestCacheVersion === jobsVersion && latestCacheMap) return latestCacheMap;
    const latestByModel = new Map();
    for (const job of jobs.values()) {
      for (const result of job.results || []) {
        if (!result || !result.modelId || !result.tested_at) continue;
        const key = String(result.modelId);
        const testedAt = new Date(result.tested_at).getTime();
        if (!Number.isFinite(testedAt)) continue;
        const current = latestByModel.get(key);
        if (current && current.testedAtMs >= testedAt) continue;
        latestByModel.set(key, { result, testedAtMs: testedAt });
      }
    }
    latestCacheVersion = jobsVersion;
    latestCacheMap = latestByModel;
    return latestByModel;
  }

  function renderModelTestCard(card, result) {
    if (!card || !syncApp || !result || (result.ok !== true && result.ok !== false)) return;
    const hint = syncApp._formatTestTooltip(result.tested_at);
    const resultKey = [
      result.ok === true ? '1' : '0',
      result.latency_ms ?? '',
      result.tokens_per_second ?? '',
      result.tested_at || '',
      hint || ''
    ].join('|');
    if (card._crTestResultKey === resultKey) return;
    card._crTestResultKey = resultKey;
    const ok = result.ok === true;
    for (const badge of card.querySelectorAll('.ml-model-test-badge')) badge.remove();

    if (!ok) {
      const ensureHost = () => {
        let nextHost = card.querySelector('.ml-model-item-badges');
        if (nextHost) return nextHost;
        const info = card.querySelector('.model-library-item-info');
        if (!info) return null;
        nextHost = document.createElement('div');
        nextHost.className = 'ml-model-item-badges';
        const name = info.querySelector('.model-library-item-name');
        if (name) name.insertAdjacentElement('afterend', nextHost);
        else info.prepend(nextHost);
        return nextHost;
      };
      const targetHost = ensureHost();
      if (targetHost) {
        let badge = targetHost.querySelector('.ml-model-test-badge.fail');
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'blora-tag ml-model-test-badge fail';
          targetHost.prepend(badge);
        }
        badge.dataset.variant = 'danger';
        badge.setAttribute('data-tested-at', result.tested_at || '');
        badge.removeAttribute('title');
        badge.textContent = tr('测试失败');
      }
    } else {
      const host = card.querySelector('.ml-model-item-badges');
      if (host && !host.children.length) host.remove();
    }

    const metrics = card.querySelector('.ml-card-test-metrics');
    if (!metrics) return;
    const hasMetric = value => ok && value != null && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0;
    const latency = hasMetric(result.latency_ms) ? Number(result.latency_ms) : null;
    const tps = hasMetric(result.tokens_per_second) ? syncApp._formatTestTps(result.tokens_per_second) : null;
    const metric = (label, value, unit) => `<div><dt>${escapeHtml(tr(label))}</dt><dd>${value == null ? '—' : `${escapeHtml(value)}<span class="ml-card-metric-unit"> ${unit}</span>`}</dd></div>`;
    setHTML(metrics, `${metric('延迟', latency == null ? null : latency < 1000 ? latency : Number((latency / 1000).toFixed(2)), latency >= 1000 ? 's' : 'ms')}${metric('吞吐', tps, 't/s')}`);
    if (hint) metrics.title = hint;
    else metrics.removeAttribute('title');
  }

  let resultRefreshPending = false;
  let resultRefreshResolvers = [];

  function applyLibraryResults() {
    if (!syncApp?._libraryData || jobs.size === 0) return;
    const latestByModel = latestJobResults();
    const cardsByModel = new Map();
    for (const card of document.querySelectorAll('#modelLibraryContent .ml-model-detail-card[data-model-id], #autoRouteSection .ml-model-detail-card[data-model-id]')) {
      const modelId = String(card.getAttribute('data-model-id') || '');
      if (!modelId) continue;
      let cards = cardsByModel.get(modelId);
      if (!cards) {
        cards = [];
        cardsByModel.set(modelId, cards);
      }
      cards.push(card);
    }

    const affectedProviders = new Map();

    for (const [modelId, latest] of latestByModel) {
      const outcome = syncApp._updateModelTestResult(modelId, latest.result, {
        refreshLists: false,
        deferProviderRefresh: true
      });
      for (const affected of outcome?.affectedProviders || []) {
        affectedProviders.set(affected.provider, affected);
      }
      const cardResult = outcome?.latestResult || latest.result;
      for (const card of cardsByModel.get(String(modelId)) || []) {
        renderModelTestCard(card, cardResult);
      }
    }

    for (const { team, provider } of affectedProviders.values()) {
      const summary = provider.test_summary || syncApp._computeProviderTestSummary(provider);
      provider.test_summary = summary;
      syncApp._refreshProviderTestSummary(team, provider, summary);
    }

    for (const [modelId, cards] of cardsByModel) {
      if (latestByModel.has(modelId)) continue;
      const model = syncApp._findLibraryModel?.(modelId);
      if (!model || (model.test_ok !== true && model.test_ok !== false)) continue;
      const result = {
        ok: model.test_ok,
        latency_ms: model.test_latency_ms,
        tokens_per_second: model.test_tokens_per_second,
        tested_at: model.test_tested_at
      };
      for (const card of cards) renderModelTestCard(card, result);
    }
  }

  function refreshLibraryResults() {
    if (!syncApp?._libraryData) return Promise.resolve();
    return new Promise(resolve => {
      resultRefreshResolvers.push(resolve);
      if (resultRefreshPending) return;
      resultRefreshPending = true;
      const flush = () => {
        resultRefreshPending = false;
        const resolvers = resultRefreshResolvers;
        resultRefreshResolvers = [];
        try { applyLibraryResults(); }
        finally { for (const done of resolvers) done(); }
      };
      if (!document.hidden && typeof requestAnimationFrame === 'function') requestAnimationFrame(flush);
      else Promise.resolve().then(flush);
    });
  }

  function confirmBatch(count) {
    const message = tr('模型测试将发送 {count} 条真实请求并按正常用量扣除积分，是否继续？').replace('{count}', String(count));
    if (typeof Dialog !== 'undefined' && typeof Dialog.confirm === 'function') {
      return Dialog.confirm(tr('开始测试'), message, { confirmText: tr('开始测试'), size: 'sm' });
    }
    if (typeof window.confirm === 'function') return window.confirm(message);
    return false;
  }

  async function request(path, body) {
    const headers = {};
    if (body !== undefined) {
      const csrf = await fetch('/api/csrf-token', { credentials: 'same-origin' });
      if (!csrf.ok) throw new Error(tr('无法读取安全令牌，请重试'));
      headers['Content-Type'] = 'application/json';
      const token = (await csrf.json()).token;
      if (token) headers['X-CSRF-Token'] = token;
    }
    const response = await fetch(`${API}${path}`, {
      method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(errorText(data.error || data.message) || `HTTP ${response.status}`);
    return data;
  }

  function mergeJob(job) {
    if (!job?.id) return;
    const current = jobs.get(job.id);
    if (current && !active(current) && active(job)) return;
    if (current && Number(current.completed || 0) > Number(job.completed || 0)) return;
    storeJob(job);
  }

  function createOrReuseJob(modelIds) {
    const scope = modelScopeKey(modelIds);
    const running = [...jobs.values()].find(job => active(job) && jobScopeKey(job) === scope);
    if (running) return Promise.resolve(running);
    if (starting.has(scope)) return starting.get(scope);
    let task;
    task = (async () => {
      try {
        const requestId = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const data = await request('', { modelIds, requestId });
        mergeJob(data.job);
        return data.job;
      } finally {
        if (starting.get(scope) === task) starting.delete(scope);
      }
    })();
    starting.set(scope, task);
    return task;
  }

  async function sync() {
    if (syncing) return syncing;
    syncing = (async () => {
      try {
        const data = await request('?limit=20');
        for (const job of data.jobs || []) mergeJob(job);
        const ids = [...jobs.values()].filter(active).map(job => job.id);
        if (selectedJob && !ids.includes(selectedJob) && active(jobs.get(selectedJob))) ids.push(selectedJob);
        await Promise.all(ids.map(async id => {
          const fresh = await request(`/${encodeURIComponent(id)}`);
          mergeJob(fresh.job);
        }));
        syncError = '';
        await refreshLibraryResults();
      } catch (error) {
        syncError = errorText(error) || tr('状态暂不可用');
      } finally {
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
    if (syncError) timer = setTimeout(sync, 12000);
    else timer = setTimeout(sync, document.hidden ? 30000 : [...jobs.values()].some(active) ? 3000 : 30000);
  }

  function ensurePolling() {
    if (timer || document.hidden || syncing) return;
    schedule();
  }

  function renderResultDialog() {
    if (!resultDialog) return;
    const job = jobs.get(selectedJob);
    if (!job) return;
    const title = document.getElementById('modelTestTitle');
    if (title) title.textContent = Number(job.total) === 1 ? tr('模型测试结果') : `${tr('模型测试结果')} (${job.total})`;
    const body = document.getElementById('modelTestModalBody');
    if (!body) return;
    if (active(job)) {
      const completed = Number(job.completed) || 0;
      const total = Number(job.total) || 0;
      setHTML(body, `<div class="model-test-task__progress">${job.error ? `<p class="model-test-task__error" role="alert">${escapeHtml(errorText(job.error))}</p>` : ''}
        <p>${escapeHtml(tr('测试进行中'))} · ${escapeHtml(tr('已完成'))} ${completed}/${total}</p>
        <blora-progress value="${total ? completed / total * 100 : 0}" label="${escapeHtml(tr('已完成'))} ${completed}/${total}"></blora-progress>
        <p>${escapeHtml(tr('关闭窗口后测试会继续，可在模型库顶部查看进度'))}</p>
        ${button('cancelModelTestTask', '取消测试', 'secondary', job.id)}</div>`);
      return;
    }
    if (!Array.isArray(job.results) || !job.results.length) {
      setHTML(body, `<p role="alert">${escapeHtml(errorText(job.error) || jobStatus(job))}</p>`);
      return;
    }
    syncApp?._renderTestResults(job.results, job.total, { title: jobStatus(job), task: true });
  }

  function ensureListener() {
    const modal = document.getElementById('modelTestModal');
    if (modal && !modal.dataset.modelTestListener) {
      modal.dataset.modelTestListener = '1';
      modal.addEventListener('blora-close', () => {
        if (resultDialog !== modal) return;
        resultDialog = null;
        selectedJob = '';
      });
    }
    if (!document.documentElement.dataset.modelTestTaskListeners) {
      document.documentElement.dataset.modelTestTaskListeners = '1';
      document.addEventListener('i18n:ready', () => {
        updateTaskBar();
        renderResultDialog();
      });
      window.addEventListener('crewrouter:model-test-updated', () => {
        if (document.getElementById('modelTestTaskBar')) {
          ensurePolling();
          sync();
        }
      });
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
          ensurePolling();
          sync();
        }
      });
      window.addEventListener('beforeunload', () => {
        clearTimeout(timer);
        timer = null;
      });
    }
    if (window.parent !== window) window.parent.postMessage({ type: 'crewrouter:model-test-ready' }, location.origin);
  }

  class ModelTestTasks {
    constructor(app) {
      this.app = app;
      syncApp = app;
      this._sync = sync;
      window.__crewRouterModelTestSync = sync;
      sync();
      this._cancel = async id => {
        const data = await request(`/${encodeURIComponent(id)}/cancel`, {});
        mergeJob(data.job);
        await refreshLibraryResults();
        updateTaskBar();
        renderResultDialog();
        schedule();
      };
      this._dismiss = id => {
        dismissed.add(String(id));
        try { localStorage.setItem('modelTestDismissed', JSON.stringify([...dismissed].slice(-200))); } catch (_) { /* Storage may be unavailable. */ }
        updateTaskBar();
      };
      this._open = async id => {
        selectedJob = id;
        ensureListener();
        resultDialog = document.getElementById('modelTestModal');
        const cached = jobs.get(id);
        if (cached) {
          renderResultDialog();
          this.app.showModal('modelTestModal');
        }
        try {
          const data = await request(`/${encodeURIComponent(id)}`);
          if (selectedJob !== id) return;
          mergeJob(data.job);
          await refreshLibraryResults();
          renderResultDialog();
          this.app.showModal('modelTestModal');
          updateTaskBar();
          schedule();
        } catch (error) {
          if (selectedJob !== id) return;
          if (cached) {
            renderResultDialog();
            this.app.showModal('modelTestModal');
            return;
          }
          const body = document.getElementById('modelTestModalBody');
          if (body) setHTML(body, `<p role="alert">${escapeHtml(errorText(error) || tr('状态暂不可用'))}</p>`);
          this.app.showModal('modelTestModal');
        }
      };
    }

    async start(modelIds) {
      const job = await createOrReuseJob(uniqueModelIds(modelIds));
      updateTaskBar();
      schedule();
      return job;
    }

    async startAndOpen(modelIds, buttonEl) {
      if (buttonEl) {
        buttonEl.disabled = true;
        setHTML(buttonEl, loadingSpinnerHtml('sm'));
      }
      try {
        const job = await this.start(modelIds);
        await this._open(job.id);
        return job;
      } catch (error) {
        this.app.showToast(errorText(error) || tr('请求失败'), 'error');
        return null;
      } finally {
        if (buttonEl) {
          buttonEl.disabled = false;
          setHTML(buttonEl, `<span data-fluent-icon="question-circle-16-regular" data-fluent-size="16" aria-hidden="true"></span> ${escapeHtml(tr('测试'))}`);
        }
      }
    }
  }

  Object.assign(parts, {
    _initModelTestTasks() {
      ensureListener();
      this._modelTestTasks ||= new ModelTestTasks(this);
      return this._modelTestTasks;
    },

    async testModel(modelId, buttonEl) {
      if (!modelId) {
        alert(tr('模型 ID 为空，请刷新重试'));
        return;
      }
      const batchInput = document.getElementById('modelTestBatchInput');
      if (batchInput) batchInput.value = '';
      const confirmed = await this._confirmTest();
      if (!confirmed) return;
      await this._initModelTestTasks().startAndOpen([modelId], buttonEl);
    },

    async _runBatchTest(modelIds, loadingMsg) {
      const uniqueIds = uniqueModelIds(modelIds);
      if (!uniqueIds.length) return;
      if (!await confirmBatch(uniqueIds.length)) return;
      if (loadingMsg) this.showToast(loadingMsg, 'info');
      await this._initModelTestTasks().startAndOpen(uniqueIds);
    },

    async _startModelTestBatch(modelIds) {
      const uniqueIds = uniqueModelIds(modelIds);
      if (!uniqueIds.length) return;
      await this._initModelTestTasks().startAndOpen(uniqueIds);
    },

    openModelTestTask(id) {
      return this._initModelTestTasks()._open(id);
    },

    cancelModelTestTask(id) {
      return this._initModelTestTasks()._cancel(id).catch(error => this.showToast(errorText(error) || tr('请求失败'), 'error'));
    },

    dismissModelTestTask(id) {
      return this._initModelTestTasks()._dismiss(id);
    },

    async refreshModelTestResults() {
      await refreshLibraryResults();
    },

    _renderTestResults(results, totalCount, options = {}) {
      if (!options.task) {
        selectedJob = '';
        resultDialog = null;
      }
      const body = document.getElementById('modelTestModalBody');
      if (body) setHTML(body, '');
      if (typeof previousRenderTestResults === 'function') {
        previousRenderTestResults.call(this, results, totalCount);
      }
      if (options.title && body) {
        const status = document.createElement('p');
        status.className = 'model-test-task__status';
        status.textContent = options.title;
        body.prepend(status);
      }
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
