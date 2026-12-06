// Spike only: the SharedWorker that relays edit operations between tabs.
importScripts('comlink.js', 'storage-bench.js', 'primitives.js');
const projects = new Map();
const events = [];
const assets = new Map();
let putDelay = 0;
// This worker's identity: a tab that gets another epoch in a heartbeat answer knows the worker was replaced.
const epoch = Math.random().toString(36).slice(2);
const beats = new Map();
const registered = new Set();
// Tabs this worker counts as present. A tab is gone when the first of these comes:
// - its Web Lock is freed (the browser frees it when the tab ends or crashes);
// - it says goodbye on pagehide;
// - its heartbeat has been silent for `tabTimeout` (WebKit appeared to drop the worker's lock requests,
//   and a crashed tab sends no goodbye). A tab only paused (a hidden tab whose timers the browser slowed)
//   is told it was forgotten at its next heartbeat, and connects again.
const alive = new Set();
let tabTimeout = 30000;
function dropTab(tabId, via) {
  events.push({type: 'tab-signal', tabId, via, at: Date.now()}); // every signal, for diagnosis
  if (!alive.has(tabId)) return;
  alive.delete(tabId);
  for (const p of projects.values()) { const cb = p.subs.get(tabId); if (cb) { p.subs.delete(tabId); try { cb[Comlink.releaseProxy](); } catch {} } }
  for (const p of projects.values()) if (p.editor === tabId) p.editor = null;
  events.push({type: 'tab-dead', tabId, via, at: Date.now()});
}
let crashMode = null;
const crash = () => { self.close(); return new Promise(() => {}); };
// The tab that edits sends a heartbeat every second. Silent for 3 seconds: it is no longer counted as
// the editor (the right itself is the tab's Web Lock, which the browser frees when the tab ends).
setInterval(() => {
  for (const tabId of alive) if (Date.now() - (beats.get(tabId) || 0) > tabTimeout) dropTab(tabId, 'silence');
  for (const [id, p] of projects) {
    if (p.editor && Date.now() - (beats.get(p.editor) || 0) > 3000) {
      events.push({type: 'editor-silent', tabId: p.editor, project: id, at: Date.now()});
      p.editor = null;
    }
  }
}, 1000);
const hub = {
  setPutDelay(ms) { putDelay = ms; },
  // Registering again (after a reconnect to the same worker) does not wait for the tab's lock twice.
  register(tabId) {
    events.push({type: 'register', tabId, at: Date.now()});
    alive.add(tabId);
    beats.set(tabId, Date.now());
    if (registered.has(tabId)) return epoch;
    registered.add(tabId);
    navigator.locks.request('tab:' + tabId, async () => {
      registered.delete(tabId);
      dropTab(tabId, 'lock');
    });
    return epoch;
  },
  bye(tabId) { dropTab(tabId, 'bye'); },
  setTabTimeout(ms) { tabTimeout = ms; }, // test only
  // The editing tab says so in its heartbeat: counted as the editor again after it was silent.
  heartbeat(tabId, info) {
    beats.set(tabId, Date.now());
    const p = info && projects.get(info.projectId);
    if (p && info.editing && !p.editor) { p.editor = tabId; events.push({type: 'editor-back', tabId, at: Date.now()}); }
    return {epoch, known: alive.has(tabId)};
  },
  // Test only: end this worker now, or while applying the next change (before or after it is stored).
  crash(mode = 'now') { if (mode === 'now') setTimeout(() => self.close(), 0); else crashMode = mode; return true; },
  ping: x => x,
  // A project: the base project.json, the operations applied since, and undo/redo stacks per sprite.
  // The SharedWorker ends when its last tab closes, so the project, its edits and its undo buffers
  // are kept in IndexedDB as plain objects (no Blob: WebKit refused Blobs in the spike).
  async openProject(id, json) {
    if (!(await load(id))) {
      // Input values get ids every tab shares (primitives.js).
      if (json) json = JSON.stringify(primitives.expandPrimitives(JSON.parse(json), primitives.fixedIds));
      projects.set(id, {json, log: [], version: 0, seen: {}, subs: new Map(), undo: new Map(), redo: new Map(), restored: false});
      // Stored at once, so a worker started later can load it even if no change was made yet.
      await persist(id, projects.get(id));
    }
    const p = projects.get(id);
    return {json: p.json, keys: p.keys || null, log: p.log, version: p.version, base: p.version - p.log.length, restored: p.restored, epoch};
  },
  // A tab that has applied every operation up to `version` sends the project as it is now. The worker takes
  // it as the new base and drops the operations it covers; undo entries carry their own data, so they stay.
  async snapshot(id, json, keys, version) {
    const p = await load(id);
    if (version !== p.version) return false;
    Object.assign(p, {json, keys, log: []});
    return persist(id, p).then(() => true);
  },
  // The tab that may edit (it holds the Web Lock 'edit:<project>'). Changes from any other tab are counted:
  // with the gate in the tabs there should be none.
  version: async id => (await load(id)).version,
  async claimEdit(id, tabId) { const p = await load(id); p.editor = tabId; beats.set(tabId, Date.now()); p.claims = (p.claims || 0) + 1; },
  async releaseEdit(id, tabId) { const p = await load(id); if (p.editor === tabId) p.editor = null; },
  async editState(id) { const p = await load(id); return {editor: p.editor || null, claims: p.claims || 0, outsiders: p.outsiders || []}; },
  async subscribe(id, tabId, cb) { (await load(id)).subs.set(tabId, cb); },
  // A change is stored before it is answered or sent on, so a tab never has a change the stored project
  // lacks. A request sent again after the worker was replaced is recognized by its id and not applied twice.
  async applyOps(id, fromTab, reqId, ops) {
    const p = await load(id);
    if (reqId != null && (p.seen[fromTab] || 0) >= reqId) return p.version;
    if (p.editor !== fromTab) (p.outsiders = p.outsiders || []).push({tab: fromTab, editor: p.editor || null, n: ops.length});
    p.version += ops.length;
    p.log.push(...ops);
    record(p, ops);
    if (reqId != null) p.seen[fromTab] = reqId;
    if (crashMode === 'beforePersist') return crash();
    await persist(id, p);
    if (crashMode === 'afterPersist') return crash();
    for (const [tid, cb] of p.subs) if (tid !== fromTab) cb(ops, p.version, Date.now());
    return p.version;
  },
  // Undo (or redo) the last group of edits of one sprite, and send the result to every tab, the asking one included.
  async undo(id, target, redo = false, fromTab = null, reqId = null) {
    const p = await load(id);
    if (reqId != null && (p.seen[fromTab] || 0) >= reqId) return true;
    if (reqId != null) p.seen[fromTab] = reqId;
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
    await persist(id, p);
    for (const [, cb] of p.subs) cb(ops, p.version, Date.now());
    return true;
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
  async undoState(id) {
    const p = await load(id); const sizes = m => Object.fromEntries([...m].map(([k, v]) => [k, v.length]));
    return {undo: sizes(p.undo), redo: sizes(p.redo), log: p.log.length};
  },
  stats: () => ({epoch, events, subs: [...projects.values()].map(p => p.subs.size)}),
  locks: () => navigator.locks.query().then(q => ({held: q.held.map(l => l.name), pending: q.pending.map(l => l.name)})),
  storageBench: bytes => storageBench(bytes)
};
// A project this worker has not loaded yet comes from IndexedDB: after the worker was replaced, a tab may
// send a change (again) before it has opened the project here.
const loading = new Map();
function load(id) {
  if (projects.has(id)) return Promise.resolve(projects.get(id));
  if (!loading.has(id)) {
    loading.set(id, idb('readonly', s => s.get(id)).then(stored => {
      loading.delete(id);
      if (stored && !projects.has(id)) {
        projects.set(id, {...stored, seen: stored.seen || {}, subs: new Map(), undo: new Map(stored.undo), redo: new Map(stored.redo), restored: true});
      }
      return projects.get(id) || null;
    }));
  }
  return loading.get(id);
}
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
  const record = {json: p.json, keys: p.keys || null, log: p.log, version: p.version, seen: p.seen, undo: [...p.undo], redo: [...p.redo]};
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
  case 'setting': return {...e, before: e.after, after: e.before};
  case 'spriteAdd': return {...e, type: 'spriteDelete'};
  case 'spriteDelete': return {...e, type: 'spriteAdd'};
  default: throw new Error('cannot invert ' + e.type);
  }
}
onconnect = e => Comlink.expose(hub, e.ports[0]);
