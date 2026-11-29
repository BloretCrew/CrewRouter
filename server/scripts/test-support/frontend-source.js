'use strict';

// 前端入口按领域拆成 public/js/app/*.js、public/js/admin/*.js，
// 由入口文件在加载时合并到原型上。测试需要「合并后的单一源码」时用这里，
// 生成结果与拆分前的单体文件同构（缩进、成员顺序一致），旧断言无需改写。
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '../../..');

function partBodies(dir) {
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.js')).sort();
  return files.map((name) => {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    const start = text.indexOf('Object.assign(parts, {\n');
    const end = text.lastIndexOf('\n  });');
    if (start < 0 || end < 0) throw new Error(`无法解析 ${name}`);
    const body = text.slice(start + 'Object.assign(parts, {\n'.length, end).replace(/,\s*$/, '');
    // part 文件里成员缩进比原类多两格，这里还原。
    return body.split('\n').map((line) => (line.startsWith('  ') ? line.slice(2) : line)).join('\n');
  }).join(',\n\n');
}

function merged(entryRelative, partsDirRelative, partsName, className) {
  const entryPath = path.join(ROOT, entryRelative);
  const entry = fs.readFileSync(entryPath, 'utf8');
  const assignLine = `Object.assign(${className}.prototype, window.${partsName} || {});`;
  const at = entry.indexOf(assignLine);
  if (at < 0) throw new Error(`${entryRelative} 中找不到 ${assignLine}`);
  const body = partBodies(path.join(ROOT, partsDirRelative));
  return entry.replace(assignLine, `Object.assign(${className}.prototype, {\n${body}\n});`);
}

let appCache = null;
let adminCache = null;

function appSource() {
  if (appCache == null) appCache = merged('public/js/app.js', 'public/js/app', '__CR_CONSOLE_PARTS', 'ConsoleApp');
  return appCache;
}

function adminSource() {
  if (adminCache == null) adminCache = merged('public/js/admin.js', 'public/js/admin', '__CR_ADMIN_PARTS', 'AdminApp');
  return adminCache;
}

module.exports = { appSource, adminSource };
