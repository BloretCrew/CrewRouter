'use strict';

// 快捷指令路由动作模板引擎：从用户可用的模型目录（价格、发布日期、命名特征）现场推导
// 六个模板：smart / thrifty / steady / plan / fast / even。
// 不写死模型名单：哪个是强模型、哪个是便宜模型完全由目录数据算出，随目录变化跟随。

const TEMPLATE_KINDS = Object.freeze(['smart', 'thrifty', 'steady', 'plan', 'fast', 'even']);

const TEMPLATE_NAMES = Object.freeze({
  smart: '任务难度分流',
  thrifty: '低成本优先',
  steady: '多供应商备用',
  plan: '套餐供应商优先',
  fast: '响应速度排序',
  even: '同模型轮询',
});

const TEMPLATE_DESCS = Object.freeze({
  smart: '按任务难度选择模型：复杂请求使用较强的模型，普通请求和压缩请求使用较便宜的模型。',
  thrifty: '默认使用较便宜的模型；高推理强度请求或便宜模型不可用时使用较强的模型。',
  steady: '每个供应商选取一个较强模型并按顺序互为备用，当前成员失败时自动切换到下一个。',
  plan: '优先使用计费方式为订阅或 Token 套餐的供应商，按量付费供应商排在后面。',
  fast: '根据最近的响应速度排列成员，优先尝试速度较快的供应商。',
  even: '同一模型在提供它的所有供应商之间轮流使用，分散请求。',
});

const TEMPLATE_IDS = Object.freeze({
  smart: 'task-split',
  thrifty: 'low-cost',
  steady: 'provider-fallback',
  plan: 'plan-preferred',
  fast: 'speed-sorted',
  even: 'same-model-rotate',
});

// 意图规则文案（smart 模板的分类器在两者之间选择）
const INTENT_HARD = 'a hard task: designing, debugging, a change across several files, or planning';
const INTENT_EASY = 'an easy task: a quick question, a small edit, a lookup, or running a command';

const NON_CHAT_RE = /(embed|rerank|image|imagen|dall-e|tts|whisper|audio|realtime|transcribe|moderation|ocr|veo|sora|speech|research|guard|computer-use)/;

const SMALL_WORDS = new Set(['mini', 'nano', 'flash', 'haiku', 'lite', 'small', 'air', 'turbo', 'fast', 'instant', 'tiny', 'highspeed']);
const TINY_WORDS = new Set(['nano', 'lite', 'tiny']);
const SIZE_WORD_RE = /^(\d+(?:\.\d+)?)b$/;

// frontierOut：旗舰模型输出价下限（美元/百万 token）；tooDear：超过则排除（按分钟思考的 pro 类模型）
const FRONTIER_OUT = 10;
const TOO_DEAR = 100;

function bareModel(model) {
  const s = String(model || '').toLowerCase();
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

function sizeOf(model) {
  let small = false;
  let tiny = false;
  const words = String(model || '').toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);
  for (const w of words) {
    const m = SIZE_WORD_RE.exec(w);
    if (m) {
      const b = Number(m[1]);
      if (Number.isFinite(b)) {
        if (b <= 72) small = true;
        if (b <= 15) tiny = true;
      }
      continue;
    }
    if (SMALL_WORDS.has(w)) small = true;
    if (TINY_WORDS.has(w)) tiny = true;
  }
  return { small, tiny };
}

function outPricePerMillion(row) {
  const actual = Number(row?.output_price_per_1k_tokens);
  if (Number.isFinite(actual) && actual > 0) return actual * 1000;
  const ref = Number(row?.reference_output_price_per_1k_tokens);
  if (Number.isFinite(ref) && ref > 0) return ref * 1000;
  return 0;
}

function releaseTime(value) {
  if (!value) return 0;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : 0;
}

/**
 * 从数据库行构造模板可用的模型目录。
 * @param {Array} models models 表行（至少含 id/provider/upstream_model_id/name/价格/元数据）
 * @param {Array} providers providers 表行（至少含 id/name/billing_kind）
 */
