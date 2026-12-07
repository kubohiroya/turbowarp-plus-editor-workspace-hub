// Spike only: a run in the VM the editor uses (the same VM) gets its own values, put back when it stops.
// This is the TurboWarp Plus way of running, chosen per project; the default is Scratch's way, where a
// run's values stay (enabled() is false then, and no run is ever on).
//
// A run starts when the green flag is clicked, a script is clicked, or a hat (a key, a broadcast, ...)
// starts a script, and ends when the user stops the project; the green flag ends the run before it and
// starts a new one. While a run is on, the values a running project can change (position, direction,
// size, shown or not, costume, volume, variables and lists, ...) are the run's: dragging a sprite on the
// stage or moving a variable's slider changes the run only. Stopping puts back the values saved when the
// run started, with the edits made meanwhile (in this tab or another) on top.
// Clones and graphic and sound effects are already cleared by the VM's own stop.
self.installRunSession = ({vm, enabled = () => true, onChange = () => {}}) => {
  const SPRITE = ['x', 'y', 'direction', 'size', 'visible', 'draggable', 'rotationStyle', 'currentCostume', 'volume'];
  const STAGE = ['currentCostume', 'volume', 'tempo', 'videoTransparency', 'videoState', 'textToSpeechLanguage'];
  const copy = v => Array.isArray(v) ? v.slice() : v;
  const fieldsOf = t => t.isStage ? STAGE : SPRITE;
  // The values a run can change, of one target: {fields, values: {variableId: value}}.
  const read = t => ({
    fields: Object.fromEntries(fieldsOf(t).map(f => [f, t[f]])),
    values: Object.fromEntries(Object.values(t.variables).filter(v => v.type !== 'broadcast_msg').map(v => [v.id, copy(v.value)]))
  });
  // Puts the values given back; a value not given stays.
  const write = (t, {fields: f, values = {}}) => {
    const has = k => f[k] !== undefined;
    if (!t.isStage) {
      if (has('x') || has('y')) t.setXY(has('x') ? f.x : t.x, has('y') ? f.y : t.y, true);
      if (has('direction')) t.setDirection(f.direction);
      if (has('size')) t.setSize(f.size);
      if (has('visible')) t.setVisible(f.visible);
      if (has('draggable')) t.setDraggable(f.draggable);
      if (has('rotationStyle')) t.setRotationStyle(f.rotationStyle);
    } else {
      for (const k of ['tempo', 'videoTransparency', 'videoState', 'textToSpeechLanguage']) if (has(k)) t[k] = f[k];
    }
    if (has('currentCostume')) t.setCostume(f.currentCostume);
    if (has('volume')) t.volume = f.volume;
    for (const [id, v] of Object.entries(values)) {
      const variable = t.variables[id];
      if (!variable) continue;
      variable.value = copy(v);
      variable._monitorUpToDate = false;
    }
  };
  let saved = null; // target -> values when the run started
  const active = () => !!saved;
  const begin = () => {
    if (saved || !enabled()) return;
    saved = new Map(vm.runtime.targets.filter(t => t.isOriginal).map(t => [t, read(t)]));
    onChange(true);
  };
  const end = () => {
    if (!saved) return;
    const back = saved;
    saved = null;
    for (const [t, s] of back) if (vm.runtime.targets.includes(t)) write(t, s);
    // A project drawing with the pen leaves its drawing on the stage: it is the run's too.
    if (vm.runtime.ext_pen && vm.runtime.renderer) vm.runtime.ext_pen.clear();
    for (const t of vm.runtime.targets) vm.runtime.requestTargetsUpdate(t);
    vm.emitTargetsUpdate(false);
    onChange(false);
  };
  // An edit while a run is on: the values to put back take it.
  // after: {x, y, ..., values: {...}} as a 'state' operation carries them; other keys are not the run's.
  const note = (t, after) => {
    const s = saved && saved.get(t);
    if (!s) return;
    for (const f of fieldsOf(t)) if (f in after) s.fields[f] = after[f];
    if (after.values) for (const [id, v] of Object.entries(after.values)) s.values[id] = copy(v);
  };
  // The values a run can change, as a 'state' operation names them.
  const RUN_KEYS = new Set([...SPRITE, ...STAGE, 'values']);

  const runtime = vm.runtime;
  const greenFlag = runtime.greenFlag.bind(runtime);
  runtime.greenFlag = () => { greenFlag(); begin(); }; // greenFlag stops (ending the run before) first
  const toggleScript = runtime.toggleScript.bind(runtime);
  runtime.toggleScript = (...args) => { begin(); return toggleScript(...args); };
  const startHats = runtime.startHats.bind(runtime);
  runtime.startHats = (opcode, ...rest) => {
    const threads = startHats(opcode, ...rest);
    // An edge-activated hat ("when timer > 10") is checked every frame, not only when it fires: left out.
    if (threads && threads.length && !runtime.getIsEdgeActivatedHat(opcode)) begin();
    return threads;
  };
  const stopAll = runtime.stopAll.bind(runtime);
  runtime.stopAll = () => { stopAll(); end(); };
  // Forget the run's starting values without putting them back (when the way of running changes).
  const discard = () => { if (saved) { saved = null; onChange(false); } };
  return {enabled, active, begin, end, discard, note, read, write, RUN_KEYS, saved: t => saved && saved.get(t)};
};
