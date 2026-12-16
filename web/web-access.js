// Workspace settings belong to the execution host, not browser preferences.
function createWebAccessPanel(root, api, sessionId) {
  const message = root.querySelector('[role="status"]');
  const fields = root.querySelector("fieldset");
  const reload = root.querySelector('[data-action="reload"]');
  const inputs = Array.from(fields.querySelectorAll("[name]"));
  let snapshot = null;
  let generation = 0;

  function reset(reason) {
    ++generation;
    snapshot = null;
    fields.disabled = true;
    fields.hidden = true;
    reload.hidden = true;
    message.textContent = reason;
  }

  async function request(body) {
    const session = sessionId();
    if (!session) return reset("请先打开一个会话，再设置该工作区的联网权限。");
    const token = ++generation;
    const active = () => token === generation && session === sessionId();
    fields.disabled = true;
    reload.hidden = true;
    const options = { silent: true, cache: "no-store" };
    if (body) Object.assign(options, { method: "PUT", body: JSON.stringify(body) });
    try {
      const status = await api(`/api/web-access?session=${encodeURIComponent(session)}`, options);
      if (!active()) return;
      if (!Number.isSafeInteger(status.version) || status.version < 0) throw new Error();
      for (const input of inputs) {
        const value = status[input.name];
        if (input.type === "checkbox") {
          if (typeof value !== "boolean") throw new Error();
          input.checked = value;
        } else {
          input.value = value;
          if (!input.value) throw new Error();
        }
      }
      snapshot = { session, version: status.version };
      message.textContent = `${body ? "已保存 · " : ""}本地服务端 · 版本 ${status.version} · 网络 ${status.network} · 来源 ${status.source} · ${status.diagnostic}`;
      fields.hidden = false;
      fields.disabled = false;
      reload.hidden = false;
    } catch (err) {
      if (!active()) return;
      const reason = {
        401: "请重新认证后再访问联网设置。",
        403: "仅限本机和当前会话属主访问；多用户网关不支持联网设置。",
        404: "服务端不支持联网设置，请升级并重启。",
        409: "设置已被其他客户端修改，请重新读取后再保存。",
      }[err.status];
      reset(reason || (body ? "无法确认保存结果，请重新读取。" : "无法读取联网设置。"));
      reload.hidden = false;
    }
  }

  root.addEventListener("submit", (event) => {
    event.preventDefault();
    if (fields.disabled || !snapshot || snapshot.session !== sessionId()) return;
    const body = { version: snapshot.version };
    for (const input of inputs) {
      body[input.name] = input.type === "checkbox" ? input.checked : input.value;
    }
    return request(body);
  });
  reload.addEventListener("click", () => request());
  return (gateway) => {
    reset(gateway ? "多用户网关暂不支持联网设置。" : "");
    if (gateway === false) return request();
  };
}

if (typeof module !== "undefined") module.exports = { createWebAccessPanel };
