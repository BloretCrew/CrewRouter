/* CrewApiClient — 按 scope（personal / team）统一数据访问层
 *
 * 逻辑资源 API 由 feature 调用，底层根据 scope 映射到 /api/user 或 /api/admin，
 * 并把两端返回结构归一化（分页键名、items/logs 差异、字段差异）。
 */
(function (global) {
  'use strict';

  const BASE = { personal: '/api/user', team: '/api/admin' };

  async function request(url, options = {}) {
    const res = await fetch(url, Object.assign({ credentials: 'same-origin' }, options));
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    if (!res.ok) {
      const err = new Error((data && data.error) || 'Request failed');
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function pageParams(page, pageSize, extra = {}) {
    const out = new URLSearchParams();
    out.set('page', String(Math.max(1, parseInt(page, 10) || 1)));
    out.set('pageSize', String(pageSize));
    out.set('limit', String(pageSize));
    for (const [k, v] of Object.entries(extra || {})) {
      if (v != null && String(v).trim() !== '') out.set(k, String(v).trim());
    }
    return out;
  }

  function normalizeList(data, page, pageSize) {
    const items = Array.isArray(data?.items) ? data.items
      : (Array.isArray(data?.logs) ? data.logs : []);
    const total = Number.isFinite(Number(data?.total)) ? Number(data.total) : items.length;
    return {
      items,
      total,
      page: Number(data?.page) || page,
      pageSize: Number(data?.pageSize || data?.limit) || pageSize,
      totalPages: Math.max(1, Math.ceil(total / (Number(data?.pageSize || data?.limit) || pageSize))),
      raw: data
    };
  }

  function createClient(scope) {
    const root = BASE[scope] || BASE.personal;
    return {
      scope,
      root,
      get(path) { return request(root + path); },
      prompts: {
        async list({ page = 1, pageSize = 20, search = '', source = '', sort = 'count' } = {}) {
          const qs = pageParams(page, pageSize, { search, source, sort }).toString();
          const data = await request(`${root}/custom-instructions?${qs}`);
          return normalizeList(data, page, pageSize);
        },
        async detail(fingerprint) {
          return request(`${root}/custom-instructions/${encodeURIComponent(fingerprint)}`);
        }
      },
      audit: {
        async list({ page = 1, pageSize = 50, q = '', resource_type = '', status = '', start = '', end = '' } = {}) {
          const qs = new URLSearchParams({ page: String(page), limit: String(pageSize) });
          for (const [k, v] of Object.entries({ q, resource_type, status, start, end })) {
            if (v != null && String(v).trim() !== '') qs.set(k, String(v).trim());
          }
          const data = await request(`${root}/audit-logs?${qs}`);
          return normalizeList(data, page, pageSize);
        }
      },
      usageLogs: {
        async list({ page = 1, pageSize = 50, filters = {} } = {}) {
          const qs = new URLSearchParams({ page: String(page), limit: String(pageSize) });
          for (const [k, v] of Object.entries(filters)) {
            if (v != null && String(v).trim() !== '') qs.set(k, String(v).trim());
          }
          const data = await request(`${root}/usage-logs?${qs}`);
          return {
            ...normalizeList(data, page, pageSize),
            items: Array.isArray(data?.logs) ? data.logs : (data?.items || [])
          };
        },
        async detail(id) {
          return request(`${root}/usage-logs/${encodeURIComponent(id)}`);
        },
        exportUrl(filters = {}) {
          const qs = new URLSearchParams();
          for (const [k, v] of Object.entries(filters)) {
            if (v != null && String(v).trim() !== '') qs.set(k, String(v).trim());
          }
          return `${root}/usage-logs/export?${qs}`;
        }
      }
    };
  }

  const clients = { personal: createClient('personal'), team: createClient('team') };
  global.CrewApiClient = {
    forScope(scope) { return clients[scope === 'team' ? 'team' : 'personal']; }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.CrewApiClient;
})(typeof window !== 'undefined' ? window : globalThis);
