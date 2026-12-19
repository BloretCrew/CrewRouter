(function () {
  'use strict';

  const bytes = value => {
    const n = Number(value) || 0;
    if (n >= 1073741824) return `${(n / 1073741824).toFixed(2)} GiB`;
    if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MiB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
    return `${Math.round(n)} B`;
  };
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const hourDate = value => {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(String(value || ''))) return null;
    const date = new Date(`${value}:00:00Z`);
    return Number.isNaN(date.getTime()) ? null : date;
  };
  const formatHour = value => {
    const date = hourDate(value);
    if (!date) return String(value || '');
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(date);
  };
  const formatClock = value => {
    const date = hourDate(value);
    if (!date) return '';
    return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  };
  const formatTime = value => {
    const timestamp = Number(value || 0) * 1000;
    if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
    return new Date(timestamp).toLocaleString('zh-CN');
  };

  let loading = false;

  async function load() {
    const stateEl = document.getElementById('trafficState');
    const content = document.getElementById('trafficContent');
    if (!stateEl || !content) return;
    stateEl.className = 'traffic-tab-state';
    stateEl.textContent = '正在刷新…';
    loading = true;
    try {
      const response = await fetch('/api/admin/traffic', { credentials: 'same-origin', cache: 'no-store' });
      if (response.status === 401 || response.status === 403) {
        stateEl.className = 'traffic-tab-state error';
        stateEl.textContent = '需要管理员登录。';
        content.hidden = true;
        return;
      }
      if (!response.ok) throw new Error('读取流量数据失败');
      const data = await response.json();
      const summary = data.summary || {};
      document.getElementById('trafficSource').textContent = data.scope || '';
      document.getElementById('trafficHour').textContent = bytes(summary.hour);
      document.getElementById('trafficDay').textContent = bytes(summary.day);
      document.getElementById('trafficRequests').textContent = Number(summary.requests || 0).toLocaleString();
      const status = data.status || {};
      const originHealthy = status.origin_healthy ?? status.healthy;
      document.getElementById('trafficOrigin').textContent = originHealthy ? '正常' : '异常';
      const publicState = status.public_state || 'unknown';
      const publicLabels = {
        ok: '正常',
        'esa-429': 'ESA 429 拦截',
        unreachable: '无法连接',
        disabled: '未启用',
        unknown: '未知',
      };
      const publicEl = document.getElementById('trafficPublic');
      publicEl.textContent = publicLabels[publicState] || (status.public_code != null ? `HTTP ${status.public_code}` : '未知');
      const checkedAt = formatTime(status.public_checked_at);
      publicEl.title = checkedAt ? `最近探测：${checkedAt}` : '';
      const hours = Array.isArray(summary.hours) ? summary.hours : [];
      const max = Math.max(1, ...hours.map(item => Number(item.bytes) || 0));
      document.getElementById('trafficChart').innerHTML = hours.map(item => `<span class="traffic-tab-bar" title="${escapeHtml(formatHour(item.hour))} · ${bytes(item.bytes)}" style="height:${Math.max(2, Number(item.bytes) / max * 100)}%"></span>`).join('');
      document.getElementById('trafficHours').innerHTML = hours.length
        ? `<span>${escapeHtml(formatClock(hours[0].hour))}</span><span>${escapeHtml(formatClock(hours[hours.length - 1].hour))}</span>`
        : '<span>暂无小时数据</span>';
      const paths = Array.isArray(summary.topPaths) ? summary.topPaths : [];
      document.getElementById('trafficPaths').innerHTML = paths.length
        ? paths.map(item => `<tr><td title="${escapeHtml(item.path)}">${escapeHtml(item.path)}</td><td>${bytes(item.bytes)}</td></tr>`).join('')
        : '<tr><td colspan="2">暂无路径数据</td></tr>';
      content.hidden = false;
      stateEl.textContent = '';
    } catch (error) {
      stateEl.className = 'traffic-tab-state error';
      stateEl.textContent = error.message || '读取流量数据失败';
      content.hidden = true;
    } finally {
      loading = false;
    }
  }

  document.getElementById('refreshTraffic')?.addEventListener('click', () => {
    if (!loading) load();
  });

  window.CrewRouterTraffic = { load };
}());
