'use strict';

// 用户端/管理端路由按领域拆分在 routes/<area>.js（入口）与 routes/<area>/*.js。
// 静态测试按源码片段断言时需要「拆分前」视图：这里按 _split.json 记录的原始行号
// 把各领域模块的语句重新排回拆分前的顺序，并把相对 require 还原成拆分前的层级。
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const routesDir = path.join(__dirname, '../../routes');

function isRequireCall(node) {
  return node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require';
}

function isScaffolding(node) {
  if (node.type === 'ExpressionStatement') {
    const expr = node.expression;
    if (expr.type === 'Literal' && expr.value === 'use strict') return true;
    let target = expr;
    if (target.type === 'AssignmentExpression') target = target.left;
    while (target && target.type === 'MemberExpression') {
      if (target.object.type === 'Identifier' && target.object.name === 'module') return true;
      target = target.object;
    }
  }
  if (node.type === 'FunctionDeclaration') return false;
  if (node.type === 'ClassDeclaration') return false;
  if (node.type !== 'VariableDeclaration') return false;
  return node.declarations.every((d) => {
    if (!d.init) return false;
    if (isRequireCall(d.init)) return true;
    return d.init.type === 'Identifier' || d.init.type === 'MemberExpression';
  });
}

function build(area) {
  const entryPath = path.join(routesDir, `${area}.js`);
  const dir = path.join(routesDir, area);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, '_split.json'), 'utf8'));

  const names = Object.keys(manifest.files).filter((n) => n !== 'entry' && n !== 'shared');
  const order = [...fs.readFileSync(entryPath, 'utf8').matchAll(/router\.use\(require\('\.\/[^/]+\/([^')]+)'\)\)/g)]
    .map((m) => m[1]);
  const sharedPath = path.join(dir, 'shared.js');
  const files = [['entry', entryPath, true]];
  if (fs.existsSync(sharedPath)) files.push(['shared', sharedPath, false]);
  files.push(...order.filter((n) => names.includes(n)).map((n) => [n, path.join(dir, `${n}.js`), false]));

  const requireLines = [];
  const chunks = [];
  for (const [name, file, isEntry] of files) {
    const text = fs.readFileSync(file, 'utf8');
    const ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
    const lines = manifest.files[name];
    let cursor = 0;
    for (const node of ast.body) {
      const source = text.slice(node.start, node.end).trim();
      const localDep = isEntry && source.startsWith("router.use(require('./");
      if (localDep) continue;
      if (node.type === 'ExpressionStatement' && /^module\.exports\s*=/.test(source)) continue;
      if (/^const router = express\.Router\(\);?$/.test(source)) continue;
      if (isScaffolding(node)) {
        if (node.type === 'VariableDeclaration') {
          const target = /require\(['"]([^'"]+)['"]\)/.exec(source);
          if (target && !target[1].startsWith('./') && !requireLines.includes(source)) requireLines.push(source);
        }
        continue;
      }
      if (area === 'user' && ['library', 'providers'].includes(name)) {
        const nested = name === 'library' ? buildUserLibrary() : buildUserProviders();
        if (nested !== null) {
          const [line, lead] = lines[cursor++];
          chunks.push({ line, text: lead ? `${lead}\n${nested}` : nested });
          continue;
        }
      }
      const location = lines?.[cursor++];
      if (!location) {
        chunks.push({ line: Number.MAX_SAFE_INTEGER - chunks.length, text: source });
        continue;
      }
      const [line, lead] = location;
      chunks.push({ line, text: lead ? `${lead}\n${source}` : source });
    }
  }

  chunks.sort((a, b) => a.line - b.line);
  // 拆分前这些路由文件都在 routes/ 下，模块内的 ../api 对应当时的 ./api。
  return (requireLines.join('\n') + '\n\n' + chunks.map((c) => c.text).join('\n\n'))
    .replace(/require\('\.\.\/\.\.\//g, "require('../")
    .replace(/require\('\.\.\/api'\)/g, "require('./api')");
}

function buildAdminPolicies() {
  const entryPath = path.join(routesDir, 'admin-policies.js');
  const dir = path.join(routesDir, 'admin-policies');
  if (!fs.existsSync(path.join(dir, '_split.json'))) return null;
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, '_split.json'), 'utf8'));
  const files = [['entry', entryPath, true]];
  files.push(['shared', path.join(dir, 'shared.js'), false]);
  const entry = fs.readFileSync(entryPath, 'utf8');
  for (const [, name] of entry.matchAll(/router\.use\(require\('\.\/admin-policies\/([^')]+)'\)\)/g)) {
    files.push([name, path.join(dir, `${name}.js`), false]);
  }
  const chunks = [];
  for (const [name, file, isEntry] of files) {
    const text = fs.readFileSync(file, 'utf8');
    const ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
    let cursor = 0;
    for (const node of ast.body) {
      const source = text.slice(node.start, node.end).trim();
      if ((isEntry && /^router\.use\(require\('\.\/admin-policies\/[^']+'\)\);?$/.test(source))
        || /^module\.exports\s*=/.test(source)
        || /^const router = express\.Router\(\);?$/.test(source)
        || /^const \{ [\s\S]* \} = require\('\.\/shared'\);?$/.test(source)
        || (name === 'shared' && source.startsWith('function mergeBillingRateQuotes('))
        || (name === 'shared' && /^function mergeBillingRateQuotes\(/.test(source))
        || (name === 'models' && /^const \{ attachExpectedMultiplier \}/.test(source))
        || isScaffolding(node)) continue;
      const location = manifest.files[name][cursor++] || [Number.MAX_SAFE_INTEGER - chunks.length, ''];
      const [line, lead] = location;
      chunks.push({ line, text: lead ? `${lead}\n${source}` : source });
    }
  }
  return chunks.sort((a, b) => a.line - b.line).map(chunk => chunk.text).join('\n\n')
    .replace(/require\('\.\.\/\.\.\//g, "require('../")
    .replace(/require\('\.\.\/api'\)/g, "require('./api')");
}

function buildUserLibrary() {
  const entryPath = path.join(routesDir, 'user/library.js');
  const dir = path.join(routesDir, 'user/library');
  if (!fs.existsSync(path.join(dir, '_split.json'))) return null;
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, '_split.json'), 'utf8'));
  const entry = fs.readFileSync(entryPath, 'utf8');
  const files = [['entry', entryPath, true], ['shared', path.join(dir, 'shared.js'), false]];
  for (const [, name] of entry.matchAll(/router\.use\(require\('\.\/library\/([^')]+)'\)\)/g)) {
    files.push([name, path.join(dir, `${name}.js`), false]);
  }
  const chunks = [];
  for (const [name, file, isEntry] of files) {
    const text = fs.readFileSync(file, 'utf8');
    const ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script' });
    let cursor = 0;
    for (const node of ast.body) {
      const source = text.slice(node.start, node.end).trim();
      if ((isEntry && /^router\.use\(require\('\.\/library\/[^']+'\)\);?$/.test(source))
        || /^module\.exports\s*=/.test(source)
        || /^const router = express\.Router\(\);?$/.test(source)
        || /^const \{ [\s\S]* \} = require\('\.\/shared'\);?$/.test(source)
        || (name === 'shared' && source.startsWith('function mergeBillingRateQuotes('))
        || (name === 'models' && source.startsWith('const { attachExpectedMultiplier }'))
        || (name === 'details' && source.startsWith('const { attachExpectedMultiplier }'))
        || isScaffolding(node)) continue;
      const location = manifest.files[name][cursor++] || [Number.MAX_SAFE_INTEGER - chunks.length, ''];
      const [line, lead] = location;
      chunks.push({ line, text: lead ? `${lead}\n${source}` : source });
    }
  }
  return chunks.sort((a, b) => a.line - b.line).map(chunk => chunk.text).join('\n\n')
    .replace(/require\('\.\.\/\.\.\//g, "require('../");
}

function buildUserProviders() {
  const entryPath = path.join(routesDir, 'user/providers.js');
  const dir = path.join(routesDir, 'user/providers');
  if (!fs.existsSync(path.join(dir, '_split.json'))) return null;
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, '_split.json'), 'utf8'));
  const entry = fs.readFileSync(entryPath, 'utf8');
  const files = [['entry', entryPath, true], ['shared', path.join(dir, 'shared.js'), false]];
  for (const [, name] of entry.matchAll(/router\.use\(require\('\.\/providers\/([^')]+)'\)\)/g)) {
    files.push([name, path.join(dir, `${name}.js`), false]);
  }
  const chunks = [];
  for (const [name, file, isEntry] of files) {
    const text = fs.readFileSync(file, 'utf8');
    const ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script' });
    let cursor = 0;
    for (const node of ast.body) {
      const source = text.slice(node.start, node.end).trim();
      if ((isEntry && /^router\.use\(require\('\.\/providers\/[^']+'\)\);?$/.test(source))
        || /^module\.exports\s*=/.test(source)
        || /^const router = express\.Router\(\);?$/.test(source)
        || /^const \{ [\s\S]* \} = require\('\.\/shared'\);?$/.test(source)
        || isScaffolding(node)) continue;
      const location = manifest.files[name][cursor++] || [Number.MAX_SAFE_INTEGER - chunks.length, ''];
      const [line, lead] = location;
      chunks.push({ line, text: lead ? `${lead}\n${source}` : source });
    }
  }
  return chunks.sort((a, b) => a.line - b.line).map(chunk => chunk.text).join('\n\n')
    .replace(/require\('\.\.\/\.\.\//g, "require('../")
    .replace(/require\('\.\.\/shared'\)/g, "require('./shared')");
}

function buildSessionsView() {
  const entryPath = path.join(routesDir, 'sessions-view.js');
  const dir = path.join(routesDir, 'sessions-view');
  if (!fs.existsSync(path.join(dir, '_split.json'))) return null;
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, '_split.json'), 'utf8'));
  const entry = fs.readFileSync(entryPath, 'utf8');
  const files = [['shared', path.join(dir, 'shared.js')], ['data', path.join(routesDir, 'sessions-view-data.js')], ...[...entry.matchAll(/router\.use\(require\('\.\/sessions-view\/([^')]+)'\)\)/g)].map(([, name]) => [name, path.join(dir, `${name}.js`)])];
  const chunks = [];
  for (const [name, file] of files) {
    const text = fs.readFileSync(file, 'utf8');
    const ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script' });
    let cursor = 0;
    for (const node of ast.body) {
      const source = text.slice(node.start, node.end).trim();
      if (/^module\.exports\s*=/.test(source)
        || /^const router = express\.Router\(\);?$/.test(source)
        || /^const \{ [\s\S]* \} = require\('\.\/shared'\);?$/.test(source)
        || isScaffolding(node)) continue;
      const location = manifest.files[name][cursor++] || [Number.MAX_SAFE_INTEGER - chunks.length, ''];
      const [line, lead] = location;
      chunks.push({ line, text: lead ? `${lead}\n${source}` : source });
    }
  }
  return chunks.sort((a, b) => a.line - b.line).map(chunk => chunk.text).join('\n\n')
    .replace(/require\('\.\.\/\.\.\//g, "require('../");
}

const cache = new Map();
function source(area) {
  if (!cache.has(area)) cache.set(area, build(area));
  return cache.get(area);
}

// 取顶层函数/常量的完整声明（大括号配对），用于在 vm 里单独执行。
function extract(area, name) {
  const text = source(area);
  const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(text);
  if (!match) throw new Error(`${area} 源码中找不到 ${name}`);
  const brace = text.indexOf('{', match.index);
  let depth = 0;
  for (let i = brace; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(match.index, i + 1);
    }
  }
  throw new Error(`${area} 源码中 ${name} 的大括号不配对`);
}

// 按测试惯用的相对路径读取路由源码；拆分后的 user/admin 返回合并视图。
function read(relativePath) {
  const normalized = String(relativePath).replace(/\\/g, '/').replace(/^\.\//, '');
  const match = /^(?:server\/)?routes\/(user|admin)\.js$/.exec(normalized);
  if (match) return source(match[1]);
  if (/^(?:server\/)?routes\/sessions-view\.js$/.test(normalized)) {
    const combined = buildSessionsView();
    if (combined !== null) return combined;
  }
  if (/^(?:server\/)?routes\/admin-policies\.js$/.test(normalized)) {
    const combined = buildAdminPolicies();
    if (combined !== null) return combined;
  }
  if (/^(?:server\/)?routes\/user\/providers\.js$/.test(normalized)) {
    const combined = buildUserProviders();
    if (combined !== null) return combined;
  }
  if (/^(?:server\/)?routes\/user\/library\.js$/.test(normalized)) {
    const combined = buildUserLibrary();
    if (combined !== null) return combined;
  }
  const serverRelative = normalized.startsWith('server/') ? normalized.slice('server/'.length) : normalized;
  return fs.readFileSync(path.join(routesDir, '..', serverRelative), 'utf8');
}

module.exports = {
  routesDir,
  read,
  dir: (area) => path.join(routesDir, area),
  user: () => source('user'),
  admin: () => source('admin'),
  source,
  extract,
};
