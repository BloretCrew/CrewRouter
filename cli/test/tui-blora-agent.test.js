'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPages } = require('../tui/pages');

const pageFor = (runtime) => buildPages(runtime).find(page => page.id === 'blora-agent');

test('blora agent exposes chat and image modes to regular users without management controls', async () => {
  const runtime = { client: {}, cfg: { tui: { days: 30 } }, profileName: 'test' };
  const api = async path => {
    if (path === '/api/conversations') return [{ id: 1, title: 'Chat One', model: 'm1', updated_at: '2026-12-01T00:00:00Z' }];
    if (path === '/api/agent/images') return [];
    return {};
  };
  const page = pageFor(runtime);
  const data = await page.load(api);
  assert.ok(data.sections[0].title.includes('对话'));
  assert.ok(data.sections[0].rows[0].label.includes('Chat One'));
  assert.ok(data.actions.some(action => action.label.includes('对话')));
  assert.ok(data.actions.some(action => action.label.includes('图像')));
  assert.ok(!data.actions.some(action => action.label.includes('管理线程')));
});

test('blora agent management mode shows pending approvals and submits decisions', async () => {
  const calls = [];
  const runtime = { client: { isAdmin: true }, cfg: { tui: { days: 30 } }, profileName: 'test', bloraMode: 'manage' };
  const api = async (path, options = {}) => {
    calls.push({ path, options });
    if (path === '/api/agent/manage/threads') return [{ id: 3, title: 'Thread One', model_id: 'm1', approval_status: 'pending' }];
    if (path === '/api/agent/manage/threads/3') return { id: 3, model_id: 'm1', messages: [{ role: 'user', content: 'check provider' }], approval: { id: 9, status: 'pending', tool_name: 'set_provider_enabled', arguments: { provider: 'p1' } } };
    return { success: true };
  };
  const data = await pageFor(runtime).load(api);
  assert.ok(data.sections[0].cards.some(card => card.label === '待审批' && card.value === '1'));
  await data.sections[0].rows[0].run({
    show: async () => {},
    choose: async () => 'allow',
    confirm: async () => true,
    notify() {}, refresh: async () => {},
  });
  const approval = calls.find(call => call.path === '/api/agent/manage/approvals/9' && call.options.method === 'POST');
  assert.equal(approval.options.body.decision, 'allow');
  assert.equal(approval.options.body.model, 'm1');
});
