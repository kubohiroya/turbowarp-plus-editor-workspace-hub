// Spike runner: node spike/run.mjs [chromium|firefox|webkit]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import pw from 'playwright';
const browserName = process.argv[2] || 'chromium';
const root = new URL('./www/', import.meta.url).pathname;
const types = {'.html': 'text/html', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.wav': 'audio/wav', '.cur': 'image/x-icon'};
const server = http.createServer((q, r) => {
  const f = path.join(root, decodeURIComponent(q.url.split('?')[0]));
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); return r.end(); }
  r.writeHead(200, {'content-type': types[path.extname(f)] || 'application/octet-stream'}); fs.createReadStream(f).pipe(r);
});
const costume = {name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0};
const project = (nBlocks = 0) => {
  const blocks = {};
  for (let i = 0; i < nBlocks; i++) { const head = i % 10 === 0, last = i % 10 === 9 || i + 1 === nBlocks; blocks['b' + i] = {opcode: 'looks_say', next: last ? null : 'b' + (i + 1), parent: head ? null : 'b' + (i - 1), inputs: {MESSAGE: [1, [10, 'hello ' + i]]}, fields: {}, shadow: false, topLevel: head, ...(head ? {x: (i % 100) * 3, y: i * 5} : {})}; }
  const t = (isStage, name, b) => ({isStage, name, variables: {}, lists: {}, broadcasts: {}, blocks: b, comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100, layerOrder: isStage ? 0 : 1, ...(isStage ? {tempo: 60, videoTransparency: 50, videoState: 'on', textToSpeechLanguage: null} : {visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'})});
  return JSON.stringify({targets: [t(true, 'Stage', {}), t(false, 'Sprite1', blocks)], monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}});
};
const stats = a => { a = [...a].sort((x, y) => x - y); const p = q => a[Math.min(a.length - 1, Math.floor(q * a.length))]; return {n: a.length, p50: +p(.5).toFixed(2), p95: +p(.95).toFixed(2), max: +a[a.length - 1].toFixed(2)}; };
const errors = [];
await new Promise(r => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await pw[browserName].launch();
const ctx = await browser.newContext();
const out = {browser: browserName, version: browser.version()};
const open = async id => {
  const p = await ctx.newPage();
  p.on('pageerror', e => errors.push(`${id}: ${e.message}`));
  await p.goto(`${base}/tab.html?tab=${id}`);
  await p.evaluate(() => ready);
  return p;
};
const waitRecv = (p, n) => p.waitForFunction(n => received.length >= n, n, {timeout: 30000});
const section = async (name, fn) => { try { await fn(); } catch (e) { out[name + 'Error'] = String(e.message || e).split('\n')[0]; } };

// Edits performed on tab A through the Blockly API, as a user would cause them.
const edits = [
  () => Blockly.Xml.domToBlock(Blockly.Xml.textToDom('<block xmlns="http://www.w3.org/1999/xhtml" type="event_whenflagclicked" id="hat" x="10" y="10"><next><block type="looks_say" id="say"><value name="MESSAGE"><shadow type="text" id="txt"><field name="TEXT">hi</field></shadow></value></block></next></block>'), ws),
  () => ws.getBlockById('txt').setFieldValue('hello', 'TEXT'),
  () => ws.getBlockById('hat').moveBy(100, 20),
  () => { const s = ws.getBlockById('say'); s.unplug(); s.moveBy(0, 200); },
  () => ws.getBlockById('hat').nextConnection.connect(ws.getBlockById('say').previousConnection),
  () => Blockly.Xml.domToBlock(Blockly.Xml.textToDom('<block xmlns="http://www.w3.org/1999/xhtml" type="motion_movesteps" id="mv" x="300" y="300"><value name="STEPS"><shadow type="math_number" id="num"><field name="NUM">10</field></shadow></value></block>'), ws),
  () => ws.getBlockById('mv').dispose(false)
];

for (const mode of ['replay', 'rebuild']) await section(mode, async () => {
  const pid = 'p-' + mode;
  const A = await open('A-' + mode), B = await open('B-' + mode);
  await A.evaluate(([j, m]) => setup(m.pid, j, m.mode), [project(0), {pid, mode}]);
  await B.evaluate(([j, m]) => setup(m.pid, j, m.mode), [project(0), {pid, mode}]);
  let sent = 0;
  for (const edit of edits) {
    await A.evaluate(`(${edit})()`);
    await A.waitForTimeout(20); // Blockly fires events on a 0ms timer
    await A.evaluate(() => flushNow());
    const v = await A.evaluate(pid => hub.stats().then(() => 0), pid);
    sent++;
  }
  await B.waitForFunction(() => received.length > 0, null, {timeout: 10000});
  await B.waitForTimeout(300);
  const [va, vb] = [await A.evaluate(() => vmBlocks('t1')), await B.evaluate(() => vmBlocks('t1'))];
  const r = {
    vmEqual: JSON.stringify(va) === JSON.stringify(vb),
    workspaceMatchesVM_B: JSON.stringify(await B.evaluate(() => wsIds())) === JSON.stringify(Object.keys(vb).sort()),
    textOnB: await B.evaluate(() => wsField('txt', 'TEXT')),
    sayParentOnB: await B.evaluate(() => wsParent('say')),
    echoesBackToA: await A.evaluate(() => received.length),
    bSentOps: undefined,
    blocksOnA: Object.keys(va).length
  };
  if (!r.vmEqual) r.diff = {a: va, b: vb};
  // Edit a target B is not showing, then let B switch to it.
  await B.evaluate(() => vm.setEditingTarget(targetByKey('t0').id));
  await A.evaluate(() => ws.getBlockById('txt').setFieldValue('offscreen', 'TEXT'));
  await A.waitForTimeout(20); await A.evaluate(() => flushNow());
  await B.waitForTimeout(200);
  await B.evaluate(() => vm.setEditingTarget(targetByKey('t1').id));
  r.offscreenEditVisibleAfterSwitch = await B.evaluate(() => wsField('txt', 'TEXT'));
  out[mode] = r;
  await A.close(); await B.close();
});

// Undo buffers: remote edits must stay out of the receiving tab's buffer, and its own undo/redo keeps working.
for (const recordRemoteUndo of [false, true]) await section('undo_record_' + recordRemoteUndo, async () => {
  const pid = 'undo-' + recordRemoteUndo;
  const A = await open('uA' + recordRemoteUndo), B = await open('uB' + recordRemoteUndo);
  for (const p of [A, B]) await p.evaluate(([j, o]) => setup(o.pid, j, 'replay', {recordRemoteUndo: o.r}), [project(0), {pid, r: recordRemoteUndo}]);
  // B makes its own edit, undoes it, so B has one redo entry.
  await B.evaluate(() => Blockly.Xml.domToBlock(Blockly.Xml.textToDom('<block xmlns="http://www.w3.org/1999/xhtml" type="motion_turnright" id="own" x="0" y="300"><value name="DEGREES"><shadow type="math_number" id="ownnum"><field name="NUM">15</field></shadow></value></block>'), ws));
  await B.waitForTimeout(20); await B.evaluate(() => flushNow());
  await B.evaluate(() => ws.undo(false)); await B.waitForTimeout(20); await B.evaluate(() => flushNow());
  const before = await B.evaluate(() => undoState());
  // A edits; B receives.
  const n = await B.evaluate(() => received.length);
  for (const edit of edits.slice(0, 3)) { await A.evaluate(`(${edit})()`); await A.waitForTimeout(20); await A.evaluate(() => flushNow()); }
  await B.waitForFunction(n => received.length > n, n); await B.waitForTimeout(200);
  const after = await B.evaluate(() => undoState());
  // B redoes its own edit: it must come back without touching A's blocks.
  await B.evaluate(() => ws.undo(true)); await B.waitForTimeout(50); await B.evaluate(() => flushNow()); await A.waitForTimeout(200);
  out['undo_record_' + recordRemoteUndo] = {
    before, after,
    redoOwnOnB: await B.evaluate(() => !!ws.getBlockById('own')),
    remoteBlocksIntactOnB: await B.evaluate(() => !!ws.getBlockById('hat') && wsField('txt', 'TEXT') === 'hello'),
    vmEqual: JSON.stringify(await A.evaluate(() => vmBlocks('t1'))) === JSON.stringify(await B.evaluate(() => vmBlocks('t1'))),
    undoOnAStillHasOwnEdits: await A.evaluate(() => undoState().undo)
  };
  await A.close(); await B.close();
});

// Cost on the receiving side with a large target: one field change.
for (const mode of ['replay', 'rebuild']) await section('apply3000_' + mode, async () => {
  const pid = 'big-' + mode;
  const A = await open('bA-' + mode), B = await open('bB-' + mode);
  const j = project(3000);
  await A.evaluate(([j, m]) => setup(m.pid, j, m.mode), [j, {pid, mode}]);
  await B.evaluate(([j, m]) => setup(m.pid, j, m.mode), [j, {pid, mode}]);
  for (let i = 0; i < 5; i++) {
    await A.evaluate(i => { const b = ws.getBlockById('b0'); const sh = b.getInput('MESSAGE').connection.targetBlock(); sh.setFieldValue('v' + i, 'TEXT'); }, i);
    await A.waitForTimeout(20); await A.evaluate(() => flushNow());
    await waitRecv(B, i + 1).catch(async e => { throw new Error(`edit ${i}: B received ${await B.evaluate(() => received.length)}, A sent ${await A.evaluate(() => hub.stats().then(() => 'ok'))}: ${e.message.split('\n')[0]}`); });
  }
  out['apply3000_' + mode] = stats(await B.evaluate(() => timings));
  await A.close(); await B.close();
});

// Tab liveness through Web Locks, and storage reachable from the SharedWorker.
const W = await open('W');
const C = await open('C'); let t0 = Date.now(); await C.close();
await W.waitForFunction(() => hub.stats().then(s => s.events.some(e => e.tabId === 'C')), null, {polling: 10, timeout: 10000}).catch(() => {});
let ev = (await W.evaluate(() => hub.stats())).events.find(e => e.tabId === 'C');
out.closeDetectMs = ev ? ev.at - t0 : 'not detected';
if (browserName === 'chromium') {
  // Renderer crash, measured in a fresh context so earlier pages do not share the renderer.
  const results = [];
  for (let i = 0; i < 3; i++) {
    const c2 = await browser.newContext();
    const openIn = async id => { const p = await c2.newPage(); await p.goto(`${base}/tab.html?tab=${id}`); await p.evaluate(() => ready); return p; };
    const W2 = await openIn('W2'), E = await openIn('E' + i);
    let crashed = false; E.on('crash', () => { crashed = true; });
    const t1 = Date.now(); await E.goto('chrome://crash').catch(() => {});
    await W2.waitForFunction(id => hub.stats().then(s => s.events.some(e => e.tabId === id)), 'E' + i, {polling: 10, timeout: 10000}).catch(() => {});
    const e2 = (await W2.evaluate(() => hub.stats())).events.find(e => e.tabId === 'E' + i);
    results.push({crashed, detectMs: e2 ? e2.at - t1 : null});
    await c2.close();
  }
  out.crash = results;
}
out.storageInSharedWorker = await W.evaluate(() => hub.storageBench(1 << 20));
out.storageInPage = await W.evaluate(() => storageBench(1 << 20));
out.pageErrors = errors;
console.log(JSON.stringify(out, null, 1));
await browser.close(); server.close();
// The adopted approach (replay) must hold; rebuild is measured for comparison only.
const r = out.replay || {};
const failures = [
  !r.vmEqual && 'replay: VMs differ', !r.workspaceMatchesVM_B && 'replay: workspace differs from VM',
  r.echoesBackToA !== 0 && 'replay: echoes',
  !(out.undo_record_false && out.undo_record_false.after.remoteInUndo === 0 && out.undo_record_false.redoOwnOnB && out.undo_record_false.vmEqual) && 'undo: remote edits leak into the local buffer', r.offscreenEditVisibleAfterSwitch !== 'offscreen' && 'replay: off-screen edit lost',
  !out.apply3000_replay && 'replay: large target not measured', typeof out.closeDetectMs !== 'number' && 'tab close not detected',
  ...errors.map(e => 'page error: ' + e)
].filter(Boolean);
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
