'use strict';

// 脱敏规则：确定性规则（密钥、Token、私钥、密码、邮箱、证件号等）+ 用户自定义规则。
// 每个规则对文本给出 [start, end) 命中区间，重叠时由 mask.js 统一按“起点优先、同起点更长优先、
// 先规则后自定义后已知值”消解。

const tokenCh = 'A-Za-z0-9_-';
const alnum = 'A-Za-z0-9';

const quote = '(?:\\\\?["\'])?';
const secretCh = '[A-Za-z0-9_\\-./+=~!@#%^&*]';

// ---------- 校验器 ----------
function notASlug(v) {
  if (/[A-Z]/.test(v)) return true;
  const body = v.startsWith('sk-') ? v.slice(3) : v;
  if (/^[0-9a-f_-]+$/.test(body)) return true;
  return v.split(/[-_]/).some((w) => w.length >= 16);
}

function notAVariable(v) {
  if (!v) return false;
  if ('$%{<[*'.includes(v[0])) return false;
  return v.replace(/[*xX.]/g, '') !== '';
}

function secretValue(v) {
  if (!notAVariable(v) || v.startsWith('process.env') || v.startsWith('os.')) return false;
  return /\d/.test(v) && /[A-Za-z]/.test(v);
}

function headerValue(v) {
  v = String(v || '').trim();
  if (!v || !notAVariable(v)) return false;
  const fields = v.split(/\s+/);
  if (fields.length === 1 || (fields.length === 2 && /^[A-Za-z]+$/.test(fields[0]))) {
    const cred = fields[fields.length - 1];
    return cred.length >= 8 && notAVariable(cred) && /[^A-Za-z]/.test(cred);
  }
  for (const kv of v.split(';')) {
    const part = kv.trim();
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0 || /\s/.test(part.slice(0, eq))) return false;
  }
  return v.includes('=');
}

