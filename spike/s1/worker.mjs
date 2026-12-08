// S1: a FileSystemFileHandle passed to a SharedWorker over comlink.
// Can the Worker keep it in IndexedDB, read it back, and tell same files apart with isSameEntry?
import * as Comlink from 'comlink';

const db = new Promise((resolve, reject) => {
  const open = indexedDB.open('s1-handles', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('handles');
  open.onsuccess = () => resolve(open.result);
  open.onerror = () => reject(open.error);
});
const tx = async (mode, fn) => {
  const d = await db;
  return new Promise((resolve, reject) => {
    const t = d.transaction('handles', mode), r = fn(t.objectStore('handles'));
    t.oncomplete = () => resolve(r && r.result);
    t.onerror = () => reject(t.error);
  });
};
const describe = h => ({kind: h && h.kind, name: h && h.name, proto: h && Object.getPrototypeOf(h)?.constructor?.name});

const memory = new Map();
const api = {
  describe,
  // The design after S1: the Worker keeps handles in memory only.
  remember(key, handle) { memory.set(key, handle); return true; },
  async sameAsRemembered(key, handle) { const h = memory.get(key); return h ? h.isSameEntry(handle) : null; },
  async same(a, b) { return a.isSameEntry(b); },
  async put(key, handle) { await tx('readwrite', s => s.put(handle, key)); return true; },
  async sameAsStored(key, handle) {
    const stored = await tx('readonly', s => s.get(key));
    if (!stored) return {found: false};
    return {found: true, stored: describe(stored), same: await stored.isSameEntry(handle)};
  },
  async readStored(key) {
    const stored = await tx('readonly', s => s.get(key));
    if (!stored || stored.kind !== 'file') return null;
    // Permission state as the Worker sees it; reading may fail if permission was not kept.
    let permission = null;
    try { permission = stored.queryPermission ? await stored.queryPermission({mode: 'read'}) : 'no-queryPermission'; } catch (e) { permission = 'error: ' + e.name; }
    try { return {permission, text: await (await stored.getFile()).text()}; } catch (e) { return {permission, error: e.name + ': ' + e.message}; }
  }
};
self.onconnect = e => Comlink.expose(api, e.ports[0]);
