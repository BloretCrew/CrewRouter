const assert = require("node:assert/strict");
const test = require("node:test");
const { createWebAccessPanel } = require("./web-access.js");

function harness(api) {
  const session = { id: "session?a" };
  const message = {};
  const inputs = ["search", "fetch", "background", "backend", "fallback"].map((name) => ({
    name, type: ["background", "fallback"].includes(name) ? "checkbox" : "select-one",
  }));
  const fields = { querySelectorAll: () => inputs };
  const listeners = {};
  const listen = (event, handler) => { listeners[event] = handler; };
  const reload = { addEventListener: listen };
  const root = {
    querySelector: (key) => ({ fieldset: fields, '[role="status"]': message, '[data-action="reload"]': reload })[key],
    addEventListener: listen,
  };
  return {
    refresh: createWebAccessPanel(root, api, () => session.id),
    submit: () => listeners.submit({ preventDefault() {} }),
    inputs, fields, session, message,
  };
}

const preferences = { version: 8, search: "ask", fetch: "deny", background: false, backend: "auto", fallback: true };
const status = { ...preferences, diagnostic: "offline", source: "policy", network: "deny" };

test("gateway, missing session and changed session cannot write", async () => {
  const calls = [];
  const h = harness(async (path) => { calls.push(path); return status; });
  await h.refresh(true);
  h.session.id = null;
  await h.refresh(false);
  assert.deepEqual(calls, []);
  h.session.id = "session?a";
  await h.refresh(false);
  h.session.id = "other";
  await h.submit();
  assert.deepEqual(calls, ["/api/web-access?session=session%3Fa"]);
});

test("only the complete versioned preferences are sent; conflicts require reload", async () => {
  const calls = [];
  const h = harness(async (path, options) => {
    calls.push(options);
    if (options.method) throw Object.assign(new Error(), { status: 409 });
    return status;
  });
  await h.refresh(false);
  assert.match(h.message.textContent, /offline/);
  h.inputs[0].value = "allow";
  await h.submit();
  assert.equal(calls[1].method, "PUT");
  assert.deepEqual(JSON.parse(calls[1].body), { ...preferences, search: "allow" });
  assert.match(h.message.textContent, /重新读取/);
  assert.ok(h.fields.disabled);
  await h.submit();
  assert.equal(calls.length, 2);
});

test("late reads cannot restore controls after gateway lockout", async () => {
  let finish;
  const h = harness(() => new Promise((resolve) => { finish = resolve; }));
  const pending = h.refresh(false);
  await h.refresh(true);
  finish(status);
  await pending;
  assert.ok(h.fields.hidden && h.fields.disabled);
  assert.match(h.message.textContent, /网关/);
});

test("initial workspace defaults are shown without persisting a grant", async () => {
  const calls = [];
  const h = harness(async (_, options) => {
    calls.push(options.method || "GET");
    return { ...status, version: 0, network: "ask", search: "ask", fetch: "ask", fallback: false };
  });
  await h.refresh(false);
  assert.equal(h.fields.disabled, false);
  assert.deepEqual(h.inputs.map((input) => input.type === "checkbox" ? input.checked : input.value),
    ["ask", "ask", false, "auto", false]);
  assert.deepEqual(calls, ["GET"]);
});
