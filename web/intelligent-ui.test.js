// SPDX-License-Identifier: GPL-3.0-or-later
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync(`${__dirname}/app.js`, 'utf8');

function block(start, end) {
  const offset = source.indexOf(start);
  assert.ok(offset >= 0 && source.indexOf(end, offset) > offset);
  return source.slice(offset, source.indexOf(end, offset));
}

function element(tag) {
  const node = {
    tag,
    children: [],
    classList: {
      set: [],
      add(name) { node.classList.set.push(name); },
    },
    dataset: {},
    style: {},
    setAttribute() {},
    append(...items) { node.children.push(...items); },
    replaceChildren(...items) { node.children = items; },
    set textContent(value) { node._text = value; },
    get textContent() { return node._text || ''; },
  };
  return node;
}

function harness() {
  const created = [];
  const dom = {
    createElement(tag) {
      const node = element(tag);
      created.push(node);
      return node;
    },
    createTextNode(text) {
      const node = element('#text');
      node.textContent = text;
      created.push(node);
      return node;
    },
  };
  const context = vm.createContext({ document: dom, window: {} });
  vm.runInContext(`
    ${block('function renderUiDocument', 'function setBubbleText')}
    ${block('function uiComponentNode', 'function uiFallbackNode')}
    ${block('function uiFallbackNode', 'function uiCardNode')}
    ${block('function uiCardNode', 'function uiTableNode')}
    ${block('function uiTableNode', 'function uiChecklistNode')}
    ${block('function uiChecklistNode', 'function uiChoiceNode')}
    ${block('function uiChoiceNode', 'function uiFormNode')}
    ${block('function uiFormNode', 'function setBubbleText')}
  `, context);
  return { context, created };
}

const comparison = {
  type: 'comparison',
  title: '数据库取舍',
  columns: ['PostgreSQL', 'SQLite'],
  rows: [{ label: '部署', values: ['独立服务', '单文件'] }],
};

test('a ui item renders its components as read-only display', () => {
  const { context, created } = harness();
  const body = element('div');
  vm.runInContext('renderUiDocument', context)(body, 'ui', 'fallback', {
    type: 'ui',
    document: { ui_id: 'ui_1', version: 1, revision: 1, summary: '', components: [comparison] },
  });
  assert.equal(body.children.length, 1);
  const host = body.children[0];
  const table = host.children[0].children.find(node => node.tag === 'table');
  assert.ok(table, 'comparison renders a table');
  const cells = JSON.stringify(table.children);
  assert.ok(cells.includes('部署'), 'rows carry the criterion');
  assert.ok(cells.includes('单文件'), 'rows carry the column values');
  assert.ok(created.every(node => !node._html), 'no raw HTML is used');
});

test('every text value reaches the DOM through textContent', () => {
  const { context } = harness();
  const body = element('div');
  vm.runInContext('renderUiDocument', context)(body, 'ui', '', {
    type: 'ui',
    document: {
      ui_id: 'ui_1', version: 1, revision: 1, summary: '',
      components: [
        { type: 'card', title: '<script>alert(1)</script>', body: '<b>x</b>', items: ['<i>y</i>'] },
        { type: 'choice', title: '选择', options: [{ id: 'a', label: '<u>A</u>', recommended: true, description: '<q>d</q>' }] },
        { type: 'form', title: '表单', fields: [{ id: 'f', label: '<w>L</w>', kind: 'text', required: true, options: [] }] },
      ],
    },
  });
  const rendered = JSON.stringify(body.children);
  assert.ok(!rendered.includes('"_html"'), 'no raw HTML is assigned');
  assert.ok(rendered.includes('alert(1)'), 'the text survives as text');
});

test('an unknown component falls back to a note, not an empty card', () => {
  const { context } = harness();
  const body = element('div');
  vm.runInContext('renderUiDocument', context)(body, 'ui', '', {
    type: 'ui',
    document: { ui_id: 'ui_1', version: 9, revision: 1, summary: '', components: [{ type: 'hologram', title: 'x' }] },
  });
  assert.equal(body.children[0].children[0].textContent, '此版本不支持「hologram」组件。');
});

test('a ui item without details falls back to its plain text', () => {
  const { context } = harness();
  const body = element('div');
  vm.runInContext('renderUiDocument', context)(body, 'ui', '纯文本降级', null);
  assert.equal(body.children[0].textContent, '纯文本降级');
});
