// public/js/admin/cloud-agent-host.js — 云端 Agent Worker 宿主配置向导。
(function (parts) {
  'use strict';

  const JOB_POLL_MS = 1500;
  let activeJobTimer = null;

  function el(id) {
    return document.getElementById(id);
  }

  function setText(id, text, isError = false) {
    const node = el(id);
    if (!node) return;
    node.textContent = text || '';
    node.style.color = isError ? 'var(--status-danger, #c0392b)' : '';
  }

  function setBusy(ids, busy) {
    for (const id of ids) {
      const node = el(id);
      if (node) node.disabled = !!busy;
    }
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formValues() {
    return {
      host: (el('cloudAgentHostSsh')?.value || '').trim(),
      rootDir: (el('cloudAgentHostRootDir')?.value || '').trim(),
      image: (el('cloudAgentHostImage')?.value || '').trim() || 'cr-cloud-agent:local',
      rootless: el('cloudAgentHostRootless')?.checked === true,
      bloraBinPath: (el('cloudAgentHostBloraBin')?.value || '').trim(),
    };
  }

  function fillConfig(config) {
    if (!config) return;
    if (el('cloudAgentHostSsh')) el('cloudAgentHostSsh').value = config.host || '';
    if (el('cloudAgentHostRootDir')) el('cloudAgentHostRootDir').value = config.rootDir || '';
    if (el('cloudAgentHostImage')) el('cloudAgentHostImage').value = config.image || 'cr-cloud-agent:local';
    if (el('cloudAgentHostRootless')) el('cloudAgentHostRootless').checked = config.rootless === true;
    if (el('cloudAgentHostBloraBin')) el('cloudAgentHostBloraBin').value = config.bloraBinPath || '';
  }

  function renderWorkers(workers) {
    const body = el('cloudAgentHostWorkersBody');
    const summary = el('cloudAgentHostWorkersSummary');
    const list = Array.isArray(workers) ? workers : [];
    if (summary) {
      const ready = list.filter(w => w.status === 'ready').length;
      summary.textContent = list.length
        ? `已启用 ${list.length} 个用户，其中 ${ready} 个 Worker 就绪`
        : '暂无已启用云端 Agent 的用户';
    }
    if (!body) return;
    body.innerHTML = list.map(w => {
      const statusLabel = {
        ready: '已就绪', failed: '失败', provisioning: '开通中', pending: '待创建', disabled: '已停止',
      }[w.status] || w.status || '-';
      return `<tr>
        <td>#${escapeHtml(w.userId)} ${escapeHtml(w.username || '')}</td>
        <td>${escapeHtml(w.mode || 'light')}</td>
        <td>${escapeHtml(w.quotaMb ?? 0)} MB</td>
        <td>${escapeHtml(statusLabel)}${w.error ? `：${escapeHtml(w.error)}` : ''}</td>
        <td>${escapeHtml(w.host || '-')}</td>
        <td>${escapeHtml(w.containerName || '-')}</td>
      </tr>`;
    }).join('');
  }

  function renderProbe(result) {
    const box = el('cloudAgentHostProbeResult');
    if (!box) return;
    if (!result) { box.textContent = ''; return; }
    if (!result.ok) {
      const lines = [`探测失败：${result.error || '未知错误'}`];
      if (result.hostKeyRequired) lines.push('需要先确认主机密钥指纹。');
      box.textContent = lines.join('\n');
      return;
    }
    box.textContent = [
      `主机：${result.hostname || '-'}`,
      `系统：${result.prettyName || '-'}`,
      `用户：${result.user || '-'} (uid=${result.uid ?? '-'})`,
      `Podman：${result.podmanVersion || '未安装'}`,
      `运行模式：${result.rootless ? 'rootless（keep-id）' : 'rootful（独立 UID 映射）'}`,
      `工作区目录：${formValues().rootDir || '-'}（${result.rootDirWritable ? '可写' : '不可写/不存在'}）`,
      `文件系统：${result.fstype || '-'}，磁盘配额：${result.quotaSupported ? '可用' : '不可用（rootless 或非 XFS prjquota）'}`,
      `镜像 ${formValues().image || '-'}：${result.imageExists ? '已存在' : '不存在，需要构建'}`,
      `现有 Worker 容器数：${result.workerCount ?? 0}`,
    ].join('\n');
  }

  function showHostKeys(keys) {
    const panel = el('cloudAgentHostKeyPanel');
    const list = el('cloudAgentHostKeyList');
    if (!panel || !list) return;
    const items = Array.isArray(keys) ? keys : [];
    if (!items.length) {
      panel.hidden = true;
      list.textContent = '';
      return;
    }
    panel.hidden = false;
    list.innerHTML = items.map(k =>
      `<label style="display:flex;gap:8px;align-items:flex-start;margin:6px 0;"><input type="radio" name="cloudAgentHostKeyChoice" value="${escapeHtml(k.fingerprint || '')}"><span><code>${escapeHtml(k.fingerprint || '')}</code><br><small>${escapeHtml(k.type || '')} ${escapeHtml(k.summary || '')}</small></span></label>`
    ).join('');
  }

  async function api(path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        const csrf = await fetch('/api/csrf-token', { credentials: 'same-origin' }).then(r => (r.ok ? r.json() : {})).catch(() => ({}));
        if (csrf.token) headers['X-CSRF-Token'] = csrf.token;
      } catch (_) {}
    }
    const response = await fetch(path, {
      ...options,
      credentials: 'same-origin',
      headers,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data?.error || '请求失败');
    }
    return data;
  }

  function stopJobPolling() {
    if (activeJobTimer) {
      clearTimeout(activeJobTimer);
      activeJobTimer = null;
    }
  }

  function pollJob(jobId, { logId, statusId, onDone }) {
    stopJobPolling();
    const tick = async () => {
      try {
        const data = await api(`/api/admin/cloud-agent/host/jobs/${encodeURIComponent(jobId)}`);
        const job = data.job || {};
        const logs = Array.isArray(job.logs) ? job.logs.join('\n') : '';
        const logNode = el(logId);
        if (logNode) {
          logNode.textContent = logs;
          logNode.scrollTop = logNode.scrollHeight;
        }
        const stateLabel = job.status === 'done' ? '完成' : (job.status === 'failed' ? '失败' : '执行中');
        setText(statusId, `${stateLabel}${job.error ? `：${job.error}` : ''}`, job.status === 'failed');
        if (job.status === 'done' || job.status === 'failed') {
          activeJobTimer = null;
          if (onDone) onDone(job);
          return;
        }
      } catch (error) {
        setText(statusId, error.message || '读取任务状态失败', true);
      }
      activeJobTimer = setTimeout(tick, JOB_POLL_MS);
    };
    tick();
  }

  async function startReprovision() {
    setBusy(['cloudAgentHostReprovisionBtn'], true);
    setText('cloudAgentHostReprovisionStatus', '正在启动重建任务...');
    try {
      const data = await api('/api/admin/cloud-agent/host/reprovision', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (!data.ok) throw new Error(data.error || '启动重建失败');
      const jobId = data.job?.id;
      if (!jobId) throw new Error('未返回任务 ID');
      pollJob(jobId, {
        logId: 'cloudAgentHostReprovisionLog',
        statusId: 'cloudAgentHostReprovisionStatus',
        onDone: () => {
          setBusy(['cloudAgentHostReprovisionBtn'], false);
          loadCloudAgentHostWizard(true);
        },
      });
    } catch (error) {
      setText('cloudAgentHostReprovisionStatus', error.message || '启动重建失败', true);
      setBusy(['cloudAgentHostReprovisionBtn'], false);
    }
  }

  function bindCloudAgentHostWizard() {
    const probeBtn = el('cloudAgentHostProbeBtn');
    if (probeBtn && !probeBtn.dataset.bound) {
      probeBtn.dataset.bound = '1';
      probeBtn.addEventListener('click', async () => {
        setBusy(['cloudAgentHostProbeBtn'], true);
        setText('cloudAgentHostWizardStatus', '正在探测 SSH 主机...');
        showHostKeys([]);
        try {
          const result = await api('/api/admin/cloud-agent/host/probe', {
            method: 'POST',
            body: JSON.stringify(formValues()),
          });
          renderProbe(result);
          if (result.hostKeyRequired) {
            showHostKeys(result.keys || []);
            setText('cloudAgentHostWizardStatus', '主机密钥需要确认，请选择指纹并点击“确认信任主机密钥”。', true);
          } else if (result.ok) {
            if (el('cloudAgentHostRootless')) el('cloudAgentHostRootless').checked = result.rootless === true;
            setText('cloudAgentHostWizardStatus', '探测成功，可保存配置或继续构建镜像/验证。');
          } else {
            setText('cloudAgentHostWizardStatus', result.error || '探测失败', true);
          }
        } catch (error) {
          setText('cloudAgentHostWizardStatus', error.message || '探测失败', true);
        } finally {
          setBusy(['cloudAgentHostProbeBtn'], false);
        }
      });
    }

    const trustBtn = el('cloudAgentHostTrustKeyBtn');
    if (trustBtn && !trustBtn.dataset.bound) {
      trustBtn.dataset.bound = '1';
      trustBtn.addEventListener('click', async () => {
        const chosen = document.querySelector('input[name="cloudAgentHostKeyChoice"]:checked');
        if (!chosen) {
          setText('cloudAgentHostWizardStatus', '请先选择一个主机密钥指纹。', true);
          return;
        }
        setBusy(['cloudAgentHostTrustKeyBtn'], true);
        try {
          const data = await api('/api/admin/cloud-agent/host/trust-key', {
            method: 'POST',
            body: JSON.stringify({ ...formValues(), fingerprint: chosen.value }),
          });
          if (!data.ok) throw new Error(data.error || '确认主机密钥失败');
          showHostKeys([]);
          setText('cloudAgentHostWizardStatus', '已信任主机密钥，请重新探测。');
        } catch (error) {
          setText('cloudAgentHostWizardStatus', error.message || '确认主机密钥失败', true);
        } finally {
          setBusy(['cloudAgentHostTrustKeyBtn'], false);
        }
      });
    }

    const saveBtn = el('cloudAgentHostSaveBtn');
    if (saveBtn && !saveBtn.dataset.bound) {
      saveBtn.dataset.bound = '1';
      saveBtn.addEventListener('click', async () => {
        setBusy(['cloudAgentHostSaveBtn'], true);
        try {
          const data = await api('/api/admin/cloud-agent/host/save', {
            method: 'POST',
            body: JSON.stringify(formValues()),
          });
          if (!data.ok) throw new Error(data.error || '保存失败');
          fillConfig(data.config);
          setText('cloudAgentHostWizardStatus', '宿主配置已保存，立即生效。');
        } catch (error) {
          setText('cloudAgentHostWizardStatus', error.message || '保存失败', true);
        } finally {
          setBusy(['cloudAgentHostSaveBtn'], false);
        }
      });
    }

    const verifyBtn = el('cloudAgentHostVerifyBtn');
    if (verifyBtn && !verifyBtn.dataset.bound) {
      verifyBtn.dataset.bound = '1';
      verifyBtn.addEventListener('click', async () => {
        setBusy(['cloudAgentHostVerifyBtn'], true);
        setText('cloudAgentHostWizardStatus', '正在验证容器运行环境...');
        try {
          const result = await api('/api/admin/cloud-agent/host/verify', {
            method: 'POST',
            body: JSON.stringify(formValues()),
          });
          if (!result.ok) throw new Error(result.error || '验证失败');
          setText('cloudAgentHostWizardStatus', `验证成功：${result.output || '容器可正常启动'}`);
        } catch (error) {
          setText('cloudAgentHostWizardStatus', error.message || '验证失败', true);
        } finally {
          setBusy(['cloudAgentHostVerifyBtn'], false);
        }
      });
    }

    const buildBtn = el('cloudAgentHostBuildBtn');
    if (buildBtn && !buildBtn.dataset.bound) {
      buildBtn.dataset.bound = '1';
      buildBtn.addEventListener('click', async () => {
        setBusy(['cloudAgentHostBuildBtn'], true);
        setText('cloudAgentHostBuildStatus', '正在启动镜像构建...');
        const logNode = el('cloudAgentHostBuildLog');
        if (logNode) logNode.textContent = '';
        try {
          const data = await api('/api/admin/cloud-agent/host/build-image', {
            method: 'POST',
            body: JSON.stringify(formValues()),
          });
          if (!data.ok) throw new Error(data.error || '启动构建失败');
          const jobId = data.job?.id;
          if (!jobId) throw new Error('未返回任务 ID');
          pollJob(jobId, {
            logId: 'cloudAgentHostBuildLog',
            statusId: 'cloudAgentHostBuildStatus',
            onDone: () => setBusy(['cloudAgentHostBuildBtn'], false),
          });
        } catch (error) {
          setText('cloudAgentHostBuildStatus', error.message || '启动构建失败', true);
          setBusy(['cloudAgentHostBuildBtn'], false);
        }
      });
    }

    const reprovisionBtn = el('cloudAgentHostReprovisionBtn');
    if (reprovisionBtn && !reprovisionBtn.dataset.bound) {
      reprovisionBtn.dataset.bound = '1';
      reprovisionBtn.addEventListener('click', startReprovision);
    }
  }

  Object.assign(parts, {
    async loadCloudAgentHostWizard() {
      bindCloudAgentHostWizard();
      const statusId = 'cloudAgentHostWizardStatus';
      setText('cloudAgentHostSource', '正在读取宿主配置...');
      try {
        const data = await api('/api/admin/cloud-agent/host');
        fillConfig(data.config);
        renderWorkers(data.workers || []);
        const sourceLabel = data.source === 'settings' ? '后台设置' : '环境变量（未在向导中保存过）';
        setText('cloudAgentHostSource', `当前配置来源：${sourceLabel}`);
        const bins = Array.isArray(data.bloraBins) ? data.bloraBins : [];
        const datalist = el('cloudAgentHostBloraBins');
        if (datalist) {
          datalist.innerHTML = bins.map(item =>
            `<option value="${escapeHtml(item.path)}">${escapeHtml(`${item.label}${item.exists ? `（${Math.round((item.size || 0) / 1024 / 1024)} MiB）` : '（不存在）'}`)}</option>`
          ).join('');
        }
        setText(statusId, '');
      } catch (error) {
        setText('cloudAgentHostSource', error.message || '读取配置失败', true);
      }
    },
  });

  window.addEventListener('crewrouter:admin-settings-category', (event) => {
    if (event?.detail?.category !== 'agent') return;
    const app = window.adminApp || (typeof adminApp !== 'undefined' ? adminApp : null);
    if (app && typeof app.loadCloudAgentHostWizard === 'function') {
      app.loadCloudAgentHostWizard();
    }
  });
  document.addEventListener('DOMContentLoaded', () => {
    bindCloudAgentHostWizard();
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
