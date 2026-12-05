'use strict';

const api = window.crewrouterDesktop;
const settingsButton = document.getElementById('settings');
const runtimeError = document.getElementById('runtime-error');
const statusEl = document.getElementById('status');
const statusPanel = document.getElementById('status-panel');
const statusResult = document.getElementById('status-result');
const stepsEl = document.getElementById('oobe-steps');
const introEl = document.getElementById('intro');
const panels = {
  welcome: document.getElementById('welcome-panel'),
  local: document.getElementById('local-profile-panel'),
  remote: document.getElementById('remote-method-panel'),
  custom: document.getElementById('custom-target-panel'),
};
const localField = document.getElementById('local-username-field');
const customField = document.getElementById('custom-url-field');
const localError = document.getElementById('local-username-error');
const customError = document.getElementById('url-error');
let currentStep = 'welcome';
let isBusy = false;

function showRuntimeError(message) {
  if (runtimeError) runtimeError.textContent = message;
  if (statusEl) statusEl.textContent = message;
  if (statusPanel) statusPanel.hidden = false;
  if (statusResult) { statusResult.setAttribute('variant', 'error'); statusResult.setAttribute('title', '桌面桥接加载失败'); statusResult.setAttribute('description', message); }
}
if (!api) { showRuntimeError('桌面桥接加载失败，请重启应用后重试。'); throw new Error('CrewRouter Desktop preload API unavailable'); }

function mountIcons() { if (window.FluentIcons) FluentIcons.mount(document); }
mountIcons();

