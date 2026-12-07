// Spike runner: node spike/run.mjs [chromium|firefox|webkit]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import pw from 'playwright';
import crypto from 'node:crypto';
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
const gateOut = {};
await new Promise(r => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await pw[browserName].launch();
const ctx = await browser.newContext();
const out = {browser: browserName, version: browser.version()};
// Headless pages all report themselves shown and focused. Emulate which tab is the active one instead,
// through the same signals a browser gives (visibilityState, hasFocus, focus/blur/visibilitychange).
const pages = new Set();
// The state is kept on the window and read through Document.prototype: a window opened with window.open
// keeps its Window (and prototypes) when its first page replaces the initial about:blank document.
const emulateFocus = () => {
  window.__active = false;
  Object.defineProperty(Document.prototype, 'visibilityState', {configurable: true, get() { return this.defaultView && this.defaultView.__active ? 'visible' : 'hidden'; }});
  Object.defineProperty(Document.prototype, 'hidden', {configurable: true, get() { return !(this.defaultView && this.defaultView.__active); }});
  Document.prototype.hasFocus = function () { return !!(this.defaultView && this.defaultView.__active); };
  window.__setActive = v => {
    if (window.__active === v) return;
    window.__active = v;
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event(v ? 'focus' : 'blur'));
  };
};
await ctx.addInitScript(emulateFocus); // every page of the context, windows a tab opens included
const setActive = (p, v) => p.evaluate(v => __setActive(v), v);
// Make one tab the active one, as a user switching tabs does, and wait until it takes input.
const activate = async page => {
  for (const p of pages) if (p !== page && !p.isClosed()) await setActive(p, false);
  await setActive(page, true);
  await page.waitForFunction(() => !window.gate || gate.editable(), null, {timeout: 15000});
};
const open = async id => {
  const p = await ctx.newPage();
  pages.add(p);
  p.on('pageerror', e => errors.push(`${id}: ${e.message}`));
  await p.goto(`${base}/tab.html?tab=${id}`);
  await p.evaluate(() => ready);
  return p;
};
const waitRecv = (p, n) => p.waitForFunction(n => received.length >= n, n, {timeout: 30000});
const section = async (name, fn) => { try { await fn(); } catch (e) { out[name + 'Error'] = String(e.message || e).split('\n')[0]; } };

// Tab close detection through Web Locks, with the lock state for diagnosis.
const measureClose = async (label) => {
  const W = await open('W' + label), C = await open('C' + label);
  const locksBefore = await W.evaluate(() => hub.locks());
  // Which worker each tab talks to (a worker's epoch), and whether the watching worker saw C register.
  const epochs = {W: await W.evaluate(() => link.epoch()), C: await C.evaluate(() => link.epoch())};
  const sawRegister = (await W.evaluate(() => hub.stats())).events.some(e => e.type === 'register' && e.tabId === 'C' + label);
  const t0 = Date.now(); await C.close();
  await W.waitForFunction(id => hub.stats().then(s => s.events.some(e => e.type === 'tab-dead' && e.tabId === id)), 'C' + label, {polling: 10, timeout: 10000}).catch(() => {});
  const ev = (await W.evaluate(() => hub.stats())).events.find(e => e.type === 'tab-dead' && e.tabId === 'C' + label);
  await W.waitForTimeout(300);
  const lock = (await W.evaluate(() => hub.stats())).events.find(e => e.type === 'tab-signal' && e.via === 'lock' && e.tabId === 'C' + label);
  const after = {epochW: await W.evaluate(() => link.epoch()), reconnectsW: await W.evaluate(() => link.reconnects.map(r => r.reason))};
  const result = {...after, workerKept: after.epochW === epochs.W, detectMs: ev ? ev.at - t0 : 'not detected', via: ev && ev.via, epochs, sameWorker: epochs.W === epochs.C, sawRegister, lockMs: lock ? lock.at - t0 : 'no lock signal', locksBefore, locksAfter: await W.evaluate(() => hub.locks())};
  await W.close();
  return result;
};
out.closeAtStart = await measureClose('start');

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
  await activate(A);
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
  gateOut[pid] = await A.evaluate(pid => hub.editState(pid), pid);
  await A.close(); await B.close();
});

// Undo buffers kept by the worker, per project and per sprite.
await section('workerUndo', async () => {
  const pid = 'worker-undo';
  const opts = {workerUndo: true};
  const A = await open('wuA'), B = await open('wuB');
  for (const p of [A, B]) await p.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [project(0), {pid, opts}]);
  const step = async (page, code) => {
    await activate(page);
    await page.evaluate(code); await page.waitForTimeout(30); await page.evaluate(() => flushNow()); await page.waitForTimeout(150);
  };
  const grouped = (name, body) => `(() => { Blockly.Events.setGroup(${JSON.stringify(name)}); try { ${body} } finally { Blockly.Events.setGroup(false); } })()`;
  const sayXml = '<block xmlns="http://www.w3.org/1999/xhtml" type="event_whenflagclicked" id="hat" x="10" y="10"><next><block type="looks_say" id="say"><value name="MESSAGE"><shadow type="text" id="txt"><field name="TEXT">hi</field></shadow></value></block></next></block>';
  await step(A, grouped('g1', `Blockly.Xml.domToBlock(Blockly.Xml.textToDom(${JSON.stringify(sayXml)}), ws);`));
  await step(A, grouped('g2', `ws.getBlockById('txt').setFieldValue('hello', 'TEXT');`));
  const hatBeforeMove = await A.evaluate(() => { const b = targetByKey('t1').blocks._blocks.hat; return [b.x, b.y].join(','); });
  await step(A, grouped('g3', `ws.getBlockById('hat').moveBy(100, 20);`));
  await step(A, grouped('g4', `const s = ws.getBlockById('say'); s.unplug(); s.moveBy(0, 200);`));
  // An edit on another sprite (the stage) has its own buffer.
  await A.evaluate(() => vm.setEditingTarget(targetByKey('t0').id)); await A.waitForTimeout(50);
  await step(A, grouped('g5', `Blockly.Xml.domToBlock(Blockly.Xml.textToDom('<block xmlns="http://www.w3.org/1999/xhtml" type="event_whenflagclicked" id="st" x="0" y="0"></block>'), ws);`));
  await A.evaluate(() => vm.setEditingTarget(targetByKey('t1').id)); await A.waitForTimeout(50);
  const snap = async () => ({
    A: {say: await A.evaluate(() => wsParent('say')), txt: await A.evaluate(() => wsField('txt', 'TEXT')), hat: await A.evaluate(() => { const b = targetByKey('t1').blocks._blocks.hat; return b && [b.x, b.y].join(','); })},
    vmEqual: JSON.stringify([await A.evaluate(() => vmBlocks('t1')), await A.evaluate(() => vmBlocks('t0'))]) === JSON.stringify([await B.evaluate(() => vmBlocks('t1')), await B.evaluate(() => vmBlocks('t0'))]),
    stageBlock: await B.evaluate(() => !!vmBlocks('t0').st)
  });
  const r = {hatBeforeMove, afterEdits: await snap(), buffers: await A.evaluate(pid => hub.undoState(pid), pid)};
  // Undo from the other tab, then from the editing tab, then redo.
  await step(B, `ws.undo(false)`); r.undo1_fromB = await snap();          // g4: say back under hat
  await step(B, `ws.undo(false)`); r.undo2_fromB = await snap();          // g3: hat back to 10,10
  await step(A, `ws.undo(false)`); r.undo3_fromA = await snap();          // g2: text back to hi
  await step(B, `ws.undo(true)`); r.redo_fromB = await snap();            // g2 again: hello
  r.buffersAfterUndo = await A.evaluate(pid => hub.undoState(pid), pid);
  await step(A, grouped('g6', `ws.getBlockById('txt').setFieldValue('again', 'TEXT');`));
  r.buffersAfterNewEdit = await A.evaluate(pid => hub.undoState(pid), pid);
  r.localUndoStacks = {A: await A.evaluate(() => undoState()), B: await B.evaluate(() => undoState())};
  const before = await A.evaluate(() => vmBlocks('t1'));
  gateOut[pid] = await A.evaluate(pid => hub.editState(pid), pid);
  await A.close(); await B.close();
  // A new tab after every tab was closed (the SharedWorker has ended): same code, same undo buffers.
  await new Promise(r => setTimeout(r, 1000));
  const C = await open('wuC');
  await C.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [project(0), {pid, opts}]);
  await C.waitForTimeout(150);
  r.reopened = {restoredFromStorage: await C.evaluate(() => opened.restored)};
  Object.assign(r.reopened, {vmSame: JSON.stringify(await C.evaluate(() => vmBlocks('t1'))) === JSON.stringify(before), txt: await C.evaluate(() => wsField('txt', 'TEXT')), workspaceMatchesVM: JSON.stringify(await C.evaluate(() => wsIds())) === JSON.stringify(Object.keys(before).sort())});
  await step(C, `ws.undo(false)`);
  gateOut[pid + ':reopened'] = await C.evaluate(pid => hub.editState(pid), pid);
  r.reopened.afterUndo = {txt: await C.evaluate(() => wsField('txt', 'TEXT')), vmTxt: await C.evaluate(() => vmBlocks('t1').txt?.fields.TEXT), vmKeys: Object.keys(await C.evaluate(() => vmBlocks('t1'))), wsKeys: await C.evaluate(() => wsIds()), received: await C.evaluate(() => received.length)};
  await C.close();
  out.workerUndo = r;
});

