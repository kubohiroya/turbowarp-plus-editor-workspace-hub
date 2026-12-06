// Spike only: the SharedWorker that relays edit operations between tabs.
importScripts('comlink.js', 'storage-bench.js');
const projects = new Map();
const events = [];
const hub = {
  register(tabId) {
    navigator.locks.request('tab:' + tabId, async () => {
      for (const p of projects.values()) { const cb = p.subs.get(tabId); if (cb) { p.subs.delete(tabId); try { cb[Comlink.releaseProxy](); } catch {} } }
      events.push({type: 'tab-dead', tabId, at: Date.now()});
    });
  },
  ping: x => x,
  openProject(id, json) { if (!projects.has(id)) projects.set(id, {json, version: 0, subs: new Map()}); return projects.get(id).json; },
  subscribe(id, tabId, cb) { projects.get(id).subs.set(tabId, cb); },
  applyOps(id, fromTab, ops) {
    const p = projects.get(id); p.version += ops.length;
    for (const [tid, cb] of p.subs) if (tid !== fromTab) cb(ops, p.version, Date.now());
    return p.version;
  },
  stats: () => ({events, subs: [...projects.values()].map(p => p.subs.size)}),
  storageBench: bytes => storageBench(bytes)
};
onconnect = e => Comlink.expose(hub, e.ports[0]);
