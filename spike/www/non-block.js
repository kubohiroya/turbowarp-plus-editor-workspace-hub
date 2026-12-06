// Spike only: changes other than blocks, as undoable operations kept by the worker.
//
// - Variables come as Blockly events (var_create / var_delete / var_rename); their JSON already holds
//   the old state, so the worker inverts them like block events.
// - Everything else goes through the VM's public methods (renameSprite, postSpriteInfo, add/rename/
//   delete/reorder costumes and sounds, add/duplicate/delete sprites). Those methods are wrapped on this
//   VM instance: the state of each sprite is taken before and after, and the difference becomes a
//   'state' operation. Adding and deleting a sprite becomes a 'spriteAdd' / 'spriteDelete' operation in
//   the project's own buffer, since it belongs to no single sprite.
// - Costume and sound data goes through the worker, so another tab (or a tab opened later) can load it.
// - With a run session (run-session.js): while a run is on, the values a run can change are the run's.
//   Dragging a sprite on the stage or moving a variable's slider then changes the run only; an edit from
//   another tab to those values is kept for when the run stops. A run window (runner) edits nothing: every
//   change made there is the run's.
self.installNonBlock = ({vm, storage, hub, projectId, tabId, keyOf, targetByKey, send, session = null, runner = false}) => {
  const PROJECT = '__project__';
  const sb3 = vmInternals.sb3;
  // A whole sprite, with its input values under the ids this VM uses (primitives.js).
  // (Without optimization: it renames block ids to short ones, which other tabs do not have.)
  const serializeSprite = t => primitives.expandPrimitives({targets: [sb3.serialize(vm.runtime, t.id, {allowOptimization: false})]}, primitives.vmIds([t])).targets[0];
  const originals = {};
  let applying = 0;
  let calls = 0;

  const costumeDesc = c => ({name: c.name, assetId: c.assetId, dataFormat: c.dataFormat, md5ext: `${c.assetId}.${c.dataFormat}`,
    rotationCenterX: c.rotationCenterX, rotationCenterY: c.rotationCenterY, bitmapResolution: c.bitmapResolution});
  const soundDesc = s => ({name: s.name, assetId: s.assetId, dataFormat: s.dataFormat, md5ext: `${s.assetId}.${s.dataFormat}`,
    rate: s.rate, sampleCount: s.sampleCount, format: s.format});
  const stateOf = t => {
    const s = {currentCostume: t.currentCostume, costumes: t.getCostumes().map(costumeDesc), sounds: t.getSounds().map(soundDesc),
      values: Object.fromEntries(Object.values(t.variables).filter(v => v.type !== 'broadcast_msg').map(v => [v.id, Array.isArray(v.value) ? v.value.slice() : v.value]))};
    if (!t.isStage) Object.assign(s, {name: t.getName(), x: t.x, y: t.y, direction: t.direction, size: t.size,
      visible: t.visible, draggable: t.draggable, rotationStyle: t.rotationStyle});
    return s;
  };
  const diff = (a, b) => {
    const before = {}, after = {};
    for (const k of Object.keys(b)) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) { before[k] = a[k]; after[k] = b[k]; }
    return Object.keys(after).length ? {before, after} : null;
  };
  const originalsOf = () => vm.runtime.targets.filter(t => t.isOriginal);

  // Assets: upload what the worker does not have yet; fetch what this tab's storage does not have.
  const assetsOf = t => [...t.getCostumes(), ...t.getSounds()].filter(x => x.asset).map(x => x.asset);
  const upload = async assets => {
    const byId = new Map(assets.map(a => [`${a.assetId}.${a.dataFormat}`, a]));
    const missing = await hub.missingAssets([...byId.keys()]);
    for (const id of missing) {
      const a = byId.get(id);
      await hub.putAsset(id, a.assetType.name, a.dataFormat, a.data.slice().buffer);
    }
  };
  const ensure = async md5exts => {
    for (const md5ext of md5exts) {
      const [assetId] = md5ext.split('.');
      if (storage.get(assetId)) continue;
      const a = await hub.getAsset(md5ext);
      if (!a) throw new Error('asset missing in worker: ' + md5ext);
      storage.cache(storage.AssetType[a.type], a.format, new Uint8Array(a.data), assetId);
    }
  };
  const assetById = (desc, type) => {
    const cached = storage.get(desc.assetId);
    return cached || storage.createAsset(type, desc.dataFormat, new Uint8Array(0), desc.assetId);
  };

  // Operations still on their way (waiting for the VM or for an upload), so a tab can wait until its
  // changes have all been sent before another tab takes input.
  const busy = new Set();
  const settled = async () => { while (busy.size) await Promise.allSettled([...busy]); };
  // Changes only a run makes, when made while a run is on (or in a run window).
  const RUN_ONLY = new Set(['postSpriteInfo', 'setVariableValue']);
  const capture = (method, args, call) => {
    if (applying) return call();
    if (RUN_ONLY.has(method) && session && (session.active() || runner)) { session.begin(); return call(); }
    const p = captureNow(method, args, call);
    busy.add(p);
    const done = () => busy.delete(p);
    p.then(done, done);
    return p;
  };
  const captureNow = async (method, args, call) => {
    const before = new Map(originalsOf().map(t => [t, stateOf(t)]));
    const deleted = method === 'deleteSprite' ? vm.runtime.getTargetById(args[0]) : null;
    const deletedSprite = deleted ? {sprite: serializeSprite(deleted), assets: assetsOf(deleted)} : null;
    let result = call();
    if (result && typeof result.then === 'function') result = await result;
    const group = `vm:${tabId}:${++calls}`;
    const ops = [];
    const uploads = [];
    for (const t of originalsOf()) {
      if (!before.has(t)) {
        // A new sprite: give it a key every tab will use, and send it whole.
        const key = `s:${tabId}:${calls}`;
        keyOf.set(t, key);
        uploads.push(...assetsOf(t));
        ops.push({target: key, undoKey: PROJECT, event: {type: 'spriteAdd', group, key,
          sprite: serializeSprite(t), assets: assetsOf(t).map(a => `${a.assetId}.${a.dataFormat}`)}});
        continue;
      }
      let d = diff(before.get(t), stateOf(t));
      // What a run changed meanwhile (an upload takes time) is not part of this edit, in either way of
      // running. Dragging and the slider are the edit itself; a costume the edit chose (adding one shows
      // it) is part of it.
      if (d && session) {
        const keep = k => !session.RUN_KEYS.has(k) || RUN_ONLY.has(method) || (k === 'currentCostume' && /Costume|Backdrop/.test(method));
        const pick = o => Object.fromEntries(Object.entries(o).filter(([k]) => keep(k)));
        d = {before: pick(d.before), after: pick(d.after)};
        if (!Object.keys(d.after).length) d = null;
        else if (session.active()) session.note(t, d.after);
      }
      if (!d) continue;
      // The old state may name costumes or sounds this tab only has: keep them reachable for undo.
      uploads.push(...assetsOf(t));
      if (method === 'deleteCostume' || method === 'deleteSound') uploads.push(...[...before.get(t).costumes, ...before.get(t).sounds].map(x => storage.get(x.assetId)).filter(Boolean));
      ops.push({target: keyOf.get(t), event: {type: 'state', group, ...d}});
    }
    if (deleted) {
      const key = keyOf.get(deleted);
      uploads.push(...deletedSprite.assets);
      ops.push({target: key, undoKey: PROJECT, event: {type: 'spriteDelete', group, key, sprite: deletedSprite.sprite,
        assets: deletedSprite.assets.map(a => `${a.assetId}.${a.dataFormat}`)}});
      keyOf.delete(deleted);
    }
    await upload(uploads);
    if (ops.length) send(ops);
    return result;
  };

  for (const method of ['renameSprite', 'postSpriteInfo', 'addCostume', 'addCostumeFromLibrary', 'addBackdrop', 'duplicateCostume',
    'renameCostume', 'deleteCostume', 'reorderCostume', 'addSound', 'duplicateSound', 'renameSound', 'deleteSound', 'reorderSound',
    'addSprite', 'duplicateSprite', 'deleteSprite', 'shareCostumeToTarget', 'shareSoundToTarget', 'setVariableValue']) {
    const original = vm[method].bind(vm);
    originals[method] = original;
    vm[method] = (...args) => capture(method, args, () => original(...args));
  }

  const applyState = async (t, s) => {
    // While a run is on, the run keeps its values: the edit is kept for when it stops.
    if (session && session.active() && session.saved(t)) {
      session.note(t, s);
      s = Object.fromEntries(Object.entries(s).filter(([k]) => !session.RUN_KEYS.has(k)));
    }
    if ('name' in s) originals.renameSprite(t.id, s.name);
    if ('x' in s || 'y' in s) t.setXY('x' in s ? s.x : t.x, 'y' in s ? s.y : t.y);
    if ('direction' in s) t.setDirection(s.direction);
    if ('size' in s) t.setSize(s.size);
    if ('visible' in s) t.setVisible(s.visible);
    if ('draggable' in s) t.setDraggable(s.draggable);
    if ('rotationStyle' in s) t.setRotationStyle(s.rotationStyle);
    for (const k of ['volume', 'tempo', 'videoTransparency', 'videoState', 'textToSpeechLanguage']) if (k in s) t[k] = s[k];
    if (s.costumes) {
      const pool = t.getCostumes().slice();
      const list = [];
      for (const d of s.costumes) {
        const i = pool.findIndex(c => c.assetId === d.assetId && c.dataFormat === d.dataFormat);
        if (i >= 0) { const c = pool.splice(i, 1)[0]; c.name = d.name; list.push(c); continue; }
        await ensure([d.md5ext]);
        const c = {...d, asset: assetById(d, d.dataFormat === 'svg' ? storage.AssetType.ImageVector : storage.AssetType.ImageBitmap)};
        await vmInternals.loadCostume(d.md5ext, c, vm.runtime);
        list.push(c);
      }
      t.sprite.costumes = list;
    }
    if (s.sounds) {
      const pool = t.getSounds().slice();
      const list = [];
      for (const d of s.sounds) {
        const i = pool.findIndex(x => x.assetId === d.assetId && x.dataFormat === d.dataFormat);
        if (i >= 0) { const x = pool.splice(i, 1)[0]; x.name = d.name; list.push(x); continue; }
        await ensure([d.md5ext]);
        const x = {...d, asset: assetById(d, storage.AssetType.Sound)};
        await vmInternals.loadSound(x, vm.runtime, t.sprite.soundBank);
        list.push(x);
      }
      t.sprite.sounds = list;
    }
    if (s.values) for (const [id, v] of Object.entries(s.values)) {
      if (!t.variables[id]) continue;
      t.variables[id].value = Array.isArray(v) ? v.slice() : v;
      t.variables[id]._monitorUpToDate = false;
    }
    if ('currentCostume' in s) t.setCostume(s.currentCostume);
    else if (s.costumes) t.setCostume(Math.min(t.currentCostume, t.getCostumes().length - 1));
  };

  // Apply one non-block operation. Returns true when it handled the operation.
  const apply = async ({target, event: e}, {remote}) => {
    applying++;
    try {
      if (e.type === 'state') {
        await applyState(targetByKey(target), e.after);
      } else if (e.type === 'spriteAdd') {
        await ensure(e.assets);
        const previous = vm.editingTarget;
        await originals.addSprite(JSON.stringify(e.sprite));
        const added = vm.runtime.targets.filter(t => t.isOriginal && !keyOf.has(t));
        keyOf.set(added[added.length - 1], e.key);
        // addSprite always shows the new sprite. Switch back only after the code area's reload has sent
        // its events (Blockly fires them on a 0ms timer): sent later, a var_create would reach the VM
        // while the previous sprite is shown, and the VM would give that sprite the new sprite's variable.
        if (remote && previous && vm.runtime.getTargetById(previous.id)) {
          await new Promise(r => setTimeout(r, 0));
          await new Promise(r => setTimeout(r, 0));
          vm.setEditingTarget(previous.id);
        }
      } else if (e.type === 'spriteDelete') {
        const t = targetByKey(e.key);
        keyOf.delete(t);
        originals.deleteSprite(t.id);
      } else {
        return false;
      }
      vm.emitTargetsUpdate(false);
      return true;
    } finally {
      applying--;
    }
  };
  // The worker holds every asset of the project, so a tab opened later can load it.
  const uploadAll = () => upload(originalsOf().flatMap(assetsOf));
  // Keep what the run has now as the values it starts from: an edit, sent as one 'state' operation per
  // target that changed, which the worker can undo. Returns the number of operations.
  const adopt = () => {
    if (!session || !session.active() || runner) return 0;
    const group = `adopt:${tabId}:${++calls}`;
    const ops = [];
    for (const t of originalsOf()) {
      const was = session.saved(t);
      if (!was) continue;
      const now = session.read(t);
      // Copies: note() below changes the saved values, which the operation must not share.
      const before = JSON.parse(JSON.stringify({...was.fields, values: was.values})), after = {...now.fields, values: now.values};
      const d = diff(before, after);
      if (!d) continue;
      session.note(t, d.after);
      ops.push({target: keyOf.get(t), event: {type: 'state', group, ...d}});
    }
    if (ops.length) send(ops);
    return ops.length;
  };
  return {apply, PROJECT, stateOf, uploadAll, settled, adopt};
};
