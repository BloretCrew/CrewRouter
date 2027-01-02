'use strict';

// 群聊实时事件的进程内发布/订阅总线。
// 与 agent-connector-hub.js 的按 threadId 订阅同一思路：单进程部署假设。
// 多实例部署时这里需要替换为 Redis / Postgres NOTIFY 之类的跨进程广播。

class GroupBus {
  constructor() {
    this._listeners = new Map();
  }

  subscribe(groupId, listener) {
    const id = Number(groupId);
    let set = this._listeners.get(id);
    if (!set) {
      set = new Set();
      this._listeners.set(id, set);
    }
    set.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      set.delete(listener);
      if (!set.size && this._listeners.get(id) === set) this._listeners.delete(id);
    };
  }

  publish(groupId, payload) {
    const set = this._listeners.get(Number(groupId));
    if (!set) return;
    for (const listener of [...set]) {
      try { listener(payload); } catch (_) { /* 单个订阅者异常不影响其他订阅者与 runner */ }
    }
  }

  subscriberCount(groupId) {
    return this._listeners.get(Number(groupId))?.size || 0;
  }
}

const bus = new GroupBus();

module.exports = { bus, GroupBus };
