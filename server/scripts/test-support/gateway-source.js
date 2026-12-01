'use strict';

// 网关实现按领域拆分在 server/routes/api.js（入口）与 server/routes/gateway/*.js。
// 静态测试按源码片段断言时需要「拆分前」视图：这里把实现正文按原顺序拼起来，
// 并把各模块的 require 去重后提到最前，保持断言片段与原来一致。
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const routesDir = path.join(__dirname, '../../routes');
const gatewayDir = path.join(routesDir, 'gateway');

// 顺序与拆分前 server/routes/api.js 自上而下的章节一致。
const ORDER = [
  'identity',
  'upstream',
  'model-queue',
  'key-fallback',
  'api-key-cache',
  'billing-hook',
  'rate-limit',
  'providers',
  'cache-control',
  'errors',
  'formats-messages',
  'auth',
  'proxy-openai',
  'proxy-bridge',
  'formats-ir',
  'proxy-anthropic',
  'handler-chat',
  'handler-messages',
  'bridge-anthropic',
  'formats-responses',
  'bridge-responses',
  'handler-responses',
  'native-responses',
  'bridge-usage',
  'gemini',
  'interactions',
];

function isRequireCall(node) {
  return node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require';
}

function isPreludeDeclarator(d) {
  if (!d.init) return false;
  if (isRequireCall(d.init)) return true;
  return d.init.type === 'Identifier' || d.init.type === 'MemberExpression';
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
  return node.type === 'VariableDeclaration' && node.declarations.every(isPreludeDeclarator);
}

// 正文：删除脚手架语句（保留它们上方的注释），require 单独收集去重。
// 本地模块（拆分出来的 gateway/*）的 require 属于文件边界，合并视图里丢弃。
function split(text) {
  const ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  const requires = new Set();
  let body = '';
  let pos = 0;
  for (const node of ast.body) {
    if (!isScaffolding(node)) continue;
    if (node.type === 'VariableDeclaration') {
      const line = text.slice(node.start, node.end).trim();
      const target = /require\(['"]([^'"]+)['"]\)/.exec(line);
      if (target && !target[1].startsWith('./')) requires.add(line);
    }
    body += text.slice(pos, node.start);
    pos = node.end;
    while (pos < text.length && /[ \t]/.test(text[pos])) pos += 1;
    if (text[pos] === '\n') pos += 1;
  }
  body += text.slice(pos);
  // 去掉文件首行的模块说明注释
  body = body.replace(/^\s*\/\/[^\n]*\n/, '');
  return { requires, body: body.replace(/\n{3,}/g, '\n\n').trim() };
}

const modules = new Map();
for (const name of ORDER) {
  modules.set(name, fs.readFileSync(path.join(gatewayDir, `${name}.js`), 'utf8'));
}
const entry = fs.readFileSync(path.join(routesDir, 'api.js'), 'utf8');

const requireLines = [];
const bodies = [];
for (const [name, text] of [['entry', entry], ...modules]) {
  const { requires, body } = split(text);
  // 先还原拆分前的相对层级，再去重（同一依赖会以 '../../x' 与 '../x' 两种写法出现）
  for (const line of requires) {
    const normalized = line.replace(/require\('\.\.\/\.\.\//g, "require('../");
    if (!requireLines.includes(normalized)) requireLines.push(normalized);
  }
  bodies.push(body);
}

const source = (requireLines.join('\n') + '\n\n' + bodies.join('\n'))
  .replace(/require\('\.\.\/\.\.\//g, "require('../");

// 取顶层函数/常量的完整声明（大括号配对），用于在 vm 里单独执行。
function extract(name) {
  for (const body of [entry, ...ORDER.map((n) => modules.get(n))]) {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(body);
    if (!match) continue;
    const brace = body.indexOf('{', match.index);
    let depth = 0;
    for (let i = brace; i < body.length; i += 1) {
      if (body[i] === '{') depth += 1;
      else if (body[i] === '}') {
        depth -= 1;
        if (depth === 0) return body.slice(match.index, i + 1);
      }
    }
  }
  throw new Error(`网关源码中找不到 ${name}`);
}

module.exports = { dir: gatewayDir, modules, entry, source, order: ORDER, extract };
