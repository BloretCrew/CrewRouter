// public/js/admin/update.js — version & auto-update methods for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async checkUpdateBanner() {
      try {
        const resp = await fetch('/api/admin/update/check?silent=1', { credentials: 'same-origin' });
        if (!resp.ok) return;
        const data = await resp.json();
        if (data.unavailable) return;
        this._updateInfo = data;
        this.renderUpdateBanner(data);
        this.renderUpdatePanel(data);
        if (data.cached) this._setUpdateCheckNotice(data.message || t('显示上次检查结果'));
      } catch (_) {
        // A background version check must stay silent when the update service is unavailable.
      }
    },

    _setUpdateCheckNotice(message) {
      const el = document.getElementById('updateStatusLabel');
      if (el) el.textContent = message;
    },

    renderUpdateBanner(data) {
      let banner = document.getElementById('updateAvailableBanner');
      if (!data || !data.hasUpdate) {
        if (banner) banner.style.display = 'none';
        return;
      }

      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'updateAvailableBanner';
        banner.style.cssText =
          'background:var(--alert-info-bg);color:var(--alert-info-fg);padding:10px 16px;font-size:13px;border-bottom:1px solid var(--alert-info-border-strong);display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;';
        const main = document.querySelector('.main-content') || document.body;
        const header = main.querySelector('.content-header');
        if (header && header.nextSibling) {
          main.insertBefore(banner, header.nextSibling);
        } else {
          main.insertBefore(banner, main.firstChild);
        }
      }

      const cur = escapeHtml(data.currentVersion || '?');
      const lat = escapeHtml(data.latestVersion || '?');
      const linkHtml = data.htmlUrl && data.canApply === false
        ? `<a class="blora-button" href="${escapeHtml(data.htmlUrl)}" target="_blank" rel="noopener noreferrer" data-variant="secondary" data-size="sm">${t('前往 GitHub 下载')}</a>`
        : '';
      banner.innerHTML = `
        <span>${t('发现新版本')} <strong>v${lat}</strong>${t('（当前 v')}${cur}${t('）。建议在系统设置中一键更新。')}</span>
        <span style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="blora-button" onclick="adminApp.navigateTo('adminSettings')" data-variant="secondary" data-size="sm">${t('查看详情')}</button>
          <button type="button" class="blora-button" id="bannerUpdateApplyBtn" onclick="adminApp.applyUpdate()" data-variant="primary" data-size="sm">${t('一键更新')}</button>
          ${linkHtml}
        </span>
      `;
      banner.style.display = 'flex';

      const applyBtn = document.getElementById('bannerUpdateApplyBtn');
      if (applyBtn && (data.canApply === false || data.packageAvailable === false)) {
        applyBtn.disabled = true;
        applyBtn.title = data.reason || t('当前环境不支持一键更新');
      }
    },

    async loadUpdatePanel() {
      try {
        const statusResp = await fetch('/api/admin/update/status', { credentials: 'same-origin' });
        if (statusResp.ok) {
          const st = await statusResp.json();
          if (st.currentVersion || st.latestVersion || st.phase) {
            this.renderUpdatePanel(st);
          }
        }
        await this.loadUpdateConfig();
        if (!this._updateInfo) {
          await this.checkForUpdate(false);
        } else {
          this.renderUpdatePanel(this._updateInfo);
        }
      } catch (_) {
        // The status endpoint is optional while the updater is unreachable.
      }
    },

    async loadUpdateConfig() {
      try {
        const resp = await fetch('/api/admin/update/config', { credentials: 'same-origin' });
        if (!resp.ok) return null;
        const cfg = await resp.json();
        this._updateConfig = cfg;
        this.renderUpdateConfig(cfg);
        return cfg;
      } catch (_) {
        return null;
      }
    },

    renderUpdateConfig(cfg, noticeText) {
      if (!cfg) return;
      const toggle = document.getElementById('updateAutoInstallToggle');
      const channelEl = document.getElementById('updateChannelSelect');
      const intervalEl = document.getElementById('updateIntervalInput');
      const hintEl = document.getElementById('updateConfigHint');

      if (toggle) {
        toggle.checked = Boolean(cfg.autoInstall);
        toggle.disabled = Boolean(cfg.disabledByEnv || cfg.canApply === false);
      }
      if (channelEl) {
        channelEl.value = cfg.channel || 'beta';
        channelEl.disabled = Boolean(cfg.channelLockedByEnv);
      }
      if (intervalEl) intervalEl.value = cfg.checkIntervalHours || 6;

      if (hintEl) {
        if (noticeText) {
          hintEl.textContent = noticeText;
        } else if (cfg.disabledByEnv && cfg.envReason) {
          hintEl.textContent = cfg.envReason;
        } else if (cfg.canApply === false && cfg.runtimeReason) {
          hintEl.textContent = `${t('当前环境不支持自动安装，仅提供版本检查提示：')}${cfg.runtimeReason}`;
        } else if (cfg.autoInstall) {
          hintEl.textContent = t('已开启自动安装：发现新版本时将自动下载、校验并重启服务。');
        } else {
          hintEl.textContent = t('当前仅自动检查并在后台提示新版本；开启自动安装后将自动下载并重启。');
        }
      }
    },

    async saveUpdateConfig() {
      const toggle = document.getElementById('updateAutoInstallToggle');
      const channelEl = document.getElementById('updateChannelSelect');
      const intervalEl = document.getElementById('updateIntervalInput');
      const saveBtn = document.getElementById('updateSaveConfigBtn');
      const payload = {
        autoInstall: Boolean(toggle && toggle.checked),
        channel: (channelEl && channelEl.value) || 'beta',
        checkIntervalHours: Number(intervalEl ? intervalEl.value : 6),
      };
      if (!Number.isInteger(payload.checkIntervalHours) || payload.checkIntervalHours < 1 || payload.checkIntervalHours > 72) {
        this.renderUpdateConfig(this._updateConfig || { channel: payload.channel, checkIntervalHours: 6 }, t('检查间隔必须是 1–72 的整数小时。'));
        return false;
      }

      if (saveBtn) {
        saveBtn.disabled = true;
        setButtonLoading(saveBtn, t('保存中…'));
      }
      try {
        const csrf = await fetch('/api/csrf-token', { credentials: 'same-origin' }).then(r => (r.ok ? r.json() : {})).catch(() => ({}));
        const headers = { 'Content-Type': 'application/json' };
        if (csrf.token) headers['X-CSRF-Token'] = csrf.token;
        const resp = await fetch('/api/admin/update/config', {
          method: 'PUT',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify(payload),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(data.error || `${t('保存失败 (')}${resp.status})`);
        this._updateConfig = data;
        this.renderUpdateConfig(data, t('自动更新设置已保存。'));
        if (this._updateInfo) {
          this._updateInfo.channel = data.channel;
          this._updateInfo.autoInstall = data.autoInstall;
        }
        if (this._updateInfo && data.channel) {
          this.checkForUpdate(false).catch(() => {});
        }
        return true;
      } catch (err) {
        this.renderUpdateConfig(this._updateConfig, err.message || t('保存失败'));
        if (typeof Dialog !== 'undefined') {
          await Dialog.alert(t('保存失败'), escapeHtml(err.message || t('网络错误')));
        }
        return false;
      } finally {
        if (saveBtn) {
          saveBtn.disabled = false;
          clearButtonLoading(saveBtn, t('保存自动更新设置'));
        }
      }
    },

    async checkForUpdate(interactive = true) {
      const checkBtn = document.getElementById('updateCheckBtn');
      if (checkBtn) {
        checkBtn.disabled = true;
        setButtonLoading(checkBtn, t('检查中…'));
      }
      this.setUpdateProgress(true, t('正在检查更新…'), 10);

      try {
        const resp = await fetch('/api/admin/update/check', { credentials: 'same-origin' });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          throw new Error(data.error || `${t('检查失败 (')}${resp.status})`);
        }
        this._updateInfo = data;
        this.renderUpdateBanner(data);
        this.renderUpdatePanel(data);
        if (data.cached) this._setUpdateCheckNotice(data.message || t('显示上次检查结果'));
        this.setUpdateProgress(false);

        if (interactive) {
          if (data.noReleaseForChannel) {
            if (typeof Dialog !== 'undefined') {
              await Dialog.alert(t('未找到可用版本'), t('当前更新渠道暂无符合条件的 Release，可尝试切换更新渠道。'));
            }
          } else if (data.hasUpdate) {
            if (typeof Dialog !== 'undefined') {
              await Dialog.alert(
                t('发现新版本'),
                `${t('最新版本 ')}<strong>v${escapeHtml(data.latestVersion)}${'</strong>' + t('，当前 v')}${escapeHtml(data.currentVersion)}${t('。可点击「一键更新」安装。')}`
              );
            } else {
              alert(`${t('发现新版本 v')}${data.latestVersion}${t('（当前 v')}${data.currentVersion}）`);
            }
          } else {
            if (typeof Dialog !== 'undefined') {
              await Dialog.alert(t('已是最新'), `${t('当前版本 v')}${escapeHtml(data.currentVersion)}${t('已是最新。')}`);
            } else {
              alert(`${t('已是最新版本 v')}${data.currentVersion}`);
            }
          }
        }
        return data;
      } catch (err) {
        this.setUpdateProgress(true, err.message || t('检查失败'), 0);
        if (interactive) {
          if (typeof Dialog !== 'undefined') {
            await Dialog.alert(t('检查失败'), escapeHtml(err.message || t('网络错误')));
          } else {
            alert(err.message || t('检查更新失败'));
          }
        }
        return null;
      } finally {
        if (checkBtn) {
          checkBtn.disabled = false;
          clearButtonLoading(checkBtn, t('检查更新'));
        }
      }
    },

    renderUpdatePanel(data) {
      if (!data) return;
      const curEl = document.getElementById('updateCurrentVersion');
      const latEl = document.getElementById('updateLatestVersion');
      const statusEl = document.getElementById('updateStatusLabel');
      const checkedEl = document.getElementById('updateLastChecked');
      const hintEl = document.getElementById('updateCanApplyHint');
      const applyBtn = document.getElementById('updateApplyBtn');
      const releaseLink = document.getElementById('updateReleaseLink');
      const notesBox = document.getElementById('updateReleaseNotesBox');
      const notesEl = document.getElementById('updateReleaseNotes');
      const channelLabel = document.getElementById('updateChannelLabel');

      if (curEl) curEl.textContent = data.currentVersion ? `v${data.currentVersion}` : '-';
      const settingsVersion = document.getElementById('adminSettingsVersionLabel');
      if (settingsVersion && data.currentVersion) settingsVersion.textContent = `v${data.currentVersion}`;
      if (latEl) {
        latEl.textContent = data.latestVersion ? `v${data.latestVersion}` : '-';
        latEl.style.color = data.hasUpdate ? 'var(--status-info)' : '';
      }
      if (channelLabel) {
        channelLabel.textContent = data.channel === 'stable' ? t('正式版') : t('Beta 测试版');
      }
      if (statusEl) {
        if (data.phase === 'error') {
          statusEl.textContent = t('更新失败');
          statusEl.style.color = 'var(--danger)';
        } else if (data.hasUpdate) {
          statusEl.textContent = t('有可用更新');
          statusEl.style.color = 'var(--status-info)';
        } else if (data.latestVersion || data.phase === 'up_to_date') {
          statusEl.textContent = t('已是最新');
          statusEl.style.color = 'var(--status-success)';
        } else {
          statusEl.textContent = t('未检查');
          statusEl.style.color = '';
        }
      }
      if (checkedEl) {
        checkedEl.textContent = data.lastCheckedAt ? CRTime.formatTime(data.lastCheckedAt) : '-';
      }
      if (hintEl) {
        if (data.canApply === false && data.reason) {
          hintEl.style.display = 'block';
          hintEl.textContent = data.reason;
        } else if (data.packageAvailable === false && data.hasUpdate) {
          hintEl.style.display = 'block';
          hintEl.textContent = t('该 Release 未提供服务端直接运行更新包，请前往 GitHub Release 页面查看。');
        } else {
          hintEl.style.display = 'none';
          hintEl.textContent = '';
        }
      }
      if (releaseLink) {
        if (data.htmlUrl) {
          releaseLink.href = data.htmlUrl;
          releaseLink.style.display = '';
        } else {
          releaseLink.removeAttribute('href');
          releaseLink.style.display = 'none';
        }
      }
      if (notesBox && notesEl) {
        const bodyText = String(data.body || '').trim();
        if (bodyText) {
          notesEl.textContent = bodyText.slice(0, 4000);
          notesBox.style.display = 'block';
        } else {
          notesEl.textContent = '';
          notesBox.style.display = 'none';
        }
      }
      if (applyBtn) {
        applyBtn.disabled = !(data.hasUpdate && data.canApply !== false && data.packageAvailable !== false);
      }
      if (this._updateConfig) {
        const toggle = document.getElementById('updateAutoInstallToggle');
        if (toggle && data.canApply === false) toggle.disabled = true;
        else if (toggle && this._updateConfig.disabledByEnv) toggle.disabled = true;
      }
    },

    setUpdateProgress(show, text, progress) {
      const box = document.getElementById('updateProgressBox');
      const textEl = document.getElementById('updateProgressText');
      const bar = document.getElementById('updateProgressBar');
      if (!box) return;
      box.style.display = show ? 'block' : 'none';
      if (textEl && text != null) textEl.textContent = text;
      if (bar && progress != null) bar.style.width = `${Math.max(0, Math.min(100, progress))}%`;
      if (show && progress === 0 && text && /失败|错误/.test(text)) {
        box.style.background = 'var(--alert-error-bg)';
        box.style.color = 'var(--alert-error-fg)';
        box.style.borderColor = 'var(--alert-error-border)';
      } else if (show) {
        box.style.background = 'var(--alert-info-bg)';
        box.style.color = 'var(--alert-info-fg)';
        box.style.borderColor = 'var(--alert-info-border)';
      }
    },

    async applyUpdate() {
      const info = this._updateInfo;
      if (!info || !info.hasUpdate) {
        const fresh = await this.checkForUpdate(false);
        if (!fresh || !fresh.hasUpdate) {
          if (typeof Dialog !== 'undefined') {
            await Dialog.alert(t('无需更新'), t('当前已是最新版本。'));
          } else {
            alert(t('当前已是最新版本'));
          }
          return;
        }
      }

      if (this._updateInfo && (this._updateInfo.canApply === false || this._updateInfo.packageAvailable === false)) {
        const msg = this._updateInfo.reason || t('当前环境不支持一键更新');
        if (typeof Dialog !== 'undefined') {
          await Dialog.alert(t('无法更新'), escapeHtml(msg));
        } else {
          alert(msg);
        }
        return;
      }

      const toVer = (this._updateInfo && this._updateInfo.latestVersion) || t('最新版');
      let confirmed = true;
      if (typeof Dialog !== 'undefined') {
        confirmed = await Dialog.confirm(
          t('确认一键更新'),
          `${t('将下载并安装 ')}<strong>v${escapeHtml(toVer)}</strong>${t('，服务会短暂中断并自动重启。')}${'<br><br>' + t('配置文件 config.json 与数据库不会被覆盖。是否继续？')}`,
          { confirmText: t('开始更新'), cancelText: t('取消') }
        );
      } else {
        confirmed = confirm(`${t('确认更新到 v')}${toVer}${t('？服务将短暂中断并自动重启。')}`);
      }
      if (!confirmed) {
        return;
      }

      const applyBtn = document.getElementById('updateApplyBtn');
      const checkBtn = document.getElementById('updateCheckBtn');
      const bannerBtn = document.getElementById('bannerUpdateApplyBtn');
      if (applyBtn) {
        applyBtn.disabled = true;
        setButtonLoading(applyBtn, t('更新中…'));
      }
      if (checkBtn) checkBtn.disabled = true;
      if (bannerBtn) bannerBtn.disabled = true;

      this.setUpdateProgress(true, t('开始下载安装…'), 5);
      this._startUpdateStatusPoll();

      try {
        const resp = await fetch('/api/admin/update/apply', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
        });
        const data = await resp.json().catch(() => ({}));

        if (!resp.ok) {
          throw new Error(data.error || `${t('更新失败 (')}${resp.status})`);
        }

        this.setUpdateProgress(true, data.message || t('安装完成，正在重启…'), 95);
        await this._waitForServerRestart(data.toVersion || toVer);
      } catch (err) {
        const msg = err.message || String(err);
        if (/Failed to fetch|NetworkError|network|fetch|ECONNRESET|aborted/i.test(msg)) {
          this.setUpdateProgress(true, t('连接已断开，等待服务重启…'), 90);
          await this._waitForServerRestart(toVer);
        } else {
          this._stopUpdateStatusPoll();
          this.setUpdateProgress(true, msg, 0);
          if (typeof Dialog !== 'undefined') {
            await Dialog.alert(t('更新失败'), escapeHtml(msg));
          } else {
            alert(msg);
          }
          if (applyBtn) {
            applyBtn.disabled = false;
            clearButtonLoading(applyBtn, t('一键更新'));
          }
          if (checkBtn) checkBtn.disabled = false;
          if (bannerBtn) bannerBtn.disabled = false;
        }
      }
    },

    _startUpdateStatusPoll() {
      this._stopUpdateStatusPoll();
      this._updatePollTimer = setInterval(async () => {
        try {
          const resp = await fetch('/api/admin/update/status', { credentials: 'same-origin' });
          if (!resp.ok) return;
          const st = await resp.json();
          if (st.message != null) {
            this.setUpdateProgress(true, st.message, st.progress != null ? st.progress : 50);
          }
          if (st.phase === 'error') {
            this._stopUpdateStatusPoll();
            this.setUpdateProgress(true, st.error || st.message || t('更新失败'), 0);
          }
        } catch (_) {
          // 重启中可能失败，忽略
        }
      }, 1000);
    },

    _stopUpdateStatusPoll() {
      if (this._updatePollTimer) {
        clearInterval(this._updatePollTimer);
        this._updatePollTimer = null;
      }
    },

    async _waitForServerRestart(expectedVersion) {
      this._stopUpdateStatusPoll();
      this.setUpdateProgress(true, t('服务正在重启，请稍候…'), 96);

      const maxAttempts = 60;
      for (let i = 0; i < maxAttempts; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        try {
          const resp = await fetch('/api/version', { credentials: 'same-origin', cache: 'no-store' });
          if (!resp.ok) continue;
          const data = await resp.json();
          if (data && data.version) {
            this.setUpdateProgress(true, `${t('服务已恢复（v')}${data.version}）`, 100);
            if (typeof Dialog !== 'undefined') {
              await Dialog.alert(
                t('更新完成'),
                `${t('服务已重启。当前版本：')}<strong>v${escapeHtml(data.version)}</strong>`
              );
            } else {
              alert(`${t('更新完成，当前版本 v')}${data.version}`);
            }
            window.location.reload();
            return;
          }
        } catch (_) {
          // The service may still be restarting; retry on the next poll.
        }
        this.setUpdateProgress(
          true,
          `${t('等待服务恢复… (')}${i + 1}/${maxAttempts})`,
          96 + Math.min(3, Math.floor(i / 20))
        );
      }

      this.setUpdateProgress(true, t('等待超时：请手动刷新页面或检查服务是否已启动'), 0);
      if (typeof Dialog !== 'undefined') {
        await Dialog.alert(
          t('请手动确认'),
          t('服务可能已更新并重启，但页面未能自动连上。请刷新页面或检查进程状态。')
        );
      } else {
        alert(t('请手动刷新页面确认更新结果'));
      }
      const applyBtn = document.getElementById('updateApplyBtn');
      const checkBtn = document.getElementById('updateCheckBtn');
      if (applyBtn) {
        applyBtn.disabled = false;
        clearButtonLoading(applyBtn, t('一键更新'));
      }
      if (checkBtn) checkBtn.disabled = false;
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
