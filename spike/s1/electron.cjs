// S1 in Electron: OPFS file handles in a SharedWorker between two hidden windows.
// Run only in CI (xvfb). Locally, launching Electron needs the user's explicit request.
const {app, BrowserWindow} = require('electron');
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const www = path.join(__dirname, 'www');
const server = http.createServer((q, r) => {
  const p = decodeURIComponent(q.url.split('?')[0]), f = path.join(www, p === '/' ? 'index.html' : p);
  if (!f.startsWith(www) || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
  r.writeHead(200, {'content-type': f.endsWith('.html') ? 'text/html' : 'text/javascript'}); fs.createReadStream(f).pipe(r);
});
const open = async url => { const w = new BrowserWindow({show: false}); await w.loadURL(url); await w.webContents.executeJavaScript('new Promise(r => { const t = () => window.ready ? r() : setTimeout(t, 10); t(); })'); return w; };
const js = (w, code) => w.webContents.executeJavaScript(`(async () => { ${code} })()`);
app.whenReady().then(async () => {
  const out = {engine: 'electron', electron: process.versions.electron, chrome: process.versions.chrome};
  try {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const A = await open(url), B = await open(url);
    out.opfsTransfer = await js(A, `const x1 = await opfsFile('x.sb3', 'X'), x2 = await opfsFile('x.sb3'), y = await opfsFile('y.sb3', 'Y');
      return {sameX: await hub.same(x1, x2), sameXY: await hub.same(x1, y)};`);
    await js(A, `await hub.remember('x', await opfsFile('x.sb3'))`);
    out.memoryFromOtherWindow = await js(B, `return {x: await hub.sameAsRemembered('x', await opfsFile('x.sb3')), y: await hub.sameAsRemembered('x', await opfsFile('y.sb3'))};`);
    // For the record (not used by the design): the Worker stores the handle in IndexedDB.
    await js(A, `await hub.put('x', await opfsFile('x.sb3'))`);
    out.opfsStoredFromOtherWindow = await js(B, `return {x: await hub.sameAsStored('x', await opfsFile('x.sb3')), y: await hub.sameAsStored('x', await opfsFile('y.sb3')), read: await hub.readStored('x')};`);
    const o = out;
    out.idbStoreWorks = o.opfsStoredFromOtherWindow.x.same === true && o.opfsStoredFromOtherWindow.read?.text === 'X';
    out.pass = o.opfsTransfer.sameX === true && o.opfsTransfer.sameXY === false && o.memoryFromOtherWindow.x === true && o.memoryFromOtherWindow.y === false;
  } catch (e) { out.error = String(e && e.stack || e); out.pass = false; }
  console.log(JSON.stringify(out, null, 1));
  server.close(); app.exit(out.pass ? 0 : 1);
});
