(function () {
  'use strict';

  const ICONS = {
    artificial_analysis: '/icons/artificialanalysis.ico',
    arena: '/icons/Arena.ico'
  };

  function matchKey(value) {
    return String(value || '')
      .trim()
      .toLowerCase()
      .replace(/^[^/]+\//, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  }

  function normalizeSource(value) {
    const source = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    if (source === 'artificial_analysis' || source === 'artificialanalysis' || source === 'aa') return 'artificial_analysis';
    if (source === 'arena' || source === 'lmarena' || source === 'lm_arena') return 'arena';
    return source;
  }

  function normalize(value) {
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch (_) { return []; }
    }
    if (!Array.isArray(value)) return [];
    const seen = new Map();
    const result = [];
    for (const entry of value) {
      if (!entry || typeof entry !== 'object') continue;
      const source = normalizeSource(entry.source);
      const category = String(entry.category || '').trim();
      if (!source || !category) continue;
      const number = field => entry[field] == null || entry[field] === '' ? null : (Number.isFinite(Number(entry[field])) ? Number(entry[field]) : null);
      const normalized = {
        source,
        source_label: String(entry.source_label || (source === 'artificial_analysis' ? 'Artificial Analysis' : source === 'arena' ? 'Arena' : source)),
        source_icon_url: ICONS[source] || '',
        category,
        score_label: String(entry.score_label || '分数'),
        score: number('score'),
        rank: number('rank'),
        config: String(entry.config || '').trim(),
        updated_at: String(entry.updated_at || ''),
        url: /^https?:\/\//i.test(String(entry.url || '')) ? String(entry.url) : ''
      };
      const modelKey = matchKey(entry.model_id || entry.model_name);
      if (modelKey) {
        const key = `${source}::${category}::${modelKey}::${normalized.config}`;
        const current = seen.get(key);
        const rank = normalized.rank == null ? Number.POSITIVE_INFINITY : normalized.rank;
        const currentRank = current?.rank == null ? Number.POSITIVE_INFINITY : current.rank;
        if (!current) {
          const kept = { ...normalized };
          seen.set(key, kept);
          result.push(kept);
        } else if (rank < currentRank) {
          Object.assign(current, normalized);
        }
        continue;
      }
      result.push(normalized);
    }
    return result;
  }

  function parse(text) {
    const raw = String(text || '').trim();
    if (!raw) return [];
    let value;
    try { value = JSON.parse(raw); } catch (_) { throw new Error('榜单数据不是有效的 JSON'); }
    if (!Array.isArray(value)) throw new Error('榜单数据必须是数组');
    return normalize(value);
  }

  window.BenchmarkRankings = { normalize, parse, icons: ICONS };
})();