// Changes other than blocks, in the same worker-kept undo buffers.
const svg = (color) => `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="${color}"/></svg>`;
const md5 = text => crypto.createHash('md5').update(Buffer.from(text, 'utf8')).digest('hex');
const seeded = ['red', 'blue'].map(c => ({id: md5(svg(c)), svg: svg(c)}));
const assetProject = () => {
  const costume = (a, name) => ({name, assetId: a.id, md5ext: a.id + '.svg', dataFormat: 'svg', rotationCenterX: 5, rotationCenterY: 5});
  const t = (isStage, name, c) => ({isStage, name, variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [c], sounds: [], volume: 100, layerOrder: isStage ? 0 : 1, ...(isStage ? {tempo: 60, videoTransparency: 50, videoState: 'on', textToSpeechLanguage: null} : {visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'})});
  return JSON.stringify({targets: [t(true, 'Stage', costume(seeded[1], 'backdrop1')), t(false, 'Sprite1', costume(seeded[0], 'c1'))], monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}});
};
await section('nonBlockUndo', async () => {
  const pid = 'non-block';
  const opts = {workerUndo: true, assets: seeded};
  const A = await open('nbA'), B = await open('nbB');
  for (const p of [A, B]) await p.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [assetProject(), {pid, opts}]);
  const same = async () => {
    const a = JSON.stringify(await A.evaluate(() => projectState())), b = JSON.stringify(await B.evaluate(() => projectState()));
    return a === b;
  };
  // Wait until B shows what A shows, up to 3 s (the first change also sends the costumes to the worker).
  const settle = async () => { await A.waitForTimeout(100); for (const end = Date.now() + 3000; Date.now() < end && !(await same()); await A.waitForTimeout(50)); };
  const sprite1 = () => targetByKey('t1');
  const look = async page => page.evaluate(() => {
    const t = targetByKey('t1');
    return {name: t.getName(), xy: [t.x, t.y, t.direction].join(','), costumes: t.getCostumes().map(c => c.name).join('|'),
      vars: Object.entries(t.variables).map(([id, v]) => id + ':' + v.name).join('|'), sprites: vm.runtime.targets.filter(x => x.isOriginal).length};
  });
  const r = {steps: {}};
  const act = async (label, code) => {
    await activate(A);
    await A.evaluate(code); await settle();
    r.steps[label] = {same: await same(), B: await look(B)};
    if (!r.steps[label].same) r.steps[label].diff = {A: await A.evaluate(() => projectState()), B: await B.evaluate(() => projectState())};
  };
  await act('rename', `vm.renameSprite(targetByKey('t1').id, 'Hero')`);
  await act('move', `vm.postSpriteInfo({x: 50, y: -20, direction: 45})`);
  await act('addCostume', `(async () => {
    const data = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle r="5" cx="5" cy="5" fill="green"/></svg>');
    const asset = storage.createAsset(storage.AssetType.ImageVector, 'svg', data, null, true);
    await vm.addCostume(asset.assetId + '.svg', {name: 'c2', asset, dataFormat: 'svg', rotationCenterX: 5, rotationCenterY: 5}, targetByKey('t1').id);
  })()`);
  await act('renameCostume', `vm.renameCostume(1, 'c2-renamed')`);
  await act('deleteCostume', `vm.deleteCostume(0)`);
  await act('createVariable', `ws.createVariable('score', '', 'v1', true, false)`);
  await act('renameVariable', `ws.renameVariableById('v1', 'points')`);
  await act('duplicateSprite', `vm.duplicateSprite(targetByKey('t1').id)`);
  await act('deleteDuplicate', `vm.deleteSprite(vm.runtime.targets.filter(t => t.isOriginal).slice(-1)[0].id)`);
  r.buffers = await A.evaluate(pid => hub.undoState(pid), pid);
  const undo = async (label, page, key, redo = false, expect = {}) => {
    await activate(page);
    await page.evaluate(([key, redo]) => requestUndo(key, redo), [key, redo]); await settle();
    const seen = await look(A);
    r.steps[label] = {same: await same(), A: seen, expected: Object.entries(expect).every(([k, v]) => seen[k] === v)};
    if (!r.steps[label].expected) r.steps[label].expect = expect;
  };
  await undo('undo:project1', B, '__project__', false, {sprites: 3});       // the deleted duplicate comes back
  await undo('undo:project2', A, '__project__', false, {sprites: 2});       // the duplicate goes away
  await undo('undo:t1-1', B, 't1', false, {vars: 'v1:score'});              // variable name back
  await undo('undo:t1-2', B, 't1', false, {vars: ''});                      // variable gone
  await undo('undo:t1-3', A, 't1', false, {costumes: 'c1|c2-renamed'});    // deleted costume back, in place
  await undo('undo:t1-4', A, 't1', false, {costumes: 'c1|c2'});            // costume name back
  await undo('undo:t1-5', B, 't1', false, {costumes: 'c1'});               // added costume gone
  await undo('undo:t1-6', B, 't1', false, {xy: '0,0,90'});                  // position back
  await undo('undo:t1-7', B, 't1', false, {name: 'Sprite1'});               // name back
  await undo('redo:t1-1', A, 't1', true, {name: 'Hero'});
  await undo('redo:t1-2', A, 't1', true, {xy: '50,-20,45'});
  r.applyErrors = {A: await A.evaluate(() => window.applyErrors || []), B: await B.evaluate(() => window.applyErrors || [])};
  const before = await A.evaluate(() => projectState());
  gateOut[pid] = await A.evaluate(pid => hub.editState(pid), pid);
  await A.close(); await B.close();
  await new Promise(res => setTimeout(res, 1000));
  const C = await open('nbC');
  await C.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [assetProject(), {pid, opts: {...opts, assets: []}}]);
  await C.waitForTimeout(200);
  r.reopened = {same: JSON.stringify(await C.evaluate(() => projectState())) === JSON.stringify(before), look: await look(C)};
  if (!r.reopened.same) r.reopened.varLog = await C.evaluate(pid => hub.openProject(pid, '').then(o => o.log.filter(op => op.event.type.startsWith('var_')).map(op => [op.target, op.event.type, op.event.varId, op.event.varName || op.event.newName, op.event.isLocal])), pid);
  // After reopening: undo twice, then redo five times. The added costume's data is only in the worker
  // (this tab was given no assets).
  await activate(C);
  for (const redo of [false, false, true, true, true, true, true]) { await C.evaluate(redo => requestUndo('t1', redo), redo); await C.waitForTimeout(250); }
  r.reopened.afterUndo = await look(C);
  r.reopened.applyErrors = await C.evaluate(() => window.applyErrors || []);
  gateOut[pid + ':reopened'] = await C.evaluate(pid => hub.editState(pid), pid);
  await C.close();
  out.nonBlockUndo = r;
});

// Only the shown, focused tab takes input, and only once the previous tab's changes have arrived.
const addGreen = `(async () => {
  const data = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle r="4" cx="5" cy="5" fill="green"/></svg>');
  const asset = storage.createAsset(storage.AssetType.ImageVector, 'svg', data, null, true);
  await vm.addCostume(asset.assetId + '.svg', {name: 'green', asset, dataFormat: 'svg', rotationCenterX: 5, rotationCenterY: 5}, targetByKey('t1').id);
})()`;
await section('editGate', async () => {
  const pid = 'edit-gate';
  const opts = {workerUndo: true, assets: seeded};
  const A = await open('egA'), B = await open('egB');
  for (const p of [A, B]) await p.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [assetProject(), {pid, opts}]);
  const r = out.editGate = {initial: {A: await A.evaluate(() => gate.state()), B: await B.evaluate(() => gate.state())}};
  // Real input to a tab that is not the active one does not reach the page.
  await B.evaluate(() => { window.seen = []; for (const t of ['pointerdown', 'mousedown', 'keydown', 'wheel']) document.addEventListener(t, () => seen.push(t)); });
  const poke = async () => { await B.mouse.click(400, 300); await B.keyboard.press('a'); await B.mouse.wheel(0, 100); await B.waitForTimeout(50); };
  await poke();
  r.inactive = {seen: await B.evaluate(() => seen.splice(0)), blocked: await B.evaluate(() => gate.blocked.length)};
  await activate(B);
  await poke();
  r.active = {seen: await B.evaluate(() => seen.splice(0))};
  // Hand-over while a change is on its way: A adds a costume whose upload takes 600 ms, and the user
  // switches to B straight away. B must not take input before A's change has arrived and been applied.
  await activate(A);
  await A.evaluate(() => hub.setPutDelay(600));
  const switchedAt = await A.evaluate(`(() => { window.adding = ${addGreen}; return Date.now(); })()`);
  await setActive(A, false); await setActive(B, true);
  const stateRightAfter = await B.evaluate(() => gate.state());
  await B.waitForFunction(() => gate.editable(), null, {timeout: 15000});
  r.handover = {
    stateRightAfter,
    costumesWhenEditable: await B.evaluate(() => targetByKey('t1').getCostumes().map(c => c.name).join('|')),
    waitMs: (await B.evaluate(() => gate.log.find(l => l.what === 'editable' && l.at > 0 && l === gate.log.filter(x => x.what === 'editable').slice(-1)[0]).at)) - switchedAt,
    A: (await A.evaluate(() => gate.log.slice(-4))).map(l => l.what),
  };
  await A.evaluate(() => hub.setPutDelay(0));
  r.handover.B = await B.evaluate(() => ({log: gate.log, editing: keyOfEditing(), costumes: targetByKey('t1').getCostumes().map(c => c.name), received}));
  r.handover.Alog = await A.evaluate(() => gate.log);
  // B edits at once: the costume A added is there to rename.
  await B.evaluate(() => vm.renameCostume(1, 'green-from-B'));
  await B.waitForTimeout(300);
  r.after = {
    same: JSON.stringify(await A.evaluate(() => projectState())) === JSON.stringify(await B.evaluate(() => projectState())),
    costumes: await A.evaluate(() => targetByKey('t1').getCostumes().map(c => c.name).join('|')),
    unsent: {A: await A.evaluate(() => unsent), B: await B.evaluate(() => unsent)},
    hub: await A.evaluate(pid => hub.editState(pid), pid)
  };
  const before = await B.evaluate(() => projectState());
  await A.close(); await B.close();
  await new Promise(res => setTimeout(res, 500));
  const C = await open('egC');
  await C.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [assetProject(), {pid, opts: {...opts, assets: []}}]);
  await C.waitForTimeout(200);
  r.reopenedSame = JSON.stringify(await C.evaluate(() => projectState())) === JSON.stringify(before);
  await C.close();
  out.editGate = r;
});

