// Spike only: the SharedWorker that relays edit operations between tabs.
importScripts('comlink.js');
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
  async storageBench(bytes) {
    const out = {};
    try { const root = await navigator.storage.getDirectory(); const fh = await root.getFileHandle('b', {create: true}); out.opfsSyncHandleInSharedWorker = typeof fh.createSyncAccessHandle === 'function'; const w = await fh.createWritable(); await w.write(new Uint8Array(bytes)); await w.close(); out.opfsWritable = true; } catch (e) { out.opfsError = String(e); }
    try { await new Promise((res, rej) => { const r = indexedDB.open('b', 1); r.onupgradeneeded = () => r.result.createObjectStore('s'); r.onsuccess = () => { const tx = r.result.transaction('s', 'readwrite'); tx.objectStore('s').put(new Blob([new Uint8Array(bytes)]), 'k'); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }; r.onerror = () => rej(r.error); }); out.indexedDB = true; } catch (e) { out.indexedDBError = String(e); }
    out.locks = !!navigator.locks;
    return out;
  }
};
onconnect = e => Comlink.expose(hub, e.ports[0]);
