// Spike only: the SharedWorker that relays edit operations between tabs.
importScripts('comlink.js', 'storage-bench.js');
const projects = new Map();
const events = [];
const assets = new Map();
let putDelay = 0;
const hub = {
  setPutDelay(ms) { putDelay = ms; },
  register(tabId) {
    navigator.locks.request('tab:' + tabId, async () => {
      for (const p of projects.values()) { const cb = p.subs.get(tabId); if (cb) { p.subs.delete(tabId); try { cb[Comlink.releaseProxy](); } catch {} } }
      for (const p of projects.values()) if (p.editor === tabId) p.editor = null;
      events.push({type: 'tab-dead', tabId, at: Date.now()});
    });
  },
  ping: x => x,
  // A project: the base project.json, the operations applied since, and undo/redo stacks per sprite.
  // The SharedWorker ends when its last tab closes, so the project, its edits and its undo buffers
  // are kept in IndexedDB as plain objects (no Blob: WebKit refused Blobs in the spike).
  async openProject(id, json) {
    if (!projects.has(id)) {
      const stored = await idb('readonly', s => s.get(id));
      projects.set(id, stored ? {...stored, subs: new Map(), undo: new Map(stored.undo), redo: new Map(stored.redo), restored: true} :
        {json, log: [], version: 0, subs: new Map(), undo: new Map(), redo: new Map(), restored: false});
    }
    const p = projects.get(id);
    return {json: p.json, keys: p.keys || null, log: p.log, version: p.version, restored: p.restored};
  },
  // A tab that has applied every operation up to `version` sends the project as it is now. The worker takes
  // it as the new base and drops the operations it covers; undo entries carry their own data, so they stay.
  snapshot(id, json, keys, version) {
    const p = projects.get(id);
    if (version !== p.version) return false;
    Object.assign(p, {json, keys, log: []});
    return persist(id, p).then(() => true);
  },
  // The tab that may edit (it holds the Web Lock 'edit:<project>'). Changes from any other tab are counted:
  // with the gate in the tabs there should be none.
  version: id => projects.get(id).version,
  claimEdit(id, tabId) { const p = projects.get(id); p.editor = tabId; p.claims = (p.claims || 0) + 1; },
  releaseEdit(id, tabId) { const p = projects.get(id); if (p.editor === tabId) p.editor = null; },
  editState(id) { const p = projects.get(id); return {editor: p.editor || null, claims: p.claims || 0, outsiders: p.outsiders || []}; },
  subscribe(id, tabId, cb) { projects.get(id).subs.set(tabId, cb); },
  applyOps(id, fromTab, ops) {
    const p = projects.get(id);
    if (p.editor !== fromTab) (p.outsiders = p.outsiders || []).push({tab: fromTab, editor: p.editor || null, n: ops.length});
    p.version += ops.length;
    p.log.push(...ops);
    record(p, ops);
    for (const [tid, cb] of p.subs) if (tid !== fromTab) cb(ops, p.version, Date.now());
    return persist(id, p).then(() => p.version);
  },
  // Undo (or redo) the last group of edits of one sprite, and send the result to every tab, the asking one included.
  undo(id, target, redo = false, fromTab = null) {
    const p = projects.get(id);
    if (p.editor !== fromTab) (p.outsiders = p.outsiders || []).push({tab: fromTab, editor: p.editor || null, undo: true});
    const from = (redo ? p.redo : p.undo).get(target) || [];
    const entry = from.pop();
    if (!entry) return false;
    const ops = redo ? entry.ops : entry.ops.slice().reverse().map(op => ({...op, event: invert(op.event)}));
    const to = redo ? p.undo : p.redo;
    if (!to.has(target)) to.set(target, []);
    to.get(target).push(entry);
    p.version += ops.length;
    p.log.push(...ops);
    for (const [, cb] of p.subs) cb(ops, p.version, Date.now());
    return persist(id, p).then(() => true);
  },
  // Costume and sound data, shared by every tab and kept with the project.
  async missingAssets(ids) {
    const out = [];
    for (const id of ids) if (!assets.has(id) && !(await idb('readonly', s => s.get('asset:' + id)))) out.push(id);
    return out;
  },
  async putAsset(id, type, format, data) {
    if (putDelay) await new Promise(r => setTimeout(r, putDelay)); // test only: a slow upload
    assets.set(id, {type, format, data});
    await idb('readwrite', s => s.put({type, format, data}, 'asset:' + id));
  },
  async getAsset(id) {
    if (!assets.has(id)) { const a = await idb('readonly', s => s.get('asset:' + id)); if (a) assets.set(id, a); }
    return assets.get(id) || null;
  },
  undoState(id) {
    const p = projects.get(id); const sizes = m => Object.fromEntries([...m].map(([k, v]) => [k, v.length]));
    return {undo: sizes(p.undo), redo: sizes(p.redo), log: p.log.length};
  },
  stats: () => ({events, subs: [...projects.values()].map(p => p.subs.size)}),
  locks: () => navigator.locks.query().then(q => ({held: q.held.map(l => l.name), pending: q.pending.map(l => l.name)})),
  storageBench: bytes => storageBench(bytes)
};
function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('workspace-hub', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('projects');
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      const tx = r.result.transaction('projects', mode);
      const req = fn(tx.objectStore('projects'));
      tx.oncomplete = () => { r.result.close(); resolve(req && req.result); };
      tx.onerror = tx.onabort = () => { r.result.close(); reject(tx.error); };
    };
  });
}
// Writes are chained per project so they land in order.
const writes = new Map();
function persist(id, p) {
  const record = {json: p.json, keys: p.keys || null, log: p.log, version: p.version, undo: [...p.undo], redo: [...p.redo]};
  const next = (writes.get(id) || Promise.resolve()).then(() => idb('readwrite', s => s.put(record, id)));
  writes.set(id, next.catch(() => {}));
  return next;
}
// One undo entry is one Blockly event group of one sprite (or one batch when the edit had no group).
function record(p, ops) {
  for (const op of ops) {
    // A sprite's buffer, or the project's own buffer for adding and deleting sprites.
    const key = op.undoKey || op.target;
    const group = op.event.group || 'batch:' + p.version;
    if (!p.undo.has(key)) p.undo.set(key, []);
    const stack = p.undo.get(key);
    const top = stack[stack.length - 1];
    if (top && top.group === group) top.ops.push(op); else stack.push({group, ops: [op]});
    p.redo.set(key, []);
  }
}
// The event that takes an edit back, in the same JSON form tabs already apply.
function invert(e) {
  switch (e.type) {
  case 'create': return {type: 'delete', blockId: e.blockId, ids: e.ids, oldXml: e.xml};
  case 'delete': return {type: 'create', blockId: e.blockId, ids: e.ids, xml: e.oldXml};
  case 'change': return {...e, newValue: e.oldValue, oldValue: e.newValue};
  case 'move': return {type: 'move', blockId: e.blockId,
    newParentId: e.oldParentId, newInputName: e.oldInputName, newCoordinate: e.oldCoordinate,
    oldParentId: e.newParentId, oldInputName: e.newInputName, oldCoordinate: e.newCoordinate};
  case 'var_create': return {...e, type: 'var_delete'};
  case 'var_delete': return {...e, type: 'var_create'};
  case 'var_rename': return {...e, oldName: e.newName, newName: e.oldName};
  case 'state': return {...e, before: e.after, after: e.before};
  case 'spriteAdd': return {...e, type: 'spriteDelete'};
  case 'spriteDelete': return {...e, type: 'spriteAdd'};
  default: throw new Error('cannot invert ' + e.type);
  }
}
onconnect = e => Comlink.expose(hub, e.ports[0]);