// A tab and the windows it opened (the stage or the code in a separate window) take input as one unit.
await section('windowGroup', async () => {
  const pid = 'window-group';
  const opts = {workerUndo: true, assets: seeded};
  const A = await open('wgA'), B = await open('wgB');
  for (const p of [A, B]) await p.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [assetProject(), {pid, opts}]);
  await activate(A);
  const popup = ctx.waitForEvent('page');
  await A.evaluate(() => { window.child = window.open('child.html', 'stage', 'popup,width=400,height=300'); });
  const P = await popup; await P.waitForURL(/child\.html/); await P.waitForLoadState();
  await A.evaluate(() => gate.attachWindow(child));
  const r = out.windowGroup = {windows: await A.evaluate(() => gate.windows())};
  const stateOf = async () => ({A: await A.evaluate(() => gate.state()), B: await B.evaluate(() => gate.state())});
  const since = n => A.evaluate(n => gate.log.slice(n).map(l => l.what), n);
  const poke = async () => { await P.mouse.click(100, 100); await P.keyboard.press('a'); await P.waitForTimeout(50); return P.evaluate(() => seen.splice(0)); };
  await P.evaluate(() => { window.seen = []; for (const t of ['pointerdown', 'keydown']) document.addEventListener(t, () => seen.push(t)); });
  let n = await A.evaluate(() => gate.log.length);
  // The user clicks into the separate window: the tab's own document loses the focus and the window gets it.
  await setActive(A, false); await setActive(P, true); await A.waitForTimeout(200);
  r.focusInWindow = {...await stateOf(), log: await since(n), seen: await poke()};
  // A change made there (dragging a sprite on the stage calls postSpriteInfo on the tab's VM) is sent.
  await P.evaluate(() => opener.vm.postSpriteInfo({x: 12, y: 34})); await A.waitForTimeout(300);
  r.focusInWindow.Bsees = await B.evaluate(() => { const t = targetByKey('t1'); return [t.x, t.y].join(','); });
  r.focusInWindow.unsent = await A.evaluate(() => unsent.length);
  // Back to the tab: still no hand-over.
  n = await A.evaluate(() => gate.log.length);
  await setActive(P, false); await setActive(A, true); await A.waitForTimeout(200);
  r.backToTab = {...await stateOf(), log: await since(n)};
  // The user moves to tab B: the tab and its window lose the focus, B takes input, input in the window is stopped.
  await setActive(A, false); await setActive(B, true);
  await B.waitForFunction(() => gate.editable(), null, {timeout: 15000});
  r.toB = {...await stateOf(), seenInWindow: await poke()};
  // A click in A's separate window makes A's unit active again: A takes input once B has let go.
  await setActive(B, false); await setActive(P, true);
  await A.waitForFunction(() => gate.editable(), null, {timeout: 15000});
  r.windowAgain = await stateOf();
  // The window closes while it has the focus: no window of A has it, so A lets go.
  await P.close(); await A.waitForTimeout(400);
  r.windowClosed = {...await stateOf(), windows: await A.evaluate(() => gate.windows())};
  r.outsiders = (await A.evaluate(pid => hub.editState(pid), pid)).outsiders.length;
  r.same = JSON.stringify(await A.evaluate(() => projectState())) === JSON.stringify(await B.evaluate(() => projectState()));
  await A.close(); await B.close();
});

// The worker is replaced (as WebKit appeared to do): tabs find out by the heartbeat and connect again.
await section('workerRestart', async () => {
  const pid = 'restart';
  const opts = {workerUndo: true, assets: seeded};
  const A = await open('wrA'), B = await open('wrB');
  for (const p of [A, B]) await p.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [assetProject(), {pid, opts}]);
  const r = out.workerRestart = {};
  await activate(A);
  const same = async () => JSON.stringify(await A.evaluate(() => projectState())) === JSON.stringify(await B.evaluate(() => projectState()));
  const look = page => page.evaluate(() => { const t = targetByKey('t1'); return [t.getName(), t.x, t.y].join(','); });
  // After a change, wait until B shows what A shows (up to 3 s: the first change after a new worker
  // started can take longer, as the worker opens its storage).
  const settle = async () => { if (B.isClosed()) return A.waitForTimeout(250); for (const end = Date.now() + 3000; Date.now() < end && !(await same()); await A.waitForTimeout(50)); };
  const edit = async code => { await A.evaluate(code); await A.waitForTimeout(100); await settle(); };
  const reconnected = (page, n) => page.waitForFunction(n => link.reconnects.length > n, n, {timeout: 20000});
  const count = page => page.evaluate(() => link.reconnects.length);
  await edit(`vm.renameSprite(targetByKey('t1').id, 'One')`);
  // 1. The worker ends while nothing is on its way.
  const epoch0 = await A.evaluate(() => link.epoch());
  let t0 = Date.now();
  await A.evaluate(() => hub.crash('now'));
  await reconnected(A, 0); const msA = Date.now() - t0;
  await reconnected(B, 0); const msB = Date.now() - t0;
  r.quiet = {msA, msB, A: await A.evaluate(() => link.reconnects[0]), newWorker: (await A.evaluate(() => link.epoch())) !== epoch0,
    restored: await A.evaluate(pid => hub.openProject(pid, null).then(o => o.restored), pid)};
  await edit(`vm.postSpriteInfo({x: 30, y: 40})`);
  r.quiet.afterEdit = {same: await same(), B: await look(B)};
  await A.evaluate(() => requestUndo('t1')); await A.waitForTimeout(100); await settle();
  r.quiet.afterUndo = {same: await same(), B: await look(B)}; // the move is undone: One,0,0
  // 2. The worker ends while applying a change: before storing it, and after storing it but before answering.
  for (const mode of ['beforePersist', 'afterPersist']) {
    const [nA, nB] = [await count(A), await count(B)];
    const v0 = await A.evaluate(pid => hub.version(pid), pid);
    await A.evaluate(m => hub.crash(m), mode);
    await edit(`vm.renameSprite(targetByKey('t1').id, '${mode}')`);
    await reconnected(A, nA); await reconnected(B, nB);
    await A.waitForTimeout(500);
    r[mode] = {same: await same(), B: await look(B), applied: (await A.evaluate(pid => hub.version(pid), pid)) - v0,
      undoEntries: await A.evaluate(pid => hub.undoState(pid), pid)};
  }
  // 3. A tab that missed changes the worker has already folded into a snapshot loads the project again.
  const nB = await count(B), nA = await count(A);
  await B.evaluate(() => { link.beats.paused = true; });
  await A.evaluate(() => hub.crash('now'));
  await reconnected(A, nA);
  await edit(`vm.renameSprite(targetByKey('t1').id, 'Three')`);
  await edit(`vm.postSpriteInfo({x: 70, y: 0})`);
  await A.waitForTimeout(300);
  r.missed = {logAfterSnapshot: (await A.evaluate(pid => hub.undoState(pid), pid)).log};
  await B.evaluate(() => { link.beats.paused = false; });
  await reconnected(B, nB); await B.waitForTimeout(500);
  Object.assign(r.missed, {caughtUp: await B.evaluate(() => caughtUp.slice(-1)[0]), same: await same(), B: await look(B), gaps: await B.evaluate(() => gaps.length)});
  r.applyErrors = {A: await A.evaluate(() => window.applyErrors || []), B: await B.evaluate(() => window.applyErrors || [])};
  gateOut[pid] = await A.evaluate(pid => hub.editState(pid), pid);
  // 4. The new worker learns that a tab ended (the tab registered again, so the worker waits for its lock).
  // Poll from here: the answer comes from the worker asynchronously.
  const eventOf = async (type, tabId, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await A.waitForTimeout(20)) {
      const e = (await A.evaluate(() => hub.stats())).events.find(e => e.type === type && e.tabId === tabId);
      if (e) return e;
    }
    return null;
  };
  t0 = Date.now(); await B.close();
  const dead = await eventOf('tab-dead', 'wrB', 10000);
  r.closeAfterRestart = dead ? dead.at - t0 : 'not detected';
  r.closeAfterRestartVia = dead && dead.via;
  await A.waitForTimeout(300);
  const lockB = (await A.evaluate(() => hub.stats())).events.find(e => e.type === 'tab-signal' && e.via === 'lock' && e.tabId === 'wrB');
  r.closeAfterRestartLockMs = lockB ? lockB.at - t0 : 'no lock signal';
  // 5. The editing tab goes silent (its heartbeat stops): the worker stops counting it as the editor,
  //    and counts it again when it beats again.
  await A.evaluate(() => { link.beats.paused = true; });
  t0 = Date.now();
  const silentEvent = await eventOf('editor-silent', 'wrA', 10000);
  r.silentAfterMs = silentEvent && silentEvent.at - t0;
  await A.evaluate(() => { link.beats.paused = false; });
  await eventOf('editor-back', 'wrA', 5000);
  const ev = (await A.evaluate(() => hub.stats())).events;
  // 6. A tab whose heartbeat is silent too long is taken for gone; when it beats again it is told so,
  //    connects again and catches up.
  const D = await open('wrD');
  await D.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [assetProject(), {pid, opts}]);
  await A.evaluate(() => hub.setTabTimeout(2500));
  await D.evaluate(() => { link.beats.paused = true; });
  t0 = Date.now();
  const gone = await eventOf('tab-dead', 'wrD', 10000);
  r.silentTab = {droppedAfterMs: gone && gone.at - t0, via: gone && gone.via};
  await edit(`vm.renameSprite(targetByKey('t1').id, 'Four')`);
  const nD = await count(D);
  await D.evaluate(() => { link.beats.paused = false; });
  await reconnected(D, nD); await D.waitForTimeout(400);
  Object.assign(r.silentTab, {reason: await D.evaluate(() => link.reconnects.slice(-1)[0].reason), D: await look(D),
    same: JSON.stringify(await A.evaluate(() => projectState())) === JSON.stringify(await D.evaluate(() => projectState()))});
  await A.evaluate(() => hub.setTabTimeout(30000));
  await D.close();
  r.reconnects = (await A.evaluate(() => link.reconnects)).map(({reason, ms, newWorker}) => ({reason, ms, newWorker}));
  r.silence = {silent: ev.some(e => e.type === 'editor-silent' && e.tabId === 'wrA'), back: ev.some(e => e.type === 'editor-back' && e.tabId === 'wrA'),
    editor: (await A.evaluate(pid => hub.editState(pid), pid)).editor};
  await A.close();
});

