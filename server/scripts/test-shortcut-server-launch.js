'use strict';

// 真实 server/index.js 启动验证：登录后调用快捷指令列表、能力、模板、创建/预览/运行、
// 导出/导入、文件夹、密钥、版本、事件、重放与 Webhook 日志接口。
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const PASSWORD = 'shortcut-launch-password';
const ADMIN = { username: 'shortcut-admin', email: 'shortcut-admin@example.test' };

function request(port, method, route, { body, jar, csrf } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: route, method,
      headers: {
        ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        ...(jar ? { Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        const setCookie = res.headers['set-cookie'] || [];
        if (jar) {
          for (const item of setCookie) {
            const pair = item.split(';')[0];
            const eq = pair.indexOf('=');
            if (eq > 0) jar[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
        }
        resolve({ status: res.statusCode, body: data, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.setTimeout(120_000, () => req.destroy(new Error('shortcut launch HTTP timeout')));
    req.end(payload);
  });
}

function startEmbedded(env) {
  const script = `
    process.env.CR_SKIP_AUTOSTART = '1';
    const server = require('./server/index.js');
    server.startServer({ port: 0, host: '127.0.0.1', backgroundTasks: false, plugins: false, store: false })
      .then(handle => {
        process.stdout.write('READY ' + handle.address().port + '\\n');
        process.stdin.once('data', async () => {
          await server.stopServer();
          process.exit(0);
        });
      })
      .catch(error => { console.error(error); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['-e', script], {
    cwd: PROJECT_ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk.toString(); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server boot timeout\n${errors}`)), 180_000);
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const match = output.match(/READY (\d+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve({
        child,
        port: Number(match[1]),
        logs: () => output,
        errors: () => errors,
        async stop() {
          child.stdin.write('stop\n');
          await new Promise(r => child.once('exit', r));
        },
      });
    });
    child.once('exit', code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`server exited ${code}\n${errors}`));
    });
  });
}

async function setupAndLogin(port) {
  const jar = {};
  const status = await request(port, 'GET', '/api/setup/status', { jar });
  assert.equal(status.status, 200, JSON.stringify(status.body));
  const tokenRes = await request(port, 'GET', '/api/csrf-token', { jar });
  assert.equal(tokenRes.status, 200);
  let csrf = tokenRes.body.token;
  if (status.body.needsSetup || status.body.needsEdition) {
    if (status.body.needsEdition) {
      const edition = await request(port, 'POST', '/api/setup/edition', { jar, csrf, body: { edition: 'team' } });
      assert.equal(edition.status, 200, JSON.stringify(edition.body));
    }
    if (status.body.needsSetup) {
      const mode = await request(port, 'POST', '/api/setup/mode', { jar, csrf, body: { mode: 'passport' } });
      assert.equal(mode.status, 200, JSON.stringify(mode.body));
      const admin = await request(port, 'POST', '/api/setup/admin', { jar, csrf, body: { ...ADMIN, password: PASSWORD } });
      assert.equal(admin.status, 200, JSON.stringify(admin.body));
    }
  }
  const login = await request(port, 'POST', '/auth/login', { jar, csrf, body: { login: ADMIN.email, password: PASSWORD, publicDevice: false } });
  assert.equal(login.status, 200, `login failed: ${JSON.stringify(login.body)}`);
  const tokenRes2 = await request(port, 'GET', '/api/csrf-token', { jar });
  csrf = tokenRes2.body.token;
  return { jar, csrf };
}