function buildCatalog(models, providers = []) {
  const providerMap = new Map((providers || []).map(p => [p.id, p]));
  const out = [];
  for (const row of models || []) {
    if (!row || !row.id) continue;
    const provider = providerMap.get(row.provider) || { id: row.provider, name: row.provider };
    const modelId = String(row.upstream_model_id || row.id);
    if (NON_CHAT_RE.test(modelId.toLowerCase()) || NON_CHAT_RE.test(String(row.name || '').toLowerCase())) continue;
    const { small, tiny } = sizeOf(`${modelId} ${row.name || ''}`);
    const supportsImages = row.supports_images == null ? null : !!row.supports_images;
    out.push({
      id: row.id,
      model: modelId,
      providerId: provider.id,
      providerName: provider.name || provider.id,
      billingKind: provider.billing_kind || '',
      maker: provider.maker === true,
      out: outPricePerMillion(row),
      released: releaseTime(row.release_date),
      reasoning: row.reasoning == null ? null : !!row.reasoning,
      supportsImages,
      small,
      tiny,
    });
  }
  return out;
}

function compareStrong(a, b) {
  // 已知厂商优先 → 旗舰价（>=10）优先 → 非小模型优先 → 发布更新优先 → 价格更贵优先
  if (a.maker !== b.maker) return a.maker ? -1 : 1;
  const af = a.out >= FRONTIER_OUT;
  const bf = b.out >= FRONTIER_OUT;
  if (af !== bf) return af ? -1 : 1;
  if (a.small !== b.small) return a.small ? 1 : -1;
  if (a.released !== b.released) return b.released - a.released;
  return b.out - a.out;
}

function strongest(ms) {
  return ms
    .filter(m => !(m.out > TOO_DEAR))
    .slice()
    .sort(compareStrong);
}

function isCheapCandidate(m, strong) {
  if (m.id === strong.id) return false;
  if (strong.out > 0 && m.out > 0) {
    if (m.out <= strong.out / 4) return true;
    return m.out < strong.out && m.small && !strong.small;
  }
  return m.small && !strong.small;
}

function compareCheap(a, b) {
  // 已知厂商优先 → 非 tiny 优先 → 发布更新优先 → 价格更贵优先。
  if (a.maker !== b.maker) return a.maker ? -1 : 1;
  if (a.tiny !== b.tiny) return a.tiny ? 1 : -1;
  if (a.released !== b.released) return b.released - a.released;
  return b.out - a.out;
}

function cheapest(ms, strong) {
  return ms.filter(m => isCheapCandidate(m, strong)).sort(compareCheap);
}

// 分类器：优先最便宜的“非推理、非 tiny、有价格”模型；若无则用模板的便宜模型本身。
function classifierFor(ms, low) {
  let pick = null;
  for (const m of ms) {
    if (!(m.out > 0) || m.reasoning === true || m.tiny) continue;
    if (!pick || m.out < pick.out) pick = m;
  }
  if (pick && pick.out <= (low.out || 0)) return pick.id;
  return low.id;
}

function needOf(kind, why, need, of) {
  return { kind, need, why, of: of || '' };
}

function templateMissing(kind, why, need, of) {
  return {
    kind,
    name: TEMPLATE_NAMES[kind],
    desc: TEMPLATE_DESCS[kind],
    need,
    why,
    of: of || '',
    group: null,
  };
}

function templateReady(kind, group) {
  return {
    kind,
    name: TEMPLATE_NAMES[kind],
    desc: TEMPLATE_DESCS[kind],
    need: '',
    why: '',
    of: '',
    group: {
      id: TEMPLATE_IDS[kind],
      name: TEMPLATE_NAMES[kind],
      routing: group.routing || 'order',
      members: group.members || [],
      rules: group.rules || [],
      classifier: group.classifier || '',
    },
  };
}

function providerStrongest(ms) {
  const strong = strongest(ms);
  const seen = new Set();
  const picked = [];
  for (const m of strong) {
    if (picked.length >= 3) break;
    if (seen.has(m.providerId)) continue;
    seen.add(m.providerId);
    picked.push(m);
  }
  return { strong, picked };
}