// A project with a script: when the flag is clicked, go to 200,100, turn right 15, set score to 42,
// next costume.
const runProject = () => {
  const costume = (a, name) => ({name, assetId: a.id, md5ext: a.id + '.svg', dataFormat: 'svg', rotationCenterX: 5, rotationCenterY: 5});
  const b = (opcode, parent, next, extra = {}) => ({opcode, parent, next, inputs: {}, fields: {}, shadow: false, topLevel: !parent, ...extra});
  const blocks = {
    hat: b('event_whenflagclicked', null, 'go', {x: 0, y: 0}),
    go: b('motion_gotoxy', 'hat', 'turn', {inputs: {X: [1, [4, '200']], Y: [1, [4, '100']]}}),
    turn: b('motion_turnright', 'go', 'set', {inputs: {DEGREES: [1, 'turnNum']}}),
    turnNum: b('math_number', 'turn', null, {fields: {NUM: ['15', null]}, shadow: true, topLevel: false}),
    set: b('data_setvariableto', 'turn', 'cos', {inputs: {VALUE: [1, [10, '42']]}, fields: {VARIABLE: ['score', 'score']}}),
    cos: b('looks_nextcostume', 'set', null)
  };
  const t = (isStage, name, costumes, blocks, variables = {}, lists = {}) => ({isStage, name, variables, lists, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes, sounds: [], volume: 100, layerOrder: isStage ? 0 : 1, ...(isStage ? {tempo: 60, videoTransparency: 50, videoState: 'on', textToSpeechLanguage: null} : {visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'})});
  return JSON.stringify({targets: [t(true, 'Stage', [costume(seeded[1], 'backdrop1')], {}, {score: ['score', 0]}, {items: ['items', ['a']]}),
    t(false, 'Sprite1', [costume(seeded[0], 'c1'), costume(seeded[1], 'c2')], blocks, {speed: ['speed', 3]})], monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}});
};
const lookRun = page => page.evaluate(() => {
  const t = targetByKey('t1'), stage = targetByKey('t0');
  return {name: t.getName(), xy: [t.x, t.y, t.direction].join(','), costume: t.currentCostume,
    score: Object.values(stage.variables).find(v => v.name === 'score').value};
});

// The TurboWarp Plus way of running, in the editor's own VM (same VM): the run gets its own values, put
// back when it stops; the worker keeps the result of editing.
const scoreId = 'score';
const stored = (page, pid) => page.evaluate(pid => hub.openProject(pid, null).then(o => {
  const p = JSON.parse(o.json), t = p.targets[1];
  return {name: t.name, xy: [t.x, t.y, t.direction].join(','), costume: t.currentCostume, score: p.targets[0].variables.score[1]};
}), pid);
const goX = page => page.evaluate(() => { const b = targetByKey('t1').blocks; const v = b.getBlock(b.getBlock('go').inputs.X.shadow); return {id: v.id, value: v.fields.NUM.value}; });
await section('playback', async () => {
  const pid = 'playback';
  const opts = {workerUndo: true, assets: seeded};
  const A = await open('pbA'), B = await open('pbB');
  for (const p of [A, B]) await p.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [runProject(), {pid, opts}]);
  await activate(A);
  const r = out.playback = {};
  r.mode = {set: await A.evaluate(() => setRunMode('plus'))};
  await B.waitForFunction(() => runMode() === 'plus', null, {timeout: 5000}).catch(() => {});
  r.mode.B = await B.evaluate(() => runMode());
  const look = async page => ({...await lookRun(page), running: await page.evaluate(() => session.active())});
  // Dragging on the stage, as the GUI does it: start, move (forced: a dragged sprite ignores other moves), stop.
  const drag = (page, x, y) => page.evaluate(([x, y]) => { const id = targetByKey('t1').id; vm.startDrag(id); vm.postSpriteInfo({x, y, force: true}); vm.stopDrag(id); }, [x, y]);
  // The sprite info fields and a variable's slider.
  const info = (page, data) => page.evaluate(data => vm.postSpriteInfo(data), data);
  const slider = (page, v) => page.evaluate(([id, v]) => vm.setVariableValue(targetByKey('t0').id, id, v), [scoreId, v]);
  // 1. A runs.
  await A.evaluate(() => { vm.start(); vm.greenFlag(); }); await A.waitForTimeout(500);
  r.ran = {A: await look(A), B: await look(B)};
  // 2. While the run is on, the sprite can be dragged only once the project made it draggable (as in the
  // player), and the drag is the run's only. The info fields and the slider are read-only.
  await drag(A, 1, 2);
  r.notDraggable = await look(A);
  await A.evaluate(() => targetByKey('t1').setDraggable(true)); // as "set drag mode [draggable]" does
  await drag(A, 5, 6);
  r.infoWhileRunning = await info(A, {direction: 0});
  r.sliderWhileRunning = await slider(A, 7);
  await A.waitForTimeout(400);
  r.runOnly = {A: await look(A), B: await look(B), stored: await stored(A, pid), refused: await A.evaluate(() => refused())};
  // 3. An edit while the run is on is an edit: the name is stored, the values the run changed are not.
  await A.evaluate(() => vm.renameSprite(targetByKey('t1').id, 'Runner')); await A.waitForTimeout(600);
  r.renamed = {A: await look(A), B: await look(B), stored: await stored(A, pid)};
  // 4. B is not running: dragging, the info fields and the slider do nothing. Its block edit reaches A's run.
  await activate(B);
  await drag(B, 50, 60); await info(B, {x: 50, y: 60}); await slider(B, 5);
  await B.evaluate(() => { const v = targetByKey('t1').blocks.getBlock('go').inputs.X.shadow; ws.getBlockById(v).setFieldValue('120', 'NUM'); });
  await B.waitForTimeout(600);
  r.editedWhileRunning = {A: await look(A), B: await look(B), stored: await stored(B, pid), goX: {A: await goX(A), B: await goX(B)}, refused: await B.evaluate(() => refused())};
  // 5. A stops: the run's values go, the edited ones come back.
  await A.evaluate(() => vm.stopAll()); await A.waitForTimeout(200);
  r.stopped = {A: await look(A), B: await look(B)};
  // 6. A runs again: from the edited values, with the edited block.
  await A.evaluate(() => vm.greenFlag()); await A.waitForTimeout(500);
  r.again = await look(A);
  await A.evaluate(() => vm.stopAll()); await A.waitForTimeout(200);
  // 8. A tab opened later gets the edited project.
  const C = await open('pbC');
  await C.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [runProject(), {pid, opts: {...opts, assets: []}}]);
  await C.waitForTimeout(300);
  r.C = {...await look(C), sameBlocks: JSON.stringify(await C.evaluate(() => vmBlocks('t1'))) === JSON.stringify(await A.evaluate(() => vmBlocks('t1'))), goX: await goX(C)};
  r.applyErrors = [...await A.evaluate(() => window.applyErrors || []), ...await B.evaluate(() => window.applyErrors || []), ...await C.evaluate(() => window.applyErrors || [])];
  await A.close(); await B.close(); await C.close();
});

// A run window: a page of its own (opened without an opener), with its own VM. It takes the edits and
// sends none; its runs do not change the editor's VM.
await section('runWindow', async () => {
  const pid = 'runwindow';
  const opts = {workerUndo: true, assets: seeded};
  const A = await open('rwA'), R = await open('rwR');
  await A.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [runProject(), {pid, opts}]);
  await activate(A);
  await A.evaluate(() => setRunMode('plus'));
  await R.evaluate(([j, o]) => setup(o.pid, null, 'replay', {...o.opts, runner: true, assets: []}), [runProject(), {pid, opts}]);
  const r = out.runWindow = {};
  const look = async page => ({...await lookRun(page), running: await page.evaluate(() => session.active())});
  // 1. R runs; A's VM does not move.
  await R.evaluate(() => { vm.start(); vm.greenFlag(); }); await R.waitForTimeout(500);
  r.ran = {R: await look(R), A: await look(A), gateA: await A.evaluate(() => gate.state())};
  // 2. A edits a block while R runs: R takes it now (the values a run starts from are not edited here).
  await A.evaluate(() => ws.getBlockById('turnNum').setFieldValue('90', 'NUM'));
  await A.waitForTimeout(600);
  r.edited = {R: await look(R), A: await look(A), turnR: await R.evaluate(() => targetByKey('t1').blocks.getBlock('turnNum').fields.NUM.value)};
  // 3. The green flag again: a new run from the starting values, with the edited block.
  await R.evaluate(() => vm.greenFlag()); await R.waitForTimeout(500);
  r.again = {R: await look(R), A: await look(A)};
  // 4. Dragging in R while it runs is the run's; R sends nothing. Stopped, R does not drag.
  const unsentBefore = await R.evaluate(() => unsent.length);
  await R.evaluate(() => targetByKey('t1').setDraggable(true)); // as "set drag mode [draggable]" does
  await R.evaluate(() => { const id = targetByKey('t1').id; vm.startDrag(id); vm.postSpriteInfo({x: -30, y: -40, force: true}); vm.stopDrag(id); });
  await R.waitForTimeout(400);
  r.dragInRunner = {R: await look(R), A: await look(A), stored: await stored(A, pid), unsent: await R.evaluate(() => unsent.length) - unsentBefore};
  await R.evaluate(() => vm.stopAll());
  r.dragInRunner.afterStop = await look(R);
  await R.evaluate(() => { const id = targetByKey('t1').id; vm.startDrag(id); vm.postSpriteInfo({x: 70, y: 80, force: true}); vm.stopDrag(id); });
  r.dragInRunner.stopped = {R: await look(R), refused: await R.evaluate(() => refused())};
  r.outsiders = (await A.evaluate(pid => hub.editState(pid), pid)).outsiders.length;
  // 5. Does a busy page stop the other? The browser decides where a page without an opener runs.
  await R.evaluate(() => { setTimeout(() => { const e = Date.now() + 1500; while (Date.now() < e); }, 50); });
  r.otherPageMaxGapMs = await A.evaluate(() => new Promise(done => {
    const t0 = performance.now(); let last = t0, max = 0;
    const i = setInterval(() => { const n = performance.now(); max = Math.max(max, n - last); last = n; if (n - t0 > 1200) { clearInterval(i); done(Math.round(max)); } }, 20);
  }));
  r.applyErrors = [...await A.evaluate(() => window.applyErrors || []), ...await R.evaluate(() => window.applyErrors || [])];
  await A.close(); await R.close();
});

