'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const express = require('express');
const compression = require('compression');

const source = fs.readFileSync(require.resolve('../index'), 'utf8');
const start = source.indexOf('const app = express();');
const end = source.indexOf('// 仅信任明确指定的反向代理', start);
const setup = source.slice(start, end)
  .replace(/app\.disable\('x-powered-by'\);\s*/, '')
  .replace(/app\.use\(createTrafficResponseRecorder\(\)\);\s*/, '');
let options;
const sandbox = {
  express,
  compression: opts => { options = opts; return () => {}; },
  require: () => ({}),
  uses: [],
  app: { disable() {}, use(middleware) { sandbox.uses.push(middleware); } },
};
const vm = require('node:vm');
vm.createContext(sandbox);
vm.runInContext(setup, sandbox);
assert.ok(options, 'compression setup found');

(async () => {
  assert.equal(options.filter({}, { getHeader: name => name === 'Content-Type' ? 'text/event-stream; charset=utf-8' : '' }), false);
  assert.equal(options.filter({}, { getHeader: name => name === 'Content-Type' ? 'application/json; charset=utf-8' : '' }), true);

  const app = express();
  app.use(compression({ ...options, threshold: 0 }));
  app.get('/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('event: ping\ndata: {"type":"ping"}\n\n');
    res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  });
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: server.address().port, path: '/stream', headers: { 'Accept-Encoding': 'gzip' } }, response => {
        let body = '';
        response.on('data', chunk => { body += chunk; });
        response.on('end', () => resolve({ headers: response.headers, body }));
      }).on('error', reject);
    });
    assert.equal(result.headers['content-encoding'], undefined);
    assert.match(result.body, /event: ping\ndata: \{"type":"ping"\}/);
  } finally {
    server.close();
  }
  console.log('Gateway SSE compression filter tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
