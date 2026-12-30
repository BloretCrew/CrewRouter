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
      .replace(/:(?:free|batch|online)$/i, '')
      .replace(/^~/, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  }

  function knownConfig(value) {
    const text = String(value || '').trim().toLowerCase().replace(/[_;]+/g, ' ').replace(/\s+/g, ' ');
    if (!text) return '';
    if (/^(?:non[ -]?reasoning|nonreasoning)$/.test(text)) return 'Non-reasoning';
    if (/^(?:xhigh|extra high)$/.test(text)) return 'Xhigh';
    if (/^(?:reasoning|thinking)$/.test(text)) return 'Reasoning';
    if (/^(?:low|medium|med|high|max|minimal|persistent)$/.test(text)) {
      return text.charAt(0).toUpperCase() + text.slice(1);
    }
    return '';
  }

  function displayConfig(value) {
    const primary = String(value || '').split(',')[0].trim();
    return knownConfig(primary) || primary;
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
        config: displayConfig(entry.config),
        updated_at: String(entry.updated_at || ''),
        url: /^https?:\/\//i.test(String(entry.url || '')) ? String(entry.url) : '',
        model_id: String(entry.model_id || ''),
        model_name: String(entry.model_name || ''),
        matched_model_id: String(entry.matched_model_id || ''),
        matched_model_name: String(entry.matched_model_name || ''),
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

  function escape(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  }

  function matchedModel(model) {
    const rankings = normalize(model?.benchmark_rankings);
    const record = rankings.find(item => item.matched_model_name);
    if (!record) return null;
    return {
      name: record.matched_model_name,
      record,
      rankings: rankings.filter(item => item.matched_model_name)
    };
  }

  function renderModelInfo(model, options = {}) {
    const match = matchedModel(model);
    if (!match) return '';
    const translate = typeof options.t === 'function' ? options.t : value => String(value ?? '');
    const locale = options.locale || (typeof document !== 'undefined' ? document.documentElement?.lang : undefined) || undefined;
    const callName = String(model?.name || model?.id || model?.model_id || '');
    const rows = [];
    if (callName) rows.push(['模型调用名', callName]);
    if (model?.alias && model.alias !== callName) rows.push(['别名', String(model.alias)]);
    if (model?.upstream_model_id && model.upstream_model_id !== callName) rows.push(['上游模型 ID', String(model.upstream_model_id)]);
    if (model?.provider_name) rows.push(['供应商', String(model.provider_name)]);
    if (model?.series) rows.push(['系列', String(model.series)]);
    for (const item of match.rankings) {
      const summary = [];
      if (item.rank != null) summary.push(`#${Number(item.rank).toLocaleString(locale)}`);
      if (item.score != null) {
        const score = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(item.score);
        summary.push(`${translate(item.score_label)} ${score}`);
      }
      if (item.config) summary.push(`${translate('配置')} ${item.config}`);
      rows.push([`${item.source_label} · ${item.category}`, summary.join(' · ') || '—']);
    }
    const updated = match.record.updated_at;
    if (updated) rows.push(['更新时间', updated]);
    if (model?.description) rows.push(['描述', String(model.description)]);
    const rowsHtml = rows.map(([label, value]) => `<span class="ml-benchmark-tip-row ml-model-info-row"><span>${escape(translate(label))}</span><b>${escape(value)}</b></span>`).join('');
    const link = match.record.url
      ? `<a class="ml-benchmark-source-link ml-model-info-link" href="${escape(match.record.url)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">${escape(translate('查看榜单'))}</a>`
      : '';
    return `<span class="ml-benchmark-tip-title ml-model-info-title">${escape(match.name)}</span><span class="ml-benchmark-tip-row ml-model-info-subtitle"><span>${escape(translate('模型详细信息'))}</span></span>${rowsHtml}${link}`;
  }

  function render(model, options = {}) {
    const rankings = normalize(model?.benchmark_rankings);
    if (!rankings.length) return '';
    const translate = typeof options.t === 'function' ? options.t : value => String(value ?? '');
    const locale = options.locale || (typeof document !== 'undefined' ? document.documentElement?.lang : undefined) || undefined;
    const displayed = new Map();
    const sourceGroups = new Map();
    for (const item of rankings) {
      const sourceKey = `${item.source}::${item.category}`;
      if (!sourceGroups.has(sourceKey)) sourceGroups.set(sourceKey, []);
      sourceGroups.get(sourceKey).push(item);
    }
    for (const [sourceKey, group] of sourceGroups) {
      const ranked = group.filter(item => item.rank != null);
      const chosen = ranked.length
        ? ranked.sort((a, b) => Number(a.rank) - Number(b.rank))[0]
        : group.slice().sort((a, b) => Number(b.score ?? -Infinity) - Number(a.score ?? -Infinity))[0];
      if (chosen) displayed.set(sourceKey, chosen);
    }
    const rows = [...displayed.values()].map(item => {
      const icon = item.source_icon_url
        ? `<img class="ml-benchmark-icon" src="${escape(item.source_icon_url)}" alt="" loading="lazy" onerror="this.hidden=true">`
        : '';
      const score = item.score == null ? '—' : new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(item.score);
      const rankText = item.rank == null ? '—' : `#${Number(item.rank).toLocaleString(locale)}`;
      const details = [
        ['来源', item.source_label],
        ['榜单', item.category],
        ['分数', `${translate(item.score_label)} ${score}`],
        ['排名', rankText],
        ...(item.config ? [['模型配置', item.config]] : []),
        ['更新时间', item.updated_at || '—']
      ].map(([label, value]) => `<span class="ml-benchmark-tip-row"><span>${escape(translate(label))}</span><b>${escape(value)}</b></span>`).join('');
      const sourceLink = item.url
        ? `<a class="ml-benchmark-source-link" href="${escape(item.url)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">${escape(translate('查看榜单'))}</a>`
        : '';
      return `<div class="ml-benchmark-item" data-benchmark-source="${escape(item.source)}" data-benchmark-category="${escape(item.category)}">
        <span class="ml-benchmark-head">${icon}<span class="ml-benchmark-source">${escape(item.source_label)}</span><span class="ml-benchmark-category">${escape(item.category)}</span></span>
        <span class="ml-benchmark-meta">
          <span class="ml-benchmark-rank-wrap blora-tooltip" tabindex="0">
            <span class="ml-benchmark-rank">${escape(rankText)}</span>
            <span class="blora-tooltip__bubble ml-benchmark-tip" role="tooltip">
              <span class="ml-benchmark-tip-title">${escape(item.source_label)} · ${escape(item.category)}</span>
              ${details}
              ${sourceLink}
            </span>
          </span>
          <span class="ml-benchmark-score">${escape(translate(item.score_label))} ${escape(score)}</span>
        </span>
      </div>`;
    }).join('');
    return `<div class="ml-model-benchmarks" aria-label="${escape(translate('模型榜单'))}">${rows}</div>`;
  }

  window.BenchmarkRankings = { normalize, parse, render, matchedModel, renderModelInfo, icons: ICONS };
})();