// The way of running is a project setting. Scratch's way is the default: a run's values stay in the tab
// that ran (they are not sent), and dragging or the slider is an edit even while running.
await section('runMode', async () => {
  const pid = 'runmode';
  const opts = {workerUndo: true, assets: seeded};
  const A = await open('rmA'), B = await open('rmB');
  for (const p of [A, B]) await p.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [runProject(), {pid, opts}]);
  await activate(A);
  const r = out.runMode = {};
  const look = async page => ({...await lookRun(page), running: await page.evaluate(() => session.active()), mode: await page.evaluate(() => runMode())});
  const storedMode = () => A.evaluate(pid => hub.openProject(pid, null).then(o => { const m = JSON.parse(o.json).meta; return (m && m['turbowarp-plus'] && m['turbowarp-plus'].runMode) || null; }), pid);
  r.initial = {A: await look(A), B: await look(B)};
  // Scratch's way: run, then drag and move the slider while running.
  await A.evaluate(() => { vm.start(); vm.greenFlag(); }); await A.waitForTimeout(500);
  await A.evaluate(id => { vm.postSpriteInfo({x: 50, y: 60}); vm.setVariableValue(targetByKey('t0').id, id, 7); }, scoreId);
  await A.waitForTimeout(600);
  r.scratch = {A: await look(A), B: await look(B), stored: await stored(A, pid)};
  await A.evaluate(() => vm.stopAll()); await A.waitForTimeout(200);
  r.scratch.afterStop = await look(A);
  // To the TurboWarp Plus way: every tab follows, and A shows the edited values again.
  r.toPlus = {set: await A.evaluate(() => setRunMode('plus'))};
  await A.waitForTimeout(600);
  Object.assign(r.toPlus, {A: await look(A), B: await look(B), stored: await storedMode()});
  r.toPlus.dragStopped = await A.evaluate(() => { const id = targetByKey('t1').id; vm.startDrag(id); const ok = vm.postSpriteInfo({x: 1, y: 2, force: true}); vm.stopDrag(id); return ok; });
  await A.evaluate(() => vm.greenFlag()); await A.waitForTimeout(500);
  r.toPlus.run = await look(A);
  await A.evaluate(() => vm.stopAll()); await A.waitForTimeout(200);
  r.toPlus.afterStop = await look(A);
  // Undo brings Scratch's way back; redo the plus way, which a tab opened later gets.
  await A.evaluate(() => requestUndo('__project__')); await A.waitForTimeout(600);
  r.undone = {A: (await look(A)).mode, B: (await look(B)).mode, stored: await storedMode()};
  await A.evaluate(() => requestUndo('__project__', true)); await A.waitForTimeout(600);
  const C = await open('rmC');
  await C.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [runProject(), {pid, opts: {...opts, assets: []}}]);
  r.redone = {A: (await look(A)).mode, B: (await look(B)).mode, C: await look(C)};
  // A tab that may not edit cannot change it.
  r.notEditable = await B.evaluate(() => setRunMode('scratch'));
  r.applyErrors = [...await A.evaluate(() => window.applyErrors || []), ...await B.evaluate(() => window.applyErrors || []), ...await C.evaluate(() => window.applyErrors || [])];
  await A.close(); await B.close(); await C.close();
});

// The actors' state as YAML, checked against its JSON Schema: written out from a run in one tab and read
// into a run window, which then has the same state.
const actorDir = new URL('./actor-state/', import.meta.url).pathname;
await section('actorState', async () => {
  const pid = 'actorstate';
  const opts = {workerUndo: true, assets: seeded};
  const A = await open('asA'), R = await open('asR');
  await A.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [runProject(), {pid, opts}]);
  await activate(A);
  await A.evaluate(() => setRunMode('plus'));
  await R.evaluate(([j, o]) => setup(o.pid, null, 'replay', {...o.opts, runner: true, assets: []}), [runProject(), {pid, opts}]);
  const r = out.actorState = {};
  const parse = (page, text, schema = 'state') => page.evaluate(([text, schema]) => { const p = actorState.parse(text, {schema}); return p.errors ? p.errors.map(e => e.where + ' ' + e.message) : 'ok'; }, [text, schema]);
  // 1. The schema: the example is valid; mistakes are found, with where they are.
  const example = fs.readFileSync(actorDir + 'start.example.yaml', 'utf8');
  const head = 'kind: actor-state\nversion: 1\n';
  r.schema = {
    example: await parse(A, example, 'start'),
    exampleGeneral: await parse(A, example),
    wrongKind: await parse(A, 'kind: scene\nversion: 1\n'),
    wrongType: await parse(A, head + 'sprites:\n  Sprite1:\n    x: left\n'),
    unknownKey: await parse(A, head + 'sprites:\n  Sprite1:\n    speed: 3\n'),
    clonesInStart: await parse(A, head + 'sprites:\n  Sprite1:\n    clones: [{x: 1}]\n', 'start'),
    clonesInGeneral: await parse(A, head + 'sprites:\n  Sprite1:\n    clones: [{x: 1}]\n'),
    badStyle: await parse(A, head + 'sprites:\n  Sprite1:\n    rotationStyle: spin\n'),
    badYaml: await parse(A, head + 'sprites: [\n')
  };
  // 2. A runs; its state changes as a run would change it, and gets a clone.
  await A.evaluate(() => { vm.start(); vm.greenFlag(); }); await A.waitForTimeout(500);
  await A.evaluate(() => {
    const t = targetByKey('t1'), stage = targetByKey('t0');
    Object.values(t.variables).find(v => v.name === 'speed').value = 9;
    Object.values(stage.variables).find(v => v.name === 'items').value.push('b', 2);
    const c = t.makeClone(); vm.runtime.addTarget(c); c.setXY(-10, -20); c.setCostume(0);
    Object.values(c.variables).find(v => v.name === 'speed').value = 1;
  });
  r.written = await A.evaluate(() => writeActorState({name: 'after a run'}));
  // Only some of it: no stage, one sprite, no clones.
  r.part = await A.evaluate(() => actorState.write(vm, {stage: false, sprites: ['Sprite1'], clones: false}));
  r.writtenValid = await parse(A, r.written);
  // 3. R reads it in: R's state is then the same (written out again, the text is the same).
  r.read = await R.evaluate(text => readActorState(text), r.written);
  r.R = {text: await R.evaluate(() => writeActorState({name: 'after a run'})), running: await R.evaluate(() => session.active()),
    cloneHats: await R.evaluate(() => vm.runtime.threads.filter(th => th.topBlock && th.target && !th.target.isOriginal).length)};
  r.same = r.R.text === r.written;
  // 4. Unknown names: nothing changes.
  const before = await R.evaluate(() => writeActorState());
  r.unknown = await R.evaluate(text => readActorState(text).errors.map(e => e.where + ' ' + e.message),
    'kind: actor-state\nversion: 1\nstage:\n  variables:\n    nope: 1\nsprites:\n  Sprite1:\n    x: 5\n    costume: zzz\n  Ghost:\n    x: 1\n');
  r.unchanged = (await R.evaluate(() => writeActorState())) === before;
  // 5. R stops: the values from before the state was read in come back, and the clones go.
  await R.evaluate(() => vm.stopAll());
  r.stopped = {...await lookRun(R), clones: await R.evaluate(() => vm.runtime.targets.filter(t => !t.isOriginal).length)};
  // 6. Reading a state is a run's: in Scratch's way it is refused.
  await A.evaluate(() => vm.stopAll());
  await A.evaluate(() => setRunMode('scratch')); await A.waitForTimeout(300);
  r.scratchWay = await A.evaluate(text => readActorState(text).errors.length, example);
  r.applyErrors = [...await A.evaluate(() => window.applyErrors || []), ...await R.evaluate(() => window.applyErrors || [])];
  fs.writeFileSync(new URL('./actor-state/snapshot.written.yaml', import.meta.url).pathname, r.written);
  await A.close(); await R.close();
});

