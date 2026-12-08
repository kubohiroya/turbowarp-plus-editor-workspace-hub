import * as Comlink from 'comlink';
const worker = new SharedWorker('./s1-worker.js', {name: 's1'});
window.hub = Comlink.wrap(worker.port);
window.opfsFile = async (name, text) => {
  const root = await navigator.storage.getDirectory();
  const h = await root.getFileHandle(name, {create: true});
  if (text !== undefined) { const w = await h.createWritable(); await w.write(text); await w.close(); }
  return h;
};
window.ready = true;
// The same IndexedDB database, used from the page instead of the Worker.
const pageDb = () => new Promise((resolve, reject) => {
  const open = indexedDB.open('s1-handles', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('handles');
  open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
});
const pageTx = async (mode, fn) => { const d = await pageDb(); return new Promise((resolve, reject) => {
  const t = d.transaction('handles', mode), r = fn(t.objectStore('handles'));
  t.oncomplete = () => { d.close(); resolve(r && r.result); }; t.onerror = () => reject(t.error);
}); };
window.pagePut = (key, h) => pageTx('readwrite', s => s.put(h, key));
window.pageGet = key => pageTx('readonly', s => s.get(key));