async function observe(env) {
  const server = await startEmbedded(env);
  try {
    const { jar, csrf } = await setupAndLogin(server.port);
    const api = (method, route, body) => request(server.port, method, route, { jar, csrf, body });

    const list = await api('GET', '/api/user/shortcuts');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(Array.isArray(list.body.templates) && list.body.templates.length >= 30, `templates ${list.body.templates?.length}`);
    assert.ok(list.body.template_categories.length === 4);
    assert.equal(list.body.action_types.length, 51);
    assert.equal(list.body.trigger_types.length, 12);
    assert.ok(list.body.action_types.every(a => a.config_schema && a.default_config));
    assert.ok(Array.isArray(list.body.events) && list.body.events.length >= 6);

    const caps = await api('GET', '/api/user/shortcuts/capabilities');
    assert.equal(caps.status, 200);
    assert.equal(caps.body.action_types.length, 51);
    assert.equal(caps.body.trigger_types.length, 12);

    const tpls = await api('GET', '/api/user/shortcuts/templates?category=automation');
    assert.equal(tpls.status, 200);
    assert.ok(tpls.body.templates.length >= 5);
    const tpl = await api('GET', '/api/user/shortcuts/templates/daily-usage-digest');
    assert.equal(tpl.status, 200);
    assert.ok(tpl.body.template.preview);

    // 创建使用新动作的快捷指令
    const draft = {
      name: '扩展接口验证',
      description: 'launch verification',
      icon: 'flash-20-regular',
      enabled: true,
      triggers: [{ type: 'manual', enabled: true, config: { note: '', input_schema: [{ name: 'text', label: '文本', type: 'string', required: true }] } }],
      config: {
        version: 1,
        variables: { prefix: 'hello' },
        actions: [
          { id: 'j', type: 'json_extract', config: { source: '{{input}}', path: 'nested.value', default: 'none' } },
          { id: 't', type: 'text_transform', config: { text: '{{steps.j.value}}', operation: 'upper' } },
          { id: 'f', type: 'format_text', config: { template: '{{vars.prefix}}-{{last}}' } },
          { id: 'a', type: 'artifact_write', config: { name: 'out.txt', mime: 'text/plain', content: '{{last}}', encoding: 'utf8' } },
        ],
        output: { source: '', format: 'auto' },
      },
    };
    const created = await api('POST', '/api/user/shortcuts', draft);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.id;
    assert.ok(id);

    const preview = await api('POST', '/api/user/shortcuts/preview', { shortcut: draft, input: { nested: { value: 'abc' } } });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.success, true);

    const run = await api('POST', `/api/user/shortcuts/${id}/run`, { input: { nested: { value: 'abc' } } });
    assert.equal(run.status, 200, JSON.stringify(run.body));
    assert.equal(run.body.run.status, 'success');
    assert.equal(run.body.run.output, 'hello-ABC');

    const exportRes = await api('GET', `/api/user/shortcuts/${id}/export`);
    assert.equal(exportRes.status, 200);
    assert.equal(exportRes.body.schema_version, 1);
    assert.equal(exportRes.body.secrets_included, false);

    const imported = await api('POST', '/api/user/shortcuts/import', exportRes.body);
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    assert.ok(imported.body.id);

    const tplCreated = await api('POST', '/api/user/shortcuts', { fromTemplate: 'daily-usage-digest' });
    assert.equal(tplCreated.status, 200, JSON.stringify(tplCreated.body));

    const folder = await api('POST', '/api/user/shortcuts/folders', { name: '验证文件夹' });
    assert.equal(folder.status, 200, JSON.stringify(folder.body));
    const folders = await api('GET', '/api/user/shortcuts/folders');
    assert.equal(folders.status, 200);
    assert.ok(folders.body.folders.some(f => f.name === '验证文件夹'));

    const meta = await api('PATCH', `/api/user/shortcuts/${id}/meta`, { favorite: true, tags: ['verify'], folder_id: folder.body.folder.id });
    assert.equal(meta.status, 200, JSON.stringify(meta.body));
    assert.equal(meta.body.shortcut.favorite, true);
    assert.deepEqual(meta.body.shortcut.tags, ['verify']);

    const updated = await api('PUT', `/api/user/shortcuts/${id}`, { ...draft, name: '扩展接口验证 v2' });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    const versions = await api('GET', `/api/user/shortcuts/${id}/versions`);
    assert.equal(versions.status, 200);
    assert.ok(versions.body.versions.length >= 2);
    const restored = await api('POST', `/api/user/shortcuts/${id}/versions/1/restore`, {});
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.equal(restored.body.shortcut.name, '扩展接口验证');

    const secretSave = await api('POST', `/api/user/shortcuts/${id}/secrets`, { name: 'API_TOKEN', value: 'launch-secret-value' });
    assert.equal(secretSave.status, 200, JSON.stringify(secretSave.body));
    const secrets = await api('GET', `/api/user/shortcuts/${id}/secrets`);
    assert.equal(secrets.status, 200);
    assert.ok(secrets.body.secrets.some(s => s.name === 'API_TOKEN'));
    assert.ok(!JSON.stringify(secrets.body).includes('launch-secret-value'));
    const secretDel = await api('DELETE', `/api/user/shortcuts/${id}/secrets/API_TOKEN`);
    assert.equal(secretDel.status, 200);

    const emit = await api('POST', '/api/user/shortcuts/events/emit', { event: 'usage.threshold', payload: { value: 1 }, dedupe_key: `launch-${Date.now()}` });
    assert.equal(emit.status, 200, JSON.stringify(emit.body));
    assert.equal(emit.body.duplicate, false);
    const emitAgain = await api('POST', '/api/user/shortcuts/events/emit', { event: 'usage.threshold', payload: { value: 1 }, dedupe_key: 'launch-dedupe-fixed' });
    const emitAgain2 = await api('POST', '/api/user/shortcuts/events/emit', { event: 'usage.threshold', payload: { value: 1 }, dedupe_key: 'launch-dedupe-fixed' });
    assert.equal(emitAgain.status, 200);
    assert.equal(emitAgain2.body.duplicate, true);

    const runId = run.body.run.runId;
    const cancel = await api('POST', `/api/user/shortcuts/runs/${runId}/cancel`, {});
    assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
    const runDetail = await api('GET', `/api/user/shortcuts/runs/${runId}`);
    assert.equal(runDetail.status, 200);
    assert.ok(Array.isArray(runDetail.body.steps) && runDetail.body.steps.length >= 4);

    const replay = await api('POST', `/api/user/shortcuts/${id}/replay`, { run_id: runId, dry_run: true });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.run.dryRun, true);

    const logs = await api('GET', `/api/user/shortcuts/${id}/webhook-logs`);
    assert.equal(logs.status, 200);
    assert.ok(Array.isArray(logs.body.logs));

    const bulk = await api('POST', '/api/user/shortcuts/bulk', { action: 'tag', ids: [id], tags: ['bulk'] });
    assert.equal(bulk.status, 200, JSON.stringify(bulk.body));
    assert.equal(bulk.body.updated, 1);

    const dup = await api('POST', `/api/user/shortcuts/${id}/duplicate`, {});
    assert.equal(dup.status, 200, JSON.stringify(dup.body));
    assert.ok(dup.body.id);

    const list2 = await api('GET', '/api/user/shortcuts');
    assert.equal(list2.status, 200);
    assert.ok(list2.body.shortcuts.length >= 4);

    return {
      templates: list.body.templates.length,
      actions: list.body.action_types.length,
      triggers: list.body.trigger_types.length,
      shortcuts: list2.body.shortcuts.length,
      runStatus: run.body.run.status,
      versions: versions.body.versions.length,
    };
  } finally {
    await server.stop();
  }
}

async function runOnce() {
  const cluster = createIsolatedPostgres('shortcut-launch');
  const connection = cluster.connection;
  const env = {
    ...process.env,
    CR_SKIP_AUTOSTART: '1',
    CR_DB_HOST: connection.host,
    CR_DB_PORT: String(connection.port),
    CR_DB_NAME: connection.database,
    CR_DB_USER: connection.user,
    CR_DB_PASSWORD: connection.password,
    CR_SESSION_SECRET: 'shortcut-launch-isolated-session-secret',
    CR_RUNTIME: 'server',
    CR_EDITION: 'team',
    NODE_ENV: 'test',
  };
  try {
    return await observe(env);
  } finally {
    cluster.stop();
  }
}

(async () => {
  const first = await runOnce();
  const second = await runOnce();
  assert.deepEqual(second, first, 'both boots report consistent shortcut API state');
  console.log(`PASS shortcut server launch: two isolated boots ${JSON.stringify(first)}`);
})().catch(error => { console.error(error); process.exitCode = 1; });
