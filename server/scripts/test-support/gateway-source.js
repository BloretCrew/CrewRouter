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
  'observer',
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
  'handler-fusion',
  'handler-messages',
  'bridge-anthropic',
  'formats-responses',
  'responses-bridge-stream',
  'bridge-responses',
  'responses-stream-upstream',
  'responses-json-upstream',
  'handler-responses',
  'native-responses',
  'responses-usage',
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
  const requires = [];
  let body = '';
  let pos = 0;
  for (const node of ast.body) {
    if (!isScaffolding(node)) continue;
    if (node.type === 'VariableDeclaration') {
      for (const { id, init } of node.declarations) {
        if (!isRequireCall(init)) continue;
        const target = init.arguments[0].value;
        if (target.startsWith('./')) continue;
        const bindings = id.type === 'Identifier'
          ? [{ name: id.name, property: null }]
          : id.properties.map(({ key, value }) => ({ name: value.name, property: key.name }));
        requires.push({ target: target.replace(/^\.\.\/\.\.\//, '../'), bindings });
      }
    }
    body += text.slice(pos, node.start);
    pos = node.end;
    while (pos < text.length && /[ \t]/.test(text[pos])) pos += 1;
    if (text[pos] === '\n') pos += 1;
  }
  body += text.slice(pos);
  // 去掉文件首行的模块说明注释
  body = body.replace(/^\s*\/\/[^\n]*\n/, '');
  return { requires, body: body.replace(/\n{3,}/g, '\n\n').trim(), declarations: ast.body };
}

const modules = new Map();
for (const name of ORDER) {
  modules.set(name, fs.readFileSync(path.join(gatewayDir, `${name}.js`), 'utf8'));
}
const entry = fs.readFileSync(path.join(routesDir, 'api.js'), 'utf8');

const requireLines = [];
const importedNames = new Set();
const bodies = [];
const functions = new Map();
for (const text of [entry, ...modules.values()]) {
  const { requires, body, declarations } = split(text);
  for (const declaration of declarations) {
    if (declaration.type === 'FunctionDeclaration' && !functions.has(declaration.id.name)) {
      functions.set(declaration.id.name, text.slice(declaration.start, declaration.end));
    }
  }
  for (const { target, bindings } of requires) {
    const unique = bindings.filter(({ name, property }) => {
      const key = `${target}:${property ?? ''}:${name}`;
      if (importedNames.has(key)) return false;
      importedNames.add(key);
      return true;
    });
    if (!unique.length) continue;
    const names = unique[0].property === null ? unique[0].name
      : `{ ${unique.map(({ name, property }) => name === property ? name : `${property}: ${name}`).join(', ')} }`;
    requireLines.push(`const ${names} = require('${target}');`);
  }
  bodies.push(body);
}

const source = (requireLines.join('\n') + '\n\n' + bodies.join('\n'))
  .replace(/require\('\.\.\/\.\.\//g, "require('../");

// 取顶层函数的完整声明，用于在 vm 里单独执行。
function extract(name) {
  if (functions.has(name)) return functions.get(name);
  throw new Error(`网关源码中找不到 ${name}`);
}

module.exports = { dir: gatewayDir, modules, entry, source, order: ORDER, extract };
