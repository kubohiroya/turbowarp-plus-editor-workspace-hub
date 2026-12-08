// S1 (turbowarp-plus-editor#989, detailed design 4.1): file handles in a SharedWorker. Headless only.
// usage: node spike/s1/run.mjs [chromium|firefox|webkit]
// OPFS handles stand in for picker handles in every engine. In Chromium, a real disk folder also reaches
// the page through a CDP drop (no OS picker or window), so a handle from the user's disk is checked too.
import {chromium, firefox, webkit} from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const name = process.argv[2] || 'chromium';
const engine = {chromium, firefox, webkit}[name];
const www = new URL('./www/', import.meta.url).pathname;
const server = http.createServer((q, r) => {
  const f = path.join(www, decodeURIComponent(q.url.split('?')[0]) === '/' ? 'index.html' : decodeURIComponent(q.url.split('?')[0]));
  if (!f.startsWith(www) || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
  r.writeHead(200, {'content-type': f.endsWith('.html') ? 'text/html' : 'text/javascript'}); fs.createReadStream(f).pipe(r);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;
const out = {engine: name}, checks = {};
// S1_CHANNEL=chromium runs Chromium's new headless mode instead of chrome-headless-shell.
const browser = await engine.launch(process.env.S1_CHANNEL ? {channel: process.env.S1_CHANNEL} : {});
out.channel = process.env.S1_CHANNEL || 'default';
try {
  out.version = browser.version();
  const context = await browser.newContext();
  await context.addInitScript(() => {
    for (const type of ['dragenter', 'dragover', 'drop']) window.addEventListener(type, async e => {
      e.preventDefault();
      if (type === 'drop') window.dropped = await e.dataTransfer.items[0].getAsFileSystemHandle();
    }, {capture: true});
  });
  const open = async () => { const p = await context.newPage(); await p.goto(url); await p.waitForFunction(() => window.ready); return p; };
  // Every check the design needs runs before anything reads a handle back from IndexedDB (that closes Chromium 153).
  let disk = null;
  // Chromium only: a handle from a real disk folder (dropped through CDP).
  if (name === 'chromium') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's1-'));
    fs.writeFileSync(path.join(dir, 'game.sb3'), 'DISK'); fs.writeFileSync(path.join(dir, 'other.sb3'), 'OTHER');
    const drop = async page => {
      const cdp = await context.newCDPSession(page);
      for (const type of ['dragEnter', 'dragOver', 'drop'])
        await cdp.send('Input.dispatchDragEvent', {type, x: 10, y: 10, data: {items: [], files: [dir], dragOperationsMask: 1}});
      await page.waitForFunction(() => window.dropped?.kind === 'directory');
    };
    const D = await open(), E = await open();
    D.on('crash', () => checks.diskCrash = 'D'); E.on('crash', () => checks.diskCrash = 'E');
    await drop(D); await drop(E);
    checks.diskMemory = await D.evaluate(async () => hub.remember('d', await dropped.getFileHandle('game.sb3'))).then(() => E.evaluate(async () => ({
      same: await hub.sameAsRemembered('d', await dropped.getFileHandle('game.sb3')), other: await hub.sameAsRemembered('d', await dropped.getFileHandle('other.sb3'))
    }))).catch(e => ({error: String(e).split('\n')[0]}));
    disk = {D, E, dir};
  }
  const A = await open(), B = await open();
  for (const [n, p] of [['A', A], ['B', B]]) p.on('crash', () => checks.crash = (checks.crash || '') + n);

  // 1. OPFS handles: the Worker receives them and compares them.
  checks.opfsTransfer = await A.evaluate(async () => {
    const x1 = await opfsFile('x.sb3', 'X'), x2 = await opfsFile('x.sb3'), y = await opfsFile('y.sb3', 'Y');
    return {described: await hub.describe(x1), sameX: await hub.same(x1, x2), sameXY: await hub.same(x1, y)};
  }).catch(e => ({error: String(e)}));
  // 2a. The design after S1: the Worker keeps a tab's handle in memory and compares another tab's handle with it.
  checks.memoryFromOtherTab = await A.evaluate(async () => hub.remember('x', await opfsFile('x.sb3'))).then(() => B.evaluate(async () => ({
    x: await hub.sameAsRemembered('x', await opfsFile('x.sb3')), y: await hub.sameAsRemembered('x', await opfsFile('y.sb3'))
  }))).catch(e => ({error: String(e).split('\n')[0]}));
  // 2b. For the record (not used by the design): Stored in the Worker's IndexedDB, then matched from another tab's fresh handle. Each call is its own step,
  // so a crash names the call that caused it.
  const step = async (label, fn) => { try { return await fn(); } catch (e) { throw new Error(`${label}: ${String(e).split('\n')[0]}`); } };
  checks.opfsStoredFromOtherTab = {};
  try {
    const t = checks.opfsStoredFromOtherTab;
    // Before the Worker stores anything: the tab alone keeps a handle in IndexedDB and reads it back, and the Worker
    // only compares (the alternative if the Worker cannot read handles back).
    t.pageOnly = await step('the page stores and reads a handle', () => A.evaluate(async () => { await pagePut('px', await opfsFile('x.sb3')); return hub.describe(await pageGet('px')); }));
    t.pageStoredComparedInWorker = await step('another tab reads it, the Worker compares', () =>
      B.evaluate(async () => ({x: await hub.same(await pageGet('px'), await opfsFile('x.sb3')), y: await hub.same(await pageGet('px'), await opfsFile('y.sb3'))})));
    t.put = await step('put in the Worker', () => A.evaluate(async () => hub.put('x', await opfsFile('x.sb3'))));
    t.pageReadsWorkerStored = await step('the page reads what the Worker stored', () => A.evaluate(async () => hub.describe(await pageGet('x'))));
    // Narrowing a crash seen only in Chromium 153: read the stored handle back, then compare in the tab that stored
    // it, then in another tab.
    t.readInSameTab = await step('readStored in the storing tab', () => A.evaluate(async () => hub.readStored('x')));
    t.sameInSameTab = await step('sameAsStored in the storing tab', () => A.evaluate(async () => hub.sameAsStored('x', await opfsFile('x.sb3'))));
    t.readFromOtherTab = await step('readStored from another tab', () => B.evaluate(async () => hub.readStored('x')));
    t.handleInOtherTab = await step('a handle made in another tab', () => B.evaluate(async () => hub.describe(await opfsFile('x.sb3'))));
    t.x = await step('sameAsStored x', () => B.evaluate(async () => hub.sameAsStored('x', await opfsFile('x.sb3'))));
    t.y = await step('sameAsStored y', () => B.evaluate(async () => hub.sameAsStored('x', await opfsFile('y.sb3'))));
    t.read = await step('readStored', () => B.evaluate(async () => hub.readStored('x')));
  } catch (e) { checks.opfsStoredFromOtherTab.error = String(e.message || e); }
  // 3. After every tab of the origin closes (the Worker ends), a new tab and Worker still match the stored handle.
  // A blank page keeps the browser open: chrome-headless-shell exits when its last page closes.
  const keeper = await context.newPage();
  await A.close(); await B.close();
  await new Promise(r => setTimeout(r, 500));
  const C = await open();
  checks.opfsAfterWorkerRestart = await C.evaluate(async () => ({x: await hub.sameAsStored('x', await opfsFile('x.sb3')), read: await hub.readStored('x')})).catch(e => ({error: String(e)}));

  // Chromium, for the record: disk handles in IndexedDB.
  if (disk) {
    const {D, E, dir} = disk;
    checks.diskPageOnly = await D.evaluate(async () => { await pagePut('pd', await dropped.getFileHandle('game.sb3')); return hub.describe(await pageGet('pd')); }).catch(e => ({error: String(e).split('\n')[0]}));
    checks.disk = await D.evaluate(async () => hub.put('disk', await dropped.getFileHandle('game.sb3')))
      .then(() => E.evaluate(async () => ({
        same: await hub.sameAsStored('disk', await dropped.getFileHandle('game.sb3')),
        other: await hub.sameAsStored('disk', await dropped.getFileHandle('other.sb3')),
        opfsVsDisk: await hub.sameAsStored('disk', await opfsFile('x.sb3')),
        read: await hub.readStored('disk')
      }))).catch(e => ({error: String(e)}));
    fs.rmSync(dir, {recursive: true, force: true});
  }

} catch (e) { out.error = String(e && e.stack || e); }
await browser.close(); server.close();
out.checks = checks;
const c = checks;
// Required: what the design uses (compare in the Worker, keep handles in memory). Storing handles in IndexedDB is
// recorded only: Chromium 153 closes the browser when a stored handle is read back (both in a tab and in the Worker).
const required = [
  c.opfsTransfer?.sameX === true && c.opfsTransfer?.sameXY === false,
  c.memoryFromOtherTab?.x === true && c.memoryFromOtherTab?.y === false,
  ...(name === 'chromium' ? [c.diskMemory?.same === true && c.diskMemory?.other === false] : [])
];
out.idbStoreWorks = c.opfsStoredFromOtherTab?.read?.text === 'X' && c.opfsStoredFromOtherTab?.x?.same === true;
out.pass = required.every(Boolean);

// S1 is required only where the editor gets picker handles (Chromium, Electron). Firefox and WebKit have no
// showOpenFilePicker; their result is recorded for reference and does not fail the run.
out.required = name === 'chromium';
console.log(JSON.stringify(out, null, 1));
process.exit(out.pass || !out.required ? 0 : 1);
