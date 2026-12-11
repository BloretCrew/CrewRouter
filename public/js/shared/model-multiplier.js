// 模型倍率展示：0 表示无限制，缺失或非法值按 1 处理。
(function () {
  'use strict';

  function number(value) {
    if (value === null || value === undefined || value === '') return 1;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 1;
  }

  function label(value) {
    const parsed = number(value);
    if (parsed === 0) return typeof window.t === 'function' ? window.t('无限制') : '无限制';
    return parsed.toFixed(2);
  }

  function format(value) {
    const parsed = number(value);
    return parsed === 0 ? label(value) : `×${parsed.toFixed(2)}`;
  }

  // 预期倍率展示：缺失时回退到计费倍率（服务端仅在展示层提供 expected_multiplier）
  function expected(expValue, baseValue) {
    return expValue === null || expValue === undefined || expValue === '' ? baseValue : expValue;
  }

  window.ModelMultiplier = { number, label, format, expected };
})();
