'use strict';

// 启动迁移的实现按领域拆分在 server/db/migrations/*.js。
// 静态/隔离测试需要「全部迁移源码」或某个命名迁移时，从这里取，
// 避免把测试绑死在某个具体文件上（迁移继续拆分时测试无需改动）。
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '../../db/migrations');
const files = fs.readdirSync(dir).filter((name) => name.endsWith('.js') && name !== 'index.js').sort();
const sources = new Map(files.map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]));
const source = files.map((name) => sources.get(name)).join('\n');

// 返回 `async function NAME(...) { ... }` 的源码，便于 vm 里单独执行。
function extract(name) {
  const start = source.indexOf(`async function ${name}(`);
  if (start < 0) throw new Error(`迁移源码中找不到 ${name}`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`迁移 ${name} 的函数体未闭合`);
}

module.exports = { dir, files, sources, source, extract };