// 邮箱与 URL 密码的候选锚定匹配：先定位 '@' / '://'，再用粘性正则从锚点向后匹配。
// 这样避免 [A-Za-z0-9._%+-]+@ 这类模式在长文本（尤其无 '@' 或 '@' 很远）上逐位回溯成 O(n²)。
const EMAIL_DOMAIN_RE = /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/y;
const URL_USERINFO_RE = /[^\s:@/?#"'<>]*:([^\s/?#"'<>]{3,})@/y;
const schemeCh = /[A-Za-z0-9+.-]/;

function isEmailLocalCode(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
    || c === 46 || c === 95 || c === 37 || c === 43 || c === 45;
}

function findEmails(text) {
  const out = [];
  let at = text.indexOf('@');
  while (at >= 0) {
    let start = at;
    while (start > 0 && isEmailLocalCode(text.charCodeAt(start - 1))) start--;
    if (start < at) {
      EMAIL_DOMAIN_RE.lastIndex = at + 1;
      const m = EMAIL_DOMAIN_RE.exec(text);
      if (m) {
        const end = at + 1 + m[0].length;
        out.push({ start, end, value: text.slice(start, end) });
        at = text.indexOf('@', end);
        continue;
      }
    }
    at = text.indexOf('@', at + 1);
  }
  return out;
}

function findUrlPasswords(text) {
  const out = [];
  let from = 0;
  while (true) {
    const sep = text.indexOf('://', from);
    if (sep < 0) break;
    from = sep + 3;
    let s = sep;
    while (s > 0 && schemeCh.test(text[s - 1])) s--;
    while (s < sep && !/[A-Za-z]/.test(text[s])) s++;
    if (s >= sep) continue;
    URL_USERINFO_RE.lastIndex = sep + 3;
    const m = URL_USERINFO_RE.exec(text);
    if (!m) continue;
    const colon = m[0].indexOf(':');
    const start = sep + 3 + colon + 1;
    const value = m[1];
    const end = start + value.length;
    out.push({ start, end, value });
    from = end + 1;
  }
  return out;
}

const fileExt = new Set(('jpg jpeg png gif webp svg heic heif avif bmp tif tiff ico pdf svgz apng jxl psd eps ' +
  'mp4 m4v webm mkv avi mp3 m4a wav ogg flac aac ttf otf woff woff2 eot json yaml yml toml xml txt csv tsv ' +
  'log html htm css scss less js mjs cjs jsx ts tsx doc docx xls xlsx ppt pptx gz tgz tar rar 7z dmg').split(' '));
const linkerWords = new Set(['plt', 'got', 'sec', 'iplt', 'igot']);
const docFiles = new Set(['agents.md', 'claude.md', 'gemini.md', 'readme.md', 'skill.md', 'changelog.md',
  'contributing.md', 'license.md', 'lessons.md', 'todo.md', 'copilot-instructions.md', 'crush.md', 'qwen.md']);
const exampleHosts = ['example.com', 'example.org', 'example.net', 'localhost', '.test', '.invalid', '.example'];
const localTLDs = new Set(['local', 'internal', 'lan', 'corp', 'home', 'intranet', 'localdomain']);
const commonTLDs = new Set(('com net org edu gov mil io co ai dev app me info biz cn uk de fr jp ru us ca au in br ' +
  'nl se no es it ch at be dk fi pl cz gr pt ie il kr tw hk sg nz za mx ar cl th vn id my ph tr ua ir pk sa ae qa kw ' +
  'eg ma ke ng gh za tech xyz online site top club shop store blog cloud space live life world today news media ' +
  'email design digital studio agency solutions systems services software network security group team link click ' +
  'pro vip cc tv ws fm am ly gl sh gg im is to la so st nu ms eu asia mobi name travel museum jobs cat coop aero ' +
  'int post arpa local internal lan corp home intranet localdomain').split(' '));

function realEmail(v) {
  const at = v.lastIndexOf('@');
  if (at <= 0) return false;
  const local = v.slice(0, at);
  let host = v.slice(at + 1).toLowerCase();
  if (local.toLowerCase() === 'git') return false;
  if (!host.includes('.') || host.replace(/^\.+|\.+$/g, '') !== host) return false;
  if (local.endsWith('@')) return false;
  for (const l of host.split('.')) {
    if (!l || !/^[a-z0-9-]+$/.test(l)) return false;
    if (l.startsWith('-') || l.endsWith('-')) return false;
  }
  if (host.split('.').every((l) => linkerWords.has(l))) return false;
  const lastDot = host.lastIndexOf('.');
  const ext = host.slice(lastDot + 1);
  if (fileExt.has(ext)) {
    // acme.com.pdf 这类：去掉扩展名后还像域名则是邮箱
    let stem = host;
    while (fileExt.has(stem.slice(stem.lastIndexOf('.') + 1)) && stem.includes('.')) {
      stem = stem.slice(0, stem.lastIndexOf('.'));
    }
    if (!stem.includes('.') || fileExt.has(stem.slice(stem.lastIndexOf('.') + 1))) return false;
    host = stem;
  }
  if (docFiles.has(host)) return false;
  const tld = host.slice(host.lastIndexOf('.') + 1);
  if (!localTLDs.has(tld) && !commonTLDs.has(tld)) return false;
  for (const fake of exampleHosts) {
    if (host === fake.replace(/^\./, '') || host.endsWith(fake)) return false;
  }
  if (host.startsWith('noreply') || v.includes('noreply@')) return false;
  return true;
}

function chineseID(v) {
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += (v.charCodeAt(i) - 48) * w[i];
  return v[17].toUpperCase() === '10X98765432'[sum % 11];
}

function luhn(v) {
  const ds = [];
  for (const ch of v) if (ch >= '0' && ch <= '9') ds.push(ch.charCodeAt(0) - 48);
  if (ds.length < 15 || ds.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < ds.length; i++) {
    let d = ds[ds.length - 1 - i];
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

// 邮箱若在 URL 的 userinfo 里（user:pass@host 或 user@host），那不是邮箱。
function inUserInfo(s, pos) {
  let i = pos;
  while (i > 0 && !' \t\r\n/?#"\'<>@`'.includes(s[i - 1])) i--;
  if (i < 3 || s[i - 1] !== '/' || s[i - 2] !== '/' || s[i - 3] !== ':') return false;
  return true;
}

function notUserinfo(s, start) {
  return !inUserInfo(s, start);
}

function emailAt(s, a, b) {
  if (a > 0 && s[a - 1] === '.') return false;
  if (b < s.length && s[b] === '.' && /[A-Za-z0-9_-]/.test(s[b + 1] || '')) return false;
  return notUserinfo(s, a);
}

// URL 中 user:pass@host，若密码与用户名或主机名某段相同，视为示例而跳过。
function hiddenInURL(s, a, b) {
  const pw = s.slice(a, b);
  const dbl = s.lastIndexOf('//', a);
  if (dbl < 0 || s[a - 1] !== ':') return true;
  const rest = s.slice(dbl + 2, a);
  const colon = rest.indexOf(':');
  if (colon >= 0 && rest.slice(0, colon) === pw) return true;
  return false;
}

function phoneBoundary(s, a, b) {
  if (a > 0 && /[0-9]/.test(s[a - 1])) return false;
  if (b < s.length && /[0-9]/.test(s[b])) return false;
  return true;
}

function notPlainKey(s, start) {
  let i = start;
  while (i > 0 && '\'" \t:='.includes(s[i - 1])) i--;
  const end = i;
  while (i > 0 && /[A-Za-z0-9_.-]/.test(s[i - 1])) i--;
  const name = s.slice(i, end).toLowerCase();
  return !/\b(sort_key|cache_key|prompt_cache_key|public_key)$/.test(name);
}

function notAPlainKey(s, start) {
  return notPlainKey(s, start);
}

function ipAt(s, a, b) {
  const before = s.slice(Math.max(0, a - 16), a);
  if (/(?:version|v|ver\.?|node|chrome\/)\s*$/i.test(before)) return false;
  if (/\d/.test(s[a - 1] || '') || /\d/.test(s[b] || '')) return false;
  const parts = s.slice(a, b).split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return false;
  if (parts[0] === 192 && parts[1] === 168) return false;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return false;
  if (parts[0] === 169 && parts[1] === 254) return false;
  if (parts.every((n) => n === 255 || n === 0)) return false;
  return true;
}

const cjkPasswordName = '(?:密码|密碼|口令|PIN码|PIN碼|PIN 码|安全码|安全碼|パスワード|暗証番号|비밀번호|암호|비번)';

// ---------- 内置规则 ----------
// order 为消解重叠时的优先级（同起点同长度时小者优先）。
const builtinRules = [
  {
    kind: 'PRIVATE_KEY',
    re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]+?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g,
    requires: ['-----BEGIN ', 'PRIVATE KEY'],
  },
  {
    kind: 'API_KEY',
    re: new RegExp(`(?<![A-Za-z0-9_-])sk-(?:ant-|proj-|or-|svcacct-|admin-)?[${tokenCh}]{20,}`, 'g'),
    requires: ['sk-'],
    check: (v) => notASlug(v),
  },
  {
    kind: 'API_KEY',
    re: new RegExp(`(?<![A-Za-z0-9_])[a-z]{2,4}_sk_[${tokenCh}]{20,}`, 'g'),
    requires: ['_sk_'],
    check: (v) => secretValue(v),
  },
  {
    kind: 'API_KEY',
    re: new RegExp(`(?<![A-Za-z0-9_])ark-[A-Za-z0-9][${tokenCh}]{15,}`, 'g'),
    requires: ['ark-'],
    check: (v) => secretValue(v),
  },
  {
    kind: 'API_KEY',
    re: /(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,})/g,
    requiresAny: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_', 'glpat-'],
  },
  { kind: 'API_KEY', re: /AIza[0-9A-Za-z_-]{35}/g, requires: ['AIza'] },
  { kind: 'TOKEN', re: /ya29\.[A-Za-z0-9_.-]{19,}[A-Za-z0-9_-]/g, requires: ['ya29.'] },
  {
    kind: 'TOKEN',
    re: /(?:^|[^A-Za-z0-9_:/.-])(1\/\/0[A-Za-z0-9_-]{20,})/g,
    group: 1,
    requires: ['1//0'],
  },
  { kind: 'TOKEN', re: /ao[ar]A{4}[A-Za-z0-9_-]{40,}(?::[A-Za-z0-9+/=]{20,})?/g, requiresAny: ['aoa', 'aor'] },
  { kind: 'API_KEY', re: /xox[abposr]-[0-9A-Za-z-]{10,}/g, requires: ['xox'] },
  { kind: 'API_KEY', re: /(?:sk|rk)_live_[0-9A-Za-z]{20,}/g, requires: ['_live_'] },
  { kind: 'API_KEY', re: /(?:AKIA|ASIA)[0-9A-Z]{16}/g, requiresAny: ['AKIA', 'ASIA'] },
  {
    kind: 'API_KEY',
    re: /(?:hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50,}|dop_v1_[a-f0-9]{64}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})/g,
    requiresAny: ['hf_', 'gsk_', 'xai-', 'npm_', 'pypi-', 'dop_v1_', 'SG.'],
  },
  { kind: 'API_KEY', re: /cf(?:ut|at|k|oat)_[A-Za-z0-9_-]{40,}/g, requiresAny: ['cfut_', 'cfat_', 'cfk_', 'cfoat_'] },
  { kind: 'API_KEY', re: /v1\.0-[A-Za-z0-9]{16,}-[A-Za-z0-9]{40,}/g, requires: ['v1.0-'] },
  { kind: 'TOKEN', re: /eyJhIjoi[A-Za-z0-9+/_-]{40,}={0,2}/g, requires: ['eyJhIjoi'] },
  {
    kind: 'SECRET',
    re: /x-auth-(?:user-service-)?key["']?[ \t]*[:=][ \t]*["']?([A-Za-z0-9._-]{16,})/gi,
    group: 1,
    requiresAnyCI: ['x-auth-'],
    check: (v) => notAVariable(v),
  },
  { kind: 'TOKEN', re: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, requires: ['eyJ'] },
  {
    kind: 'PASSWORD',
    requires: ['://', '@'],
    find: findUrlPasswords,
    check: (v, s, a, b) => notAVariable(v) && !hiddenInURL(s, a, b),
  },
  {
    kind: 'SECRET',
    re: new RegExp(
      `(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|priv[_-]?key|credential)[A-Za-z0-9_.-]*${quote}[ \t]*[:=][ \t]*${quote}(${secretCh}{8,})`,
      'gi'
    ),
    group: 1,
    requiresAnyCI: ['pass', 'secret', 'token', 'key', 'credential'],
    check: (v, s, a) => secretValue(v) && notPlainKey(s, a),
  },
  {
    kind: 'SECRET',
    re: new RegExp(`_(?:KEY|PASS)${quote}[ \\t]*[:=][ \\t]*${quote}(${secretCh}{8,})`, 'g'),
    group: 1,
    requiresAny: ['_KEY', '_PASS'],
    check: (v, s, a) => secretValue(v) && notAPlainKey(s, a),
  },
  {
    kind: 'SECRET',
    re: /(?:^|[ \t])(?:[<>][ \t]*)?(?:proxy-)?(?:authorization|cookie)[ \t]*:[ \t]*(\S[^\r\n]{7,})/gim,
    group: 1,
    requiresAnyCI: ['authorization', 'cookie'],
    check: (v) => headerValue(v),
  },
  {
    kind: 'SECRET',
    re: /(?:(?:^|\s)(?:-H|--header)[ \t]*=?[ \t]*\\?["']|\\?["'])(?:proxy-)?(?:authorization|cookie)(?:\\?["'])?[ \t]*:[ \t]*(?:\[[ \t]*)?(?:\\?["'])?(\S[^\r\n"'\\]{7,})/gi,
    group: 1,
    requiresAnyCI: ['authorization', 'cookie'],
    check: (v) => headerValue(v),
  },
  {
    kind: 'SECRET',
    re: /(?:[<>][ \t]*)?set-cookie2?[ \t]*:[ \t]*[^=;\s]+[ \t]*=[ \t]*"?([^;\s"]{8,})/gim,
    group: 1,
    requiresAnyCI: ['set-cookie'],
    check: (v) => notAVariable(v) && !/^\*+$/.test(v),
  },
  {
    kind: 'SECRET',
    re: /\\?["']set-cookie2?\\?["'][ \t]*:[ \t]*(?:\[[ \t]*)?\\?["'][^=;\s"'\\]+=([^;\s"'\\]{8,})/gi,
    group: 1,
    requiresAnyCI: ['set-cookie'],
    check: (v) => notAVariable(v),
  },
  {
    kind: 'SECRET',
    re: new RegExp(`(?:^|[^A-Za-z0-9_.-])${quote}key${quote}[ \\t]*[:=][ \\t]*${quote}(${secretCh}{16,})`, 'gi'),
    group: 1,
    requiresAnyCI: ['key'],
    check: (v) => notAVariable(v) && !/^\d+$/.test(v),
  },
  {
    kind: 'PASSWORD',
    re: new RegExp(`${cjkPasswordName}[ \\t]*(?:[:：=][ \\t]*|[为為是][ \\t]*[:：]?[ \\t]*|は[ \\t]*|는[ \\t]*)?(?:\\\\?["'“「])?(${secretCh}{3,63}[A-Za-z0-9_\\-/+=~!@#%^&*])`, 'g'),
    group: 1,
    requiresAny: ['码', '碼', '口令', 'パスワード', '暗証番号', '비밀번호', '암호', '비번'],
    check: (v) => notAVariable(v) && /[A-Za-z]/.test(v) && /\d/.test(v),
  },
  {
    kind: 'EMAIL',
    personal: 'email',
    requires: ['@'],
    find: findEmails,
    check: (v, s, a, b) => realEmail(v) && emailAt(s, a, b),
  },
  {
    kind: 'ID_CARD',
    personal: 'id_card',
    re: /(?<![0-9])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g,
    check: (v) => chineseID(v),
  },
  {
    kind: 'PHONE',
    personal: 'phone',
    re: /(?:\+?86[- ]?)?1[3-9]\d{9}/g,
    check: (v, s, a, b) => phoneBoundary(s, a, b),
  },
  {
    kind: 'BANK_CARD',
    personal: 'bank_card',
    re: /(?<![0-9])[3-6]\d{3}(?:[ -]?\d{4}){2,3}(?:[ -]?\d{1,3})?(?![0-9])/g,
    check: (v) => luhn(v),
  },
  {
    kind: 'IP',
    personal: 'ip',
    re: /(?<![0-9.])(?:\d{1,3}\.){3}\d{1,3}(?![0-9.])/g,
    requires: ['.'],
    check: (v, s, a, b) => ipAt(s, a, b),
  },
].map((r, index) => ({ ...r, builtin: true, order: index }));

// ---------- 类型与分类元数据（供设置界面使用） ----------
const SECRET_KINDS = [
  { kind: 'API_KEY', label: 'API Key' },
  { kind: 'PRIVATE_KEY', label: '私钥' },
  { kind: 'TOKEN', label: 'Token / JWT' },
  { kind: 'SECRET', label: '密钥/密码赋值' },
  { kind: 'PASSWORD', label: '密码' },
];

const PERSONAL_CATEGORIES = [
  { id: 'email', kinds: ['EMAIL'], label: '邮箱', defaultOn: true },
  { id: 'phone', kinds: ['PHONE'], label: '手机号', defaultOn: true },
  { id: 'id_card', kinds: ['ID_CARD'], label: '身份证号', defaultOn: true },
  { id: 'bank_card', kinds: ['BANK_CARD'], label: '银行卡号', defaultOn: true },
  { id: 'ip', kinds: ['IP'], label: '公网 IP', defaultOn: false },
];

const PERSONAL_KINDS = new Set(PERSONAL_CATEGORIES.flatMap((c) => c.kinds));

// 编译用户自定义规则（设置里保存的 { kind, prefix?, regex? }）。
function compileCustomRules(rules) {
  const out = [];
  for (const raw of Array.isArray(rules) ? rules : []) {
    if (!raw || typeof raw !== 'object') continue;
    const kind = normalizeKind(raw.kind);
    if (!kind) continue;
    const prefix = String(raw.prefix || '').trim();
    const regex = String(raw.regex || '').trim();
    if (!prefix && !regex) continue;
    let re;
    let group = 0;
    try {
      if (prefix) {
        re = new RegExp(escapeRegExp(prefix) + '[A-Za-z0-9_\\-]{8,}', 'g');
      } else {
        if (regex.length > 300) continue;
        re = new RegExp(regex, 'g');
        if (re.test('')) continue;
        re.lastIndex = 0;
        group = re.exec('')?.length && /\((?:\?:)?/.test(regex) ? 1 : 0;
      }
    } catch {
      continue;
    }
    out.push({
      kind: kind || 'CUSTOM',
      re,
      group: prefix ? 0 : group,
      custom: true,
      check: (v) => v.length >= 4,
      order: 1000 + out.length,
    });
  }
  return out;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------- 插件脱敏规则提供者 ----------
// 插件经 ctx.on('masking:rules', handler) 或 masking 规则提供者注册；
// 只允许声明新的匹配规则（kind + 正则/前缀/校验），不能接触原始 Key/凭证。
const registeredPluginRules = new Map();

function registerPluginRule({ pluginId, ...raw } = {}) {
  const id = String(pluginId || '').trim();
  if (!id) throw new Error('registerMaskingRule 需要插件 ID');
  const rule = normalizePluginRule(raw);
  if (!rule) throw new Error('registerMaskingRule 规则无效（需要合法前缀或正则）');
  const key = `${id}:${String(raw.name || rule.kind || 'rule').slice(0, 64)}:${registeredPluginRules.size}`;
  registeredPluginRules.set(key, { ...rule, pluginId: id });
  invalidatePluginRulesCache();
  return { kind: rule.kind, pluginId: id };
}

function unregisterPluginRules(pluginId) {
  let removed = 0;
  for (const [key, rule] of registeredPluginRules.entries()) {
    if (rule.pluginId !== pluginId) continue;
    registeredPluginRules.delete(key);
    removed++;
  }
  if (removed) invalidatePluginRulesCache();
  return removed;
}

function clearPluginRules() {
  registeredPluginRules.clear();
  invalidatePluginRulesCache();
}

let pluginRulesCache = null;
let pluginRulesVersion = 0;

function normalizePluginRule(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = normalizeKind(raw.kind);
  const regex = String(raw.regex || '').trim();
  const prefix = String(raw.prefix || '').trim();
  if (!regex && !prefix) return null;
  let re;
  let group = 0;
  try {
    if (prefix) {
      if (prefix.length > 64 || prefix.length < 2) return null;
      re = new RegExp(escapeRegExp(prefix) + '[A-Za-z0-9_\\-]{4,}', 'g');
    } else {
      if (regex.length > 300) return null;
      re = new RegExp(regex, 'g');
      if (re.test('')) return null;
      re.lastIndex = 0;
      group = /^\^?\([^?]/.test(regex) ? 1 : 0;
    }
  } catch {
    return null;
  }
  return {
    kind: kind || 'CUSTOM',
    re,
    group,
    custom: true,
    plugin: true,
    check: typeof raw.check === 'function' ? raw.check : (value => typeof value === 'string' && value.length >= 4),
    order: 2000,
  };
}

function collectPluginRules() {
  if (pluginRulesCache) return pluginRulesCache;
  const out = [...registeredPluginRules.values()];
  try {
    const hooks = require('../../plugins/hooks');
    if (!hooks || typeof hooks.hasSubscribers !== 'function' || !hooks.hasSubscribers('masking:rules')) {
      pluginRulesCache = out;
      return out;
    }
    const snapshot = hooks.snapshot ? hooks.snapshot('masking:rules') : null;
    if (Array.isArray(snapshot)) {
      for (const entry of snapshot) {
        let contributed = [];
        try {
          const result = typeof entry.handler === 'function'
            ? entry.handler({ rules: [] }, { pluginId: entry.pluginId })
            : null;
          if (result && Array.isArray(result.rules)) contributed = result.rules;
        } catch { contributed = []; }
        for (const raw of contributed.slice(0, 20)) {
          const rule = normalizePluginRule(raw);
          if (rule) out.push({ ...rule, pluginId: entry.pluginId });
        }
      }
    }
  } catch { /* 插件系统不可用时按无规则处理 */ }
  pluginRulesCache = out.slice(0, 100);
  return pluginRulesCache;
}

function invalidatePluginRulesCache() {
  pluginRulesCache = null;
  pluginRulesVersion += 1;
}

function getPluginRulesVersion() {
  return pluginRulesVersion;
}

function getPluginRules() {
  return collectPluginRules();
}

function normalizeKind(kind) {
  const cleaned = String(kind || '').toUpperCase().trim().replace(/[\s.-]+/g, '_').replace(/[^A-Z0-9_]/g, '');
  const trimmed = cleaned.replace(/^_+|_+$/g, '').slice(0, 24);
  if (!trimmed) return 'CUSTOM';
  if (!/^[A-Z]/.test(trimmed)) return ('CUSTOM_' + trimmed).slice(0, 24).replace(/_+$/g, '');
  return trimmed;
}

module.exports = {
  builtinRules,
  compileCustomRules,
  normalizeKind,
  getPluginRules,
  getPluginRulesVersion,
  registerPluginRule,
  unregisterPluginRules,
  clearPluginRules,
  invalidatePluginRulesCache,
  SECRET_KINDS,
  PERSONAL_CATEGORIES,
  PERSONAL_KINDS,
  // exported for tests / preview
  checks: { notASlug, secretValue, headerValue, realEmail, chineseID, luhn },
  _findEmails: findEmails,
  _findUrlPasswords: findUrlPasswords,
};