// A picture-story app in its own code: when the flag is clicked, if the project keeps a state "start",
// read it (the actor-state blocks).
const storyProject = () => {
  const p = JSON.parse(runProject());
  const b = (opcode, parent, next, extra = {}) => ({opcode, parent, next, inputs: {}, fields: {}, shadow: false, topLevel: !parent, ...extra});
  p.targets[1].blocks = {
    hat: b('event_whenflagclicked', null, 'iff', {x: 0, y: 0}),
    iff: b('control_if', 'hat', null, {inputs: {CONDITION: [2, 'has'], SUBSTACK: [2, 'readStart']}}),
    has: b('actorstate_hasDocument', 'iff', null, {inputs: {NAME: [1, [10, 'start']]}}),
    readStart: b('actorstate_readDocument', 'iff', null, {inputs: {NAME: [1, [10, 'start']]}})
  };
  p.extensions = ['actorstate'];
  return JSON.stringify(p);
};
await section('stateBlocks', async () => {
  const pid = 'stateblocks';
  const opts = {workerUndo: true, assets: seeded};
  const A = await open('sbA'), B = await open('sbB');
  for (const p of [A, B]) await p.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [storyProject(), {pid, opts}]);
  await activate(A);
  await A.evaluate(() => setRunMode('plus'));
  const r = out.stateBlocks = {};
  const look = async page => ({...await lookRun(page), running: await page.evaluate(() => session.active())});
  const start = 'kind: actor-state\nversion: 1\nstage:\n  variables:\n    score: 5\nsprites:\n  Sprite1:\n    x: 50\n    y: 60\n    costume: c2\n';
  // 1. No state "start" yet: the flag does nothing.
  await A.evaluate(() => { vm.start(); vm.greenFlag(); }); await A.waitForTimeout(400);
  r.noState = await look(A);
  await A.evaluate(() => vm.stopAll());
  // 2. A keeps a state "start" in the project (an edit; checked against the schema). B gets it.
  r.invalid = await A.evaluate(() => setStateDocument('start', 'kind: actor-state\nversion: 1\nsprites:\n  Sprite1:\n    x: far\n').errors.length);
  r.set = await A.evaluate(text => setStateDocument('start', text).errors.length, start);
  await A.waitForTimeout(500);
  r.B = await B.evaluate(() => Object.keys(stateDocuments()));
  // 3. The flag: the script reads it.
  await A.evaluate(() => vm.greenFlag()); await A.waitForTimeout(400);
  r.ran = {A: await look(A), ok: await A.evaluate(() => stateBlocks.last.ok)};
  // 4. An explicit write-out: the layout a run shows becomes a named state (an edit).
  await A.evaluate(() => { const t = targetByKey('t1'); t.setXY(70, 80); });
  r.exported = await A.evaluate(() => exportStateDocument('page2', {stage: false, sprites: ['Sprite1'], clones: false}).errors.length);
  await A.waitForTimeout(500);
  r.page2 = await B.evaluate(() => stateDocuments().page2 || null);
  // 5. Stop: back to the project's values.
  await A.evaluate(() => vm.stopAll()); await A.waitForTimeout(200);
  r.stopped = await look(A);
  // 6. The blocks themselves: text in and out, a failed read and why, a state not kept.
  r.blocks = await A.evaluate(() => {
    const ext = vm.extensionManager._loadedExtensions.has('actorstate');
    const call = (opcode, args = {}) => vm.runtime._primitives['actorstate_' + opcode](args, {target: targetByKey('t1'), thread: null});
    vm.greenFlag(); // a run, so what is read in is the run's
    const text = call('stateText', {SCOPE: 'this sprite'});
    const stageText = call('stateText', {SCOPE: 'stage'});
    const bad = call('readText', {TEXT: 'kind: actor-state\nversion: 1\nsprites:\n  Ghost:\n    x: 1\n'});
    const why = call('lastReadError');
    const okAfterBad = call('lastReadOk');
    const missing = call('readDocument', {NAME: 'nope'});
    const has = [call('hasDocument', {NAME: 'start'}), call('hasDocument', {NAME: 'nope'})];
    const good = call('readText', {TEXT: text.replace(/\n    x: [-\d.]+\n/, '\n    x: 11\n')});
    const x = targetByKey('t1').x;
    vm.stopAll();
    return {ext, thisSprite: /Sprite1/.test(text) && !/stage:/.test(text), stageOnly: /stage:/.test(stageText) && /sprites: \{\}/.test(stageText),
      bad, why, okAfterBad, missing, has, good, x, okAfterGood: call('lastReadOk')};
  });
  // 7. Undo the write-out: the state "page2" goes from every tab.
  await A.evaluate(() => requestUndo('__project__')); await A.waitForTimeout(500);
  r.undone = {A: await A.evaluate(() => Object.keys(stateDocuments())), B: await B.evaluate(() => Object.keys(stateDocuments()))};
  // 8. In a run window, the same script reads the same state.
  const R = await open('sbR');
  await R.evaluate(([j, o]) => setup(o.pid, null, 'replay', {...o.opts, runner: true, assets: []}), [storyProject(), {pid, opts}]);
  await R.evaluate(() => { vm.start(); vm.greenFlag(); }); await R.waitForTimeout(400);
  r.R = await look(R);
  // 9. In Scratch's way the blocks work too, and what they read stays after the stop.
  await A.evaluate(() => setRunMode('scratch')); await A.waitForTimeout(300);
  await A.evaluate(() => vm.greenFlag()); await A.waitForTimeout(400);
  await A.evaluate(() => vm.stopAll());
  r.scratchWay = await look(A);
  r.applyErrors = [...await A.evaluate(() => window.applyErrors || []), ...await B.evaluate(() => window.applyErrors || []), ...await R.evaluate(() => window.applyErrors || [])];
  await A.close(); await B.close(); await R.close();
});

// The Plus Editor's breakpoints (workbench, pinned) in a tab that pauses, while another tab edits.
// The debugger add-on's pause is stood in for: it sets the thread waiting until Continue.
await section('debugger', async () => {
  const pid = 'debugger';
  const opts = {workerUndo: true, assets: seeded};
  const A = await open('dbA'), B = await open('dbB');
  for (const p of [A, B]) await p.evaluate(([j, o]) => setup(o.pid, j, 'replay', o.opts), [runProject(), {pid, opts}]);
  const r = out.debugger = {};
  await A.evaluate(() => {
    window.paused = [];
    vm.runtime.addAddonBlock({procedureCode: 'sa-pause', hidden: true, arguments: [], callback: (args, util) => { util.thread.status = 1; paused.push(util.thread); }});
    window.resume = () => { for (const t of paused.splice(0)) t.status = 0; };
    window.bp = debuggerBreakpoints.getBreakpoints(vm);
    bp.set(targetByKey('t1').blocks, 'turn', true);
    window.runErrors = [];
    vm.runtime.on('RUNTIME_ERROR', e => runErrors.push(String(e)));
  });
  const state = () => A.evaluate(() => {
    const t = targetByKey('t1'), blocks = t.blocks;
    return {paused: paused.length, at: paused[0] ? paused[0].peekStack() : null, dir: t.direction, costume: t.currentCostume,
      score: Object.values(targetByKey('t0').variables).find(v => v.name === 'score').value,
      marks: bp.ids(blocks), marked: bp.has(blocks, 'turn'), threads: vm.runtime.threads.length};
  });
  const sameBlocks = async () => JSON.stringify(await A.evaluate(() => vmBlocks('t1'))) === JSON.stringify(await B.evaluate(() => vmBlocks('t1')));
  const settle = async () => { await A.waitForTimeout(100); for (const end = Date.now() + 3000; Date.now() < end && !(await sameBlocks()); await A.waitForTimeout(50)); };
  r.canPause = await A.evaluate(() => bp.canPause());
  // B is the tab being edited in; A runs and pauses at the marked block.
  await activate(B);
  await A.evaluate(() => { vm.start(); vm.greenFlag(); }); await A.waitForTimeout(400);
  r.pausedFirst = await state();
  // 1. B changes the paused block's input (turn 15 -> 90). Continue runs the block from its start.
  await B.evaluate(() => ws.getBlockById('turnNum').setFieldValue('90', 'NUM')); await settle();
  r.changeWhilePaused = {sameBlocks: await sameBlocks()};
  await A.evaluate(() => resume()); await A.waitForTimeout(400);
  r.changeWhilePaused.afterContinue = await state();
  // 2. A pauses there again; B deletes the marked block (the script closes the gap).
  await A.evaluate(() => vm.greenFlag()); await A.waitForTimeout(400);
  r.pausedAgain = await state();
  await B.evaluate(() => { Blockly.Events.setGroup('del'); try { ws.getBlockById('turn').dispose(true); } finally { Blockly.Events.setGroup(false); } });
  await settle();
  r.deleteWhilePaused = {sameBlocks: await sameBlocks(), state: await state()};
  await A.evaluate(() => resume()); await A.waitForTimeout(400);
  r.deleteWhilePaused.afterContinue = await state();
  // 3. B undoes the delete: the block comes back with the same id, and the mark applies again.
  await B.evaluate(() => requestUndo('t1')); await settle();
  r.undone = {sameBlocks: await sameBlocks(), state: await state()};
  await A.evaluate(() => vm.greenFlag()); await A.waitForTimeout(400);
  r.undone.run = await state();
  await A.evaluate(() => resume()); await A.waitForTimeout(400);
  r.undone.afterContinue = await state();
  r.runErrors = await A.evaluate(() => runErrors);
  r.applyErrors = [...await A.evaluate(() => window.applyErrors || []), ...await B.evaluate(() => window.applyErrors || [])];
  await A.evaluate(() => vm.stop());
  await A.close(); await B.close();
});

