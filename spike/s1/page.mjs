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
