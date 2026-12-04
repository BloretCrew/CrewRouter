'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { saveSession, listAccountSessions, switchAccountSession, getSession, removeAccountSession } = require('../lib/config');
const { runPagedTui } = require('../tui/engine');
const { terminal, tick, until, clickText } = require('./helpers/tty');

test('multi-account sessions persist independently per profile and can be switched', () => {
  const prevHome = process.env.CR_CLI_HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-multi-acct-'));
  process.env.CR_CLI_HOME = tmpHome;
  try {
    saveSession('demo', { authType: 'session', baseUrl: 'http://127.0.0.1:3000', username: 'alice', isAdmin: true, cookieJar: [{ name: 'sid', value: 'alice-sid' }], csrfToken: 'c1' });
    saveSession('demo', { authType: 'session', baseUrl: 'http://127.0.0.1:3000', username: 'bob', isAdmin: false, cookieJar: [{ name: 'sid', value: 'bob-sid' }], csrfToken: 'c2' });

    const accounts = listAccountSessions('demo');
    assert.equal(accounts.length, 2);
    assert.equal(getSession('demo').username, 'bob');

    const switched = switchAccountSession('demo', 'alice (session)');
    assert.equal(switched.username, 'alice');
    assert.equal(getSession('demo').cookieJar[0].value, 'alice-sid');

    removeAccountSession('demo', 'bob (session)');
    assert.equal(listAccountSessions('demo').length, 1);
  } finally {
    if (prevHome === undefined) delete process.env.CR_CLI_HOME;
    else process.env.CR_CLI_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('clicking sidebar footer triggers account switcher callback', { timeout: 15000 }, async () => {
  const tty = terminal(120, 26);
  let clicked = 0;
  const pages = [{ id: 'overview', label: '概览', async load() { return { sections: [{ title: '概览', rows: [{ label: '正常' }] }] }; } }];
  const task = runPagedTui({
    ...tty,
    env: { NO_COLOR: '1' },
    api: async () => ({}),
    pages,
    authenticate: async () => true,
    sidebarFooter: () => ['alice', '已连接', 'demo'],
    onAccountClick: async ctx => {
      clicked++;
      await ctx.show('切换账号', '已打开账号切换');
    },
  });
  try {
    await until(() => tty.screen().includes('alice ⌄'));
    await clickText(tty, 'alice');
    await until(() => tty.screen().includes('已打开账号切换'));
    assert.equal(clicked, 1);
  } finally {
    tty.input.write('\x03');
    await tick(20);
    tty.input.write('q');
    await task;
  }
});