// Cost on the receiving side with a large target: one field change.
for (const mode of ['replay', 'rebuild']) await section('apply3000_' + mode, async () => {
  const pid = 'big-' + mode;
  const A = await open('bA-' + mode), B = await open('bB-' + mode);
  const j = project(3000);
  await A.evaluate(([j, m]) => setup(m.pid, j, m.mode), [j, {pid, mode}]);
  await B.evaluate(([j, m]) => setup(m.pid, j, m.mode), [j, {pid, mode}]);
  await activate(A);
  for (let i = 0; i < 5; i++) {
    await A.evaluate(i => { const b = ws.getBlockById('b0'); const sh = b.getInput('MESSAGE').connection.targetBlock(); sh.setFieldValue('v' + i, 'TEXT'); }, i);
    await A.waitForTimeout(20); await A.evaluate(() => flushNow());
    await waitRecv(B, i + 1).catch(async e => { throw new Error(`edit ${i}: B received ${await B.evaluate(() => received.length)}, A sent ${await A.evaluate(() => hub.stats().then(() => 'ok'))}: ${e.message.split('\n')[0]}`); });
  }
  out['apply3000_' + mode] = stats(await B.evaluate(() => timings));
  gateOut[pid] = await A.evaluate(pid => hub.editState(pid), pid);
  await A.close(); await B.close();
});

// Tab liveness through Web Locks, and storage reachable from the SharedWorker.
out.closeAtEnd = await measureClose('end');
const W = await open('W');
const C = await open('C');
out.closeEpochs = {W: await W.evaluate(() => link.epoch()), C: await C.evaluate(() => link.epoch())};
let t0 = Date.now(); await C.close();
await W.waitForFunction(() => hub.stats().then(s => s.events.some(e => e.type === 'tab-dead' && e.tabId === 'C')), null, {polling: 10, timeout: 10000}).catch(() => {});
let ev = (await W.evaluate(() => hub.stats())).events.find(e => e.type === 'tab-dead' && e.tabId === 'C');
out.closeDetectMs = ev ? ev.at - t0 : 'not detected';
out.closeDetectVia = ev && ev.via;
// WebKit sometimes ended the worker together with the closed tab: the other tab then connected to a new
// worker, which never knew the closed tab. Nothing is left to clean up then.
out.closeWorkerReplaced = (await W.evaluate(() => link.epoch())) !== out.closeEpochs.W &&
  !(await W.evaluate(() => hub.stats())).events.some(e => e.type === 'register' && e.tabId === 'C');
