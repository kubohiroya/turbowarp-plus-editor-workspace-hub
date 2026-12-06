// Spike only: which storage APIs work in this context (page or SharedWorker).
self.storageBench = async bytes => {
  const out = {};
  try {
    const root = await navigator.storage.getDirectory();
    const fh = await root.getFileHandle('b', {create: true});
    out.opfsSyncHandle = typeof fh.createSyncAccessHandle === 'function';
    const w = await fh.createWritable(); await w.write(new Uint8Array(bytes)); await w.close();
    out.opfsWritable = true;
  } catch (e) { out.opfsError = `${e && e.name}: ${e && e.message}`; }
  try {
    await new Promise((res, rej) => {
      const r = indexedDB.open('b', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('s');
      r.onsuccess = () => { const tx = r.result.transaction('s', 'readwrite'); tx.objectStore('s').put(new Blob([new Uint8Array(bytes)]), 'k'); tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); };
      r.onerror = () => rej(r.error);
    });
    out.indexedDBBlob = true;
  } catch (e) { out.indexedDBBlobError = `${e && e.name}: ${e && e.message}`; }
  try {
    await new Promise((res, rej) => {
      const r = indexedDB.open('c', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('s');
      r.onsuccess = () => { const tx = r.result.transaction('s', 'readwrite'); tx.objectStore('s').put(new Uint8Array(bytes).buffer, 'k'); tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); };
      r.onerror = () => rej(r.error);
    });
    out.indexedDBArrayBuffer = true;
  } catch (e) { out.indexedDBArrayBufferError = `${e && e.name}: ${e && e.message}`; }
  out.locks = !!navigator.locks;
  return out;
};