function fieldValue(field) { return String(field?.value || '').trim(); }
function setFieldError(field, element, message = '') { element.textContent = message; if (message) field.setAttribute('error', message); else field.removeAttribute('error'); }
function setStatus(message, variant = 'info') {
  statusPanel.hidden = false;
  statusEl.textContent = message;
  statusResult.setAttribute('variant', variant);
  statusResult.setAttribute('title', variant === 'error' ? '需要处理' : variant === 'success' ? '已完成' : '正在处理');
  statusResult.setAttribute('description', message);
}
function updateProgress(step) {
  const index = step === 'welcome' ? 0 : (step === 'local' || step === 'remote' ? 1 : 2);
  stepsEl.setAttribute('current', String(index));
  stepsEl.current = index;
  stepsEl.setCurrent?.(index);
}
function focusStep(step) {
  const target = step === 'welcome' ? document.getElementById('local') : step === 'local' ? localField : step === 'remote' ? document.getElementById('official-remote') : customField;
  window.requestAnimationFrame(() => target?.focus?.());
}
function renderStep(step, { focus = true } = {}) {
  currentStep = step;
  Object.entries(panels).forEach(([name, panel]) => { panel.hidden = name !== step; });
  updateProgress(step);
  statusPanel.hidden = true;
  if (focus) focusStep(step);
}
function setBusy(value) {
  isBusy = value;
  document.querySelectorAll('button').forEach((button) => { button.disabled = value; if (value) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy'); });
  [localField, customField].forEach((field) => { if (field) field.toggleAttribute('disabled', value); });
}
function showError(error, field, errorElement) { setBusy(false); if (field) setFieldError(field, errorElement, error?.message || '连接失败，请检查地址后重试。'); setStatus(error?.message || '连接失败，请检查地址后重试。', 'error'); }
function validateUrl(value, field, errorElement, requiredMessage) {
  setFieldError(field, errorElement);
  if (!value) { setFieldError(field, errorElement, requiredMessage); setStatus(requiredMessage, 'error'); field.focus(); return false; }
  let parsed; try { parsed = new URL(value); } catch { setFieldError(field, errorElement, '请输入有效的 URL。'); setStatus('地址格式不正确。', 'error'); field.focus(); return false; }
  if (!['http:', 'https:'].includes(parsed.protocol)) { setFieldError(field, errorElement, '仅支持 http:// 或 https:// 地址。'); setStatus('地址格式不正确。', 'error'); field.focus(); return false; }
  return true;
}

settingsButton?.addEventListener('click', () => api.openSettings());
document.getElementById('local').addEventListener('click', () => { if (!isBusy) renderStep('local'); });
document.getElementById('remote-choice').addEventListener('click', () => { if (!isBusy) renderStep('remote'); });
document.getElementById('choice-back').addEventListener('click', () => { if (!isBusy) renderStep('welcome'); });
document.getElementById('local-back').addEventListener('click', () => { if (!isBusy) renderStep('welcome'); });
document.getElementById('official-remote').addEventListener('click', async () => { if (isBusy) return; setBusy(true); setStatus('正在打开官方站…'); try { await api.openOfficialDemo(); setBusy(false); renderStep('remote', { focus: false }); } catch (error) { showError(error); renderStep('remote', { focus: false }); } });
document.getElementById('custom-remote').addEventListener('click', () => { if (!isBusy) renderStep('custom'); });
document.getElementById('custom-back').addEventListener('click', () => { if (!isBusy) renderStep('remote'); });
document.getElementById('local-profile-form').addEventListener('submit', async (event) => {
  event.preventDefault(); if (isBusy) return;
  const displayName = fieldValue(localField); setFieldError(localField, localError);
  if (!displayName) { setFieldError(localField, localError, '用户名不能为空。'); setStatus('请先输入用户名。', 'error'); localField.focus(); return; }
  if (displayName.length > 64 || /[<>"'`\\/\u0000-\u001f\u007f]/.test(displayName)) { setFieldError(localField, localError, '用户名格式不符合要求。'); setStatus('用户名格式不符合要求。', 'error'); localField.focus(); return; }
  setBusy(true); setStatus('正在启动本地服务…'); try { await api.setupLocalProfile(displayName); } catch (error) { showError(error); }
});
document.getElementById('connection-form').addEventListener('submit', async (event) => {
  event.preventDefault(); if (isBusy || !validateUrl(fieldValue(customField), customField, customError, '请输入远程服务器地址。')) return;
  setBusy(true); setStatus('正在直接连接自定义服务器…'); try { await api.connectCustomRemote(fieldValue(customField)); } catch (error) { showError(error, customField, customError); }
});
document.getElementById('quit').addEventListener('click', () => { if (!isBusy) api.quit(); });

function describeStatus(status) {
  if (!status) return;
  if (status.error) return showError(new Error(status.error));
  if (settingsButton) settingsButton.hidden = status.mode === 'remote' || status.runtime !== 'desktop-local';
  // 首次启动必须先展示欢迎页；只有用户选择本地使用后才进入用户名步骤。
  if (status.needsLocalProfile && status.mode === 'connect' && currentStep === 'local') { setStatus('请输入用户名。'); return; }
  if (status.mode && status.mode !== 'connect') {
    const authLabel = status.auth ? (status.auth.required === false ? '免登录' : `登录：${(status.auth.methods || []).join('、') || '服务器'}`) : '';
    const metadata = [status.runtime, status.edition, authLabel].filter(Boolean).join(' · ');
    introEl.textContent = `当前连接：${status.mode === 'local' ? '本地' : '远程'}${metadata ? `（${metadata}）` : ''}`;
    renderStep('welcome', { focus: false }); setStatus(status.message || '连接已完成。', 'success');
  }
  if (status.message && status.mode === 'connect') setStatus(status.message);
  if (status.mode === 'authorized') { setBusy(false); renderStep('remote', { focus: false }); setStatus(status.message || '授权已完成。', 'success'); }
  if (status.mode === 'redirecting') { setBusy(false); renderStep('remote', { focus: false }); setStatus(status.message || '官方站已打开，请在浏览器中继续。', 'success'); }
}
api.onStatus(describeStatus);
api.getStatus().then(describeStatus).catch(showError);