function templateOf(kind, ms) {
  const strong = strongest(ms);
  if (strong.length === 0) {
    return templateMissing(kind, 'no model to make it of: add a provider first', 'provider');
  }
  const best = strong[0];

  switch (kind) {
    case 'steady':
    case 'fast': {
      const { picked } = providerStrongest(ms);
      if (picked.length < 2) {
        return templateMissing(
          kind,
          `it needs models from two providers: ${best.providerName} is the only one`,
          'providers',
          best.providerName
        );
      }
      return templateReady(kind, {
        members: picked.map(m => m.id),
        routing: kind === 'fast' ? 'fastest' : 'order',
      });
    }
    case 'plan': {
      const isPlan = m => m.billingKind === 'plan';
      if (!strong.some(isPlan)) {
        return templateMissing(kind, 'no provider of yours is billed by a plan: add a subscription or token plan', 'plan');
      }
      const ordered = strong.slice().sort((a, b) => Number(isPlan(b)) - Number(isPlan(a)));
      const seen = new Set();
      const picked = [];
      for (const m of ordered) {
        if (picked.length >= 3) break;
        if (seen.has(m.providerId)) continue;
        seen.add(m.providerId);
        picked.push(m);
      }
      if (picked.length < 2) {
        return templateMissing(
          kind,
          `it needs models from two providers: ${best.providerName} is the only one`,
          'providers',
          best.providerName
        );
      }
      return templateReady(kind, { members: picked.map(m => m.id), routing: 'order' });
    }
    case 'even': {
      const target = bareModel(best.model);
      const seen = new Set();
      const picked = [];
      for (const m of strong) {
        if (picked.length >= 4) break;
        if (bareModel(m.model) !== target || seen.has(m.providerId)) continue;
        seen.add(m.providerId);
        picked.push(m);
      }
      if (picked.length < 2) {
        return templateMissing(
          kind,
          `it needs the same model on two providers: ${best.providerName} is the only one`,
          'providers',
          best.providerName
        );
      }
      return templateReady(kind, { members: picked.map(m => m.id), routing: 'rotate' });
    }
    case 'smart':
    case 'thrifty':
    default: {
      const cheap = cheapest(ms, best);
      if (cheap.length === 0) {
        const label = best.providerName || best.model;
        return templateMissing(
          kind,
          `no model cheap beside ${label} to send the easy turns to`,
          'cheap',
          label
        );
      }
      const low = cheap[0];
      const imagesOnlyStrong = best.supportsImages === true && low.supportsImages !== true;
      if (kind === 'smart') {
        const rules = [{ use: low.id, compact: true }];
        if (imagesOnlyStrong) rules.push({ use: best.id, images: true });
        rules.push({ use: best.id, intent: INTENT_HARD });
        rules.push({ use: low.id, intent: INTENT_EASY });
        return templateReady(kind, {
          members: [best.id, low.id],
          routing: 'order',
          rules,
          classifier: classifierFor(ms, low),
        });
      }
      // thrifty：便宜1 → 另一供应商的便宜2（可选，优先不同模型名）→ 最强
      const members = [low.id];
      const otherProvider = m => m.providerId !== low.providerId;
      let i = cheap.findIndex(m => otherProvider(m) && bareModel(m.model) !== bareModel(low.model));
      if (i < 0) i = cheap.findIndex(otherProvider);
      if (i >= 0) members.push(cheap[i].id);
      members.push(best.id);
      const rules = [{ use: best.id, effort: 'high' }];
      if (imagesOnlyStrong) rules.push({ use: best.id, images: true });
      return templateReady(kind, { members, routing: 'order', rules });
    }
  }
}

/** 六个模板，按固定顺序（smart/thrifty/steady/plan/fast/even）。 */
function templatesOf(ms) {
  return TEMPLATE_KINDS.map(kind => templateOf(kind, ms));
}

/** 单个模板结果；不认识的 kind 抛错。 */
function makeTemplate(kind, ms) {
  if (!TEMPLATE_KINDS.includes(kind)) throw new Error(`no template ${JSON.stringify(kind)}: one of ${TEMPLATE_KINDS.join(', ')}`);
  return templateOf(kind, ms);
}

module.exports = {
  TEMPLATE_KINDS,
  TEMPLATE_NAMES,
  TEMPLATE_DESCS,
  TEMPLATE_IDS,
  INTENT_HARD,
  INTENT_EASY,
  FRONTIER_OUT,
  TOO_DEAR,
  NON_CHAT_RE,
  bareModel,
  sizeOf,
  outPricePerMillion,
  buildCatalog,
  strongest,
  cheapest,
  classifierFor,
  templatesOf,
  makeTemplate,
  templateOf,
  needOf,
};
