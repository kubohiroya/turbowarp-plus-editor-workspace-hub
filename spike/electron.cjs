// Spike: SharedWorker, Web Locks and comlink between two hidden Electron windows.
// Run only in CI (xvfb). Locally, launching Electron needs the user's explicit request.
const {app, BrowserWindow} = require('electron');
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const root = path.join(__dirname, 'www');
const server = http.createServer((q, r) => {
  const f = path.join(root, decodeURIComponent(q.url.split('?')[0]));
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); return r.end(); }
  r.writeHead(200, {'content-type': f.endsWith('.html') ? 'text/html' : 'text/javascript'}); fs.createReadStream(f).pipe(r);
});
const project = JSON.stringify({targets: [
  {isStage: true, name: 'Stage', variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [{name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}], sounds: [], volume: 100, layerOrder: 0},
  {isStage: false, name: 'Sprite1', variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [{name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}], sounds: [], volume: 100, layerOrder: 1}
], monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}});
const open = async (base, id) => { const w = new BrowserWindow({show: false}); await w.loadURL(`${base}/tab.html?tab=${id}`); await w.webContents.executeJavaScript('ready'); return w; };
const js = (w, code) => w.webContents.executeJavaScript(code);
// Run for side effects only: return values must be structured-cloneable, Blockly objects are not.
const run = (w, code) => js(w, `(async () => { ${code}; })().then(() => null)`);
app.whenReady().then(async () => {
  const out = {electron: process.versions.electron, chrome: process.versions.chrome};
  try {
    await new Promise(r => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const A = await open(base, 'A'), B = await open(base, 'B');
    // Hidden windows have no focus: emulate which window is the active one (as spike/run.mjs does).
    const emulate = `let active = false;
      Object.defineProperty(document, 'visibilityState', {get: () => active ? 'visible' : 'hidden'});
      document.hasFocus = () => active;
      window.__setActive = v => { active = v; document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event(v ? 'focus' : 'blur')); }`;
    for (const w of [A, B]) await run(w, emulate);
    for (const w of [A, B]) await run(w, `await setup('p', ${JSON.stringify(project)}, 'replay')`);
    await run(A, `__setActive(true); while (!gate.editable()) await new Promise(r => setTimeout(r, 10))`);
    out.gate = {A: await js(A, 'gate.state()'), B: await js(B, 'gate.state()')};
    await run(A, `Blockly.Xml.domToBlock(Blockly.Xml.textToDom('<block xmlns="http://www.w3.org/1999/xhtml" type="looks_say" id="say" x="0" y="0"><value name="MESSAGE"><shadow type="text" id="txt"><field name="TEXT">hi</field></shadow></value></block>'), ws)`);
    await new Promise(r => setTimeout(r, 50)); await run(A, 'flushNow()');
    await run(A, `ws.getBlockById('txt').setFieldValue('hello', 'TEXT')`);
    await new Promise(r => setTimeout(r, 50)); await run(A, 'flushNow()');
    await new Promise(r => setTimeout(r, 300));
    out.vmEqual = (await js(A, 'JSON.stringify(vmBlocks("t1"))')) === (await js(B, 'JSON.stringify(vmBlocks("t1"))'));
    out.textOnB = await js(B, `wsField('txt', 'TEXT')`);
    const t0 = Date.now(); B.destroy();
    for (let i = 0; i < 100 && !out.closeDetectMs; i++) {
      await new Promise(r => setTimeout(r, 20));
      const ev = (await js(A, 'hub.stats()')).events.find(e => e.type === 'tab-dead' && e.tabId === 'B');
      if (ev) out.closeDetectMs = ev.at - t0;
    }
    out.storageInSharedWorker = await js(A, 'hub.storageBench(1 << 20)');
    out.storageInPage = await js(A, 'storageBench(1 << 20)');
    if (out.gate.A !== 'editable' || out.gate.B !== 'idle' || !out.vmEqual || out.textOnB !== 'hello' || typeof out.closeDetectMs !== 'number') out.error = 'replay or liveness check failed';
  } catch (e) { out.error = String(e && e.stack || e); }
  console.log(JSON.stringify(out, null, 1));
  server.close(); app.exit(out.error ? 1 : 0);
});