await W.waitForTimeout(300);
const lockSignal = (await W.evaluate(() => hub.stats())).events.find(e => e.type === 'tab-signal' && e.via === 'lock' && e.tabId === 'C');
out.closeLockMs = lockSignal ? lockSignal.at - t0 : 'no lock signal';
if (browserName === 'chromium') {
  // Renderer crash, measured in a fresh context so earlier pages do not share the renderer.
  const results = [];
  for (let i = 0; i < 3; i++) {
    const c2 = await browser.newContext();
    const openIn = async id => { const p = await c2.newPage(); await p.goto(`${base}/tab.html?tab=${id}`); await p.evaluate(() => ready); return p; };
    const W2 = await openIn('W2'), E = await openIn('E' + i);
    let crashed = false; E.on('crash', () => { crashed = true; });
    const t1 = Date.now(); await E.goto('chrome://crash').catch(() => {});
    await W2.waitForFunction(id => hub.stats().then(s => s.events.some(e => e.type === 'tab-dead' && e.tabId === id)), 'E' + i, {polling: 10, timeout: 10000}).catch(() => {});
    const e2 = (await W2.evaluate(() => hub.stats())).events.find(e => e.type === 'tab-dead' && e.tabId === 'E' + i);
    results.push({crashed, detectMs: e2 ? e2.at - t1 : null, via: e2 && e2.via});
    await c2.close();
  }
  out.crash = results;
}
out.storageInSharedWorker = await W.evaluate(() => hub.storageBench(1 << 20));
out.storageInPage = await W.evaluate(() => storageBench(1 << 20));
out.pageErrors = errors;
out.gate = gateOut;
console.log(JSON.stringify(out, null, 1));
await browser.close(); server.close();
// The adopted approach (replay) must hold; rebuild is measured for comparison only.
const r = out.replay || {};
const failures = [
  !r.vmEqual && 'replay: VMs differ', !r.workspaceMatchesVM_B && 'replay: workspace differs from VM',
  r.echoesBackToA !== 0 && 'replay: echoes',
  ...(() => { const u = out.workerUndo; if (!u) return ['worker undo: ' + out.workerUndoError];
    const ok = u.undo1_fromB.A.say === 'hat' && u.undo2_fromB.A.hat === u.hatBeforeMove && u.undo3_fromA.A.txt === 'hi' && u.redo_fromB.A.txt === 'hello' &&
      [u.undo1_fromB, u.undo2_fromB, u.undo3_fromA, u.redo_fromB].every(x => x.vmEqual && x.stageBlock) &&
      u.reopened.vmSame && u.reopened.txt === 'again' && u.reopened.afterUndo.txt === 'hello' && u.reopened.afterUndo.vmTxt === 'hello' &&
      u.localUndoStacks.A.undo === 0 && u.localUndoStacks.B.undo === 0;
    return ok ? [] : ['worker undo: unexpected result']; })(),
  ...(() => { const n = out.nonBlockUndo; if (!n) return ['non-block undo: ' + out.nonBlockUndoError];
    const bad = Object.entries(n.steps).filter(([, v]) => !v.same || v.expected === false).map(([k]) => k);
    const a = n.reopened.afterUndo || {};
    if (!(a.name === 'Hero' && a.xy === '50,-20,45' && a.costumes === 'c2-renamed' && a.vars === '')) bad.push('reopened');
    return bad.length || !n.reopened.same || n.applyErrors.A.length || n.applyErrors.B.length ? ['non-block undo: differs at ' + bad.join(', ')] : []; })(), r.offscreenEditVisibleAfterSwitch !== 'offscreen' && 'replay: off-screen edit lost',
  ...(() => { const g = out.editGate; if (!g) return ['edit gate: ' + out.editGateError];
    const ok = g.initial.A === 'idle' && g.initial.B === 'idle' && g.inactive.seen.length === 0 && g.inactive.blocked > 0 &&
      g.active.seen.length >= 3 && g.handover.costumesWhenEditable === 'c1|green' && g.after.same &&
      g.after.costumes === 'c1|green-from-B' && g.after.hub.outsiders.length === 0 && g.reopenedSame;
    return ok ? [] : ['edit gate: unexpected result']; })(),
  ...Object.entries(out.gate).filter(([, g]) => g.outsiders.length).map(([k]) => 'edit gate: change from a tab without the right to edit in ' + k),
  ...(() => { const w = out.workerRestart; if (!w || out.workerRestartError) return ['worker restart: ' + out.workerRestartError];
    const ok = w.quiet && w.quiet.newWorker && w.quiet.restored && w.quiet.afterEdit.same && w.quiet.afterEdit.B === 'One,30,40' &&
      w.quiet.afterUndo.same && w.quiet.afterUndo.B === 'One,0,0' &&
      ['beforePersist', 'afterPersist'].every(m => w[m].same && w[m].B === m + ',0,0' && w[m].applied === 1) &&
      w.missed.same && w.missed.B === 'Three,70,0' && w.missed.caughtUp && w.missed.caughtUp.how === 'reload' &&
      !w.applyErrors.A.length && !w.applyErrors.B.length && typeof w.closeAfterRestart === 'number' &&
      w.silence.silent && w.silence.back && w.silence.editor === 'wrA' &&
      w.silentTab.via === 'silence' && w.silentTab.reason === 'forgotten' && w.silentTab.same && w.silentTab.D.startsWith('Four,');
    return ok ? [] : ['worker restart: unexpected result']; })(),
  ...(() => { const g = out.windowGroup; if (!g || out.windowGroupError) return ['window group: ' + out.windowGroupError];
    const f = g.focusInWindow;
    const ok = g.windows === 2 && f.A === 'editable' && f.B === 'idle' && !f.log.includes('stop input') && f.seen.length >= 2 &&
      f.Bsees === '12,34' && f.unsent === 0 && g.backToTab.A === 'editable' && !g.backToTab.log.includes('stop input') &&
      g.toB.A === 'idle' && g.toB.B === 'editable' && g.toB.seenInWindow.length === 0 &&
      g.windowAgain.A === 'editable' && g.windowAgain.B === 'idle' &&
      g.windowClosed.A === 'idle' && g.windowClosed.windows === 1 && g.outsiders === 0 && g.same;
    return ok ? [] : ['window group: unexpected result']; })(),
  ...(() => { const p = out.playback; if (!p || out.playbackError) return ['playback: ' + out.playbackError];
    const at = (x, xy, costume, score, running) => x.xy === xy && x.costume === costume && x.score === score && x.running === running;
    const st = (x, name, xy, costume, score) => x.name === name && x.xy === xy && x.costume === costume && x.score === score;
    const bad = Object.entries({
      mode: p.mode.set === true && p.mode.B === 'plus',
      ran: at(p.ran.A, '200,100,105', 1, 42, true) && at(p.ran.B, '0,0,90', 0, 0, false),
      runOnly: at(p.runOnly.A, '5,6,105', 1, 42, true) && at(p.runOnly.B, '0,0,90', 0, 0, false) && st(p.runOnly.stored, 'Sprite1', '0,0,90', 0, 0) &&
        p.infoWhileRunning === false && p.sliderWhileRunning === false && p.runOnly.refused.join() === 'postSpriteInfo,postSpriteInfo,setVariableValue' &&
        at(p.notDraggable, '200,100,105', 1, 42, true),
      renamed: p.renamed.B.name === 'Runner' && at(p.renamed.A, '5,6,105', 1, 42, true) && st(p.renamed.stored, 'Runner', '0,0,90', 0, 0),
      editedWhileRunning: at(p.editedWhileRunning.A, '5,6,105', 1, 42, true) && at(p.editedWhileRunning.B, '0,0,90', 0, 0, false) &&
        st(p.editedWhileRunning.stored, 'Runner', '0,0,90', 0, 0) && p.editedWhileRunning.refused.length === 3 &&
        p.editedWhileRunning.goX.A.value === '120' && p.editedWhileRunning.goX.A.id === p.editedWhileRunning.goX.B.id,
      stopped: at(p.stopped.A, '0,0,90', 0, 0, false) && at(p.stopped.B, '0,0,90', 0, 0, false),
      again: at(p.again, '120,100,105', 1, 42, true),
      C: at(p.C, '0,0,90', 0, 0, false) && p.C.sameBlocks && p.C.goX.value === '120',
      errors: !p.applyErrors.length
    }).filter(([, ok]) => !ok).map(([k]) => k);
    return bad.length ? ['playback: unexpected at ' + bad.join(', ')] : []; })(),
  ...(() => { const m = out.runMode; if (!m || out.runModeError) return ['run mode: ' + out.runModeError];
    const at = (x, xy, costume, score, running, mode) => x.xy === xy && x.costume === costume && x.score === score && x.running === running && x.mode === mode;
    const bad = Object.entries({
      initial: at(m.initial.A, '0,0,90', 0, 0, false, 'scratch') && at(m.initial.B, '0,0,90', 0, 0, false, 'scratch'),
      scratch: at(m.scratch.A, '50,60,105', 1, 7, false, 'scratch') && at(m.scratch.B, '50,60,90', 0, 7, false, 'scratch') &&
        m.scratch.stored.xy === '50,60,90' && m.scratch.stored.score === 7 && at(m.scratch.afterStop, '50,60,105', 1, 7, false, 'scratch'),
      toPlus: m.toPlus.set === true && at(m.toPlus.A, '50,60,90', 0, 7, false, 'plus') && at(m.toPlus.B, '50,60,90', 0, 7, false, 'plus') &&
        m.toPlus.stored === 'plus' && m.toPlus.dragStopped === false && at(m.toPlus.run, '200,100,105', 1, 42, true, 'plus') && at(m.toPlus.afterStop, '50,60,90', 0, 7, false, 'plus'),
      undone: m.undone.A === 'scratch' && m.undone.B === 'scratch' && m.undone.stored === null,
      redone: m.redone.A === 'plus' && m.redone.B === 'plus' && at(m.redone.C, '50,60,90', 0, 7, false, 'plus'),
      notEditable: m.notEditable === false, errors: !m.applyErrors.length
    }).filter(([, ok]) => !ok).map(([k]) => k);
    return bad.length ? ['run mode: unexpected at ' + bad.join(', ')] : []; })(),
  ...(() => { const a = out.actorState; if (!a || out.actorStateError) return ['actor state: ' + out.actorStateError];
    const sc = a.schema;
    const has = (list, where) => Array.isArray(list) && list.some(e => e.startsWith(where));
    const bad = Object.entries({
      schema: sc.example === 'ok' && sc.exampleGeneral === 'ok' && sc.clonesInGeneral === 'ok' && has(sc.wrongKind, '/kind') && has(sc.wrongType, '/sprites/Sprite1/x') && has(sc.unknownKey, '/sprites/Sprite1') &&
        Array.isArray(sc.clonesInStart) && has(sc.badStyle, '/sprites/Sprite1/rotationStyle') && has(sc.badYaml, 'yaml'),
      part: !('stage' in a.part) && Object.keys(a.part.sprites).join() === 'Sprite1' && !('clones' in a.part.sprites.Sprite1),
      written: a.writtenValid === 'ok' && /speed: 9/.test(a.written) && /clones:/.test(a.written) && /videoState: "on"/.test(a.written),
      read: a.read.errors.length === 0 && a.same && a.R.running && a.R.cloneHats === 0,
      unknown: a.unknown.length === 3 && a.unchanged,
      stopped: a.stopped.xy === '0,0,90' && a.stopped.costume === 0 && a.stopped.score === 0 && a.stopped.clones === 0,
      scratchWay: a.scratchWay === 1, errors: !a.applyErrors.length
    }).filter(([, ok]) => !ok).map(([k]) => k);
    return bad.length ? ['actor state: unexpected at ' + bad.join(', ')] : []; })(),
  ...(() => { const b = out.stateBlocks; if (!b || out.stateBlocksError) return ['state blocks: ' + out.stateBlocksError];
    const at = (x, xy, costume, score, running) => x.xy === xy && x.costume === costume && x.score === score && x.running === running;
    const k = b.blocks;
    const bad = Object.entries({
      noState: at(b.noState, '0,0,90', 0, 0, true),
      documents: b.invalid > 0 && b.set === 0 && b.B.join() === 'start',
      ran: at(b.ran.A, '50,60,90', 1, 5, true) && b.ran.ok === true,
      exported: b.exported === 0 && /x: 70/.test(b.page2 || '') && !/stage:/.test(b.page2 || ''),
      stopped: at(b.stopped, '0,0,90', 0, 0, false),
      blocks: k.ext && k.thisSprite && k.stageOnly && k.bad === false && /Ghost/.test(k.why) && k.okAfterBad === false && k.missing === false &&
        k.has.join() === 'true,false' && k.good === true && k.x === 11 && k.okAfterGood === true,
      undone: b.undone.A.join() === 'start' && b.undone.B.join() === 'start',
      runWindow: at(b.R, '50,60,90', 1, 5, true),
      scratchWay: at(b.scratchWay, '50,60,90', 1, 5, false),
      errors: !b.applyErrors.length
    }).filter(([, ok]) => !ok).map(([k]) => k);
    return bad.length ? ['state blocks: unexpected at ' + bad.join(', ')] : []; })(),
  ...(() => { const w = out.runWindow; if (!w || out.runWindowError) return ['run window: ' + out.runWindowError];
    const at = (x, xy, costume, score, running) => x.xy === xy && x.costume === costume && x.score === score && x.running === running;
    const bad = Object.entries({
      ran: at(w.ran.R, '200,100,105', 1, 42, true) && at(w.ran.A, '0,0,90', 0, 0, false) && w.ran.gateA === 'editable',
      edited: at(w.edited.R, '200,100,105', 1, 42, true) && at(w.edited.A, '0,0,90', 0, 0, false) && w.edited.turnR === '90',
      again: at(w.again.R, '200,100,180', 1, 42, true) && at(w.again.A, '0,0,90', 0, 0, false),
      dragInRunner: at(w.dragInRunner.R, '-30,-40,180', 1, 42, true) && at(w.dragInRunner.A, '0,0,90', 0, 0, false) &&
        w.dragInRunner.stored.xy === '0,0,90' && w.dragInRunner.unsent === 0 && at(w.dragInRunner.afterStop, '0,0,90', 0, 0, false) &&
        at(w.dragInRunner.stopped.R, '0,0,90', 0, 0, false) && w.dragInRunner.stopped.refused.join() === 'postSpriteInfo',
      outsiders: w.outsiders === 0, errors: !w.applyErrors.length
    }).filter(([, ok]) => !ok).map(([k]) => k);
    return bad.length ? ['run window: unexpected at ' + bad.join(', ')] : []; })(),
  ...(() => { const d = out.debugger; if (!d || out.debuggerError) return ['debugger: ' + out.debuggerError];
    const ok = d.canPause && d.pausedFirst.at === 'turn' && d.changeWhilePaused.sameBlocks && d.changeWhilePaused.afterContinue.dir === 180 &&
      d.pausedAgain.at === 'turn' && d.deleteWhilePaused.sameBlocks && d.deleteWhilePaused.state.marks.length === 0 &&
      d.deleteWhilePaused.afterContinue.threads === 0 && d.undone.sameBlocks && d.undone.state.marks[0] === 'turn' &&
      d.undone.run.at === 'turn' && d.undone.afterContinue.dir === -90 && !d.runErrors.length && !d.applyErrors.length;
    return ok ? [] : ['debugger: unexpected result']; })(),
  !out.apply3000_replay && 'replay: large target not measured', typeof out.closeDetectMs !== 'number' && !out.closeWorkerReplaced && 'tab close not detected',
  ...errors.map(e => 'page error: ' + e)
].filter(Boolean);
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
