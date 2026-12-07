// Spike only: a general serializer and deserializer of the state of a project's actors (the stage and its
// sprites), as YAML checked against a JSON Schema (spike/actor-state/actor-state.schema.json). It knows
// nothing of what the state is for: the state a run starts from, a state kept while debugging, the
// premise of a test are uses of it, which may add rules of their own (spike/actor-state/start.schema.json).
//
// Names, not ids: sprites, costumes, variables and lists are named as the project names them, so a
// person can read and write the text. A value left out is left as it is when the state is read in.
// Not part of the state: threads (which block each script is at) cannot be put back, and graphic and
// sound effects are cleared by a stop.
self.actorState = (() => {
  const {YAML, validators} = self.actorStateLibs;
  const LOOK = ['x', 'y', 'direction', 'size', 'visible', 'draggable', 'rotationStyle', 'volume'];
  const STAGE = ['volume', 'tempo', 'videoTransparency', 'videoState', 'textToSpeechLanguage'];
  const copy = v => Array.isArray(v) ? v.slice() : v;
  const own = (t, type) => Object.values(t.variables).filter(v => v.type === type);
  const values = t => {
    const out = {};
    const variables = Object.fromEntries(own(t, '').map(v => [v.name, copy(v.value)]));
    const lists = Object.fromEntries(own(t, 'list').map(v => [v.name, copy(v.value)]));
    if (Object.keys(variables).length) out.variables = variables;
    if (Object.keys(lists).length) out.lists = lists;
    return out;
  };
  const look = t => {
    const out = Object.fromEntries(LOOK.map(k => [k, t[k]]));
    out.costume = t.getCostumes()[t.currentCostume].name;
    if (t.renderer) out.layer = t.getLayerOrder();
    return {...out, ...values(t)};
  };

  // The state of the VM now. stage: include the stage; sprites: the names of the sprites to include (all
  // when left out); clones: include their clones.
  const write = (vm, {name, stage = true, sprites = null, clones = true} = {}) => {
    const doc = {kind: 'actor-state', version: 1};
    if (name) doc.name = name;
    if (stage) {
      const t = vm.runtime.getTargetForStage();
      doc.stage = {backdrop: t.getCostumes()[t.currentCostume].name, ...Object.fromEntries(STAGE.map(k => [k, t[k]])), ...values(t)};
    }
    doc.sprites = {};
    for (const t of vm.runtime.targets.filter(t => t.isOriginal && !t.isStage)) {
      if (sprites && !sprites.includes(t.getName())) continue;
      const s = look(t);
      const cloneList = vm.runtime.targets.filter(c => !c.isOriginal && c.sprite === t.sprite);
      if (clones && cloneList.length) s.clones = cloneList.map(look);
      doc.sprites[t.getName()] = s;
    }
    return doc;
  };
  // Read as YAML 1.2. Written so that a YAML 1.1 reader gets the same values: a string such as "on" or
  // "no", which YAML 1.1 reads as true or false, is quoted.
  const toYaml = doc => '# yaml-language-server: $schema=./actor-state.schema.json\n' + YAML.stringify(doc, {version: '1.1'});

  // Text to a state: {doc} or {errors}. Errors name where in the text they are. schema: 'state' (the
  // general schema) or the schema of a use ('start').
  const parse = (text, {schema = 'state'} = {}) => {
    let doc;
    try { doc = YAML.parse(text); } catch (e) { return {errors: [{where: 'yaml', message: e.message.split('\n')[0]}]}; }
    const validate = validators[schema];
    if (!validate(doc)) return {errors: validate.errors.map(e => ({where: e.instancePath || '/', message: e.message, params: e.params}))};
    return {doc};
  };

  // Put a state into the VM. Every name is looked up first; if any is unknown, nothing changes.
  // beforeApply runs once the names are known to be good, just before anything changes.
  const read = (vm, doc, {beforeApply = () => {}} = {}) => {
    const errors = [];
    const steps = [];
    const runtime = vm.runtime;
    const costumeIndex = (t, name, where) => {
      const i = t.getCostumes().findIndex(c => c.name === name);
      if (i < 0) errors.push({where, message: `no costume named "${name}"`});
      return i;
    };
    const setValues = (t, s, where) => {
      for (const [kind, type] of [['variables', ''], ['lists', 'list']]) {
        for (const [name, value] of Object.entries(s[kind] || {})) {
          const v = own(t, type).find(v => v.name === name);
          if (!v) { errors.push({where: `${where}/${kind}/${name}`, message: `no ${type ? 'list' : 'variable'} named "${name}" here`}); continue; }
          steps.push(target => { const x = target.variables[v.id]; x.value = copy(value); x._monitorUpToDate = false; });
        }
      }
    };
    // The steps for one actor, run later on the target given (a sprite, or a clone made from it).
    const lookSteps = (t, s, where) => {
      const start = steps.length;
      const i = 'costume' in s ? costumeIndex(t, s.costume, where + '/costume') : -1;
      steps.push(target => {
        if ('x' in s || 'y' in s) target.setXY('x' in s ? s.x : target.x, 'y' in s ? s.y : target.y, true);
        if ('direction' in s) target.setDirection(s.direction);
        if ('size' in s) target.setSize(s.size);
        if ('visible' in s) target.setVisible(s.visible);
        if ('draggable' in s) target.setDraggable(s.draggable);
        if ('rotationStyle' in s) target.setRotationStyle(s.rotationStyle);
        if ('volume' in s) target.volume = s.volume;
        if (i >= 0) target.setCostume(i);
        if ('layer' in s && target.renderer) target.setLayerOrder(s.layer);
      });
      setValues(t, s, where);
      return steps.splice(start);
    };
    const stage = runtime.getTargetForStage();
    const plan = [];
    if (doc.stage) {
      const s = doc.stage;
      const i = 'backdrop' in s ? costumeIndex(stage, s.backdrop, '/stage/backdrop') : -1;
      steps.push(target => {
        for (const k of STAGE) if (k in s) target[k] = s[k];
        if (i >= 0) target.setCostume(i);
      });
      setValues(stage, s, '/stage');
      const own_ = steps.splice(0);
      plan.push(() => own_.forEach(f => f(stage)));
    }
    for (const [name, s] of Object.entries(doc.sprites || {})) {
      const where = `/sprites/${name}`;
      const t = runtime.targets.find(t => t.isOriginal && !t.isStage && t.getName() === name);
      if (!t) { errors.push({where, message: `no sprite named "${name}"`}); continue; }
      const mine = lookSteps(t, s, where);
      plan.push(() => mine.forEach(f => f(t)));
      if (s.clones) {
        const clones = s.clones.map((c, k) => lookSteps(t, c, `${where}/clones/${k}`));
        // The clones listed are the sprite's clones: those it has now go. A clone made here starts no
        // "when I start as a clone" script: the state is put back, not run.
        plan.push(() => {
          for (const c of runtime.targets.filter(c => !c.isOriginal && c.sprite === t.sprite)) runtime.disposeTarget(c);
          for (const cloneSteps of clones) {
            const startHats = runtime.startHats;
            runtime.startHats = (op, ...rest) => op === 'control_start_as_clone' ? [] : startHats(op, ...rest);
            let c;
            try { c = t.makeClone(); } finally { runtime.startHats = startHats; }
            if (!c) { errors.push({where, message: 'no more clones can be made'}); break; }
            runtime.addTarget(c);
            cloneSteps.forEach(f => f(c));
          }
        });
      }
    }
    if (errors.length) return {errors};
    beforeApply();
    plan.forEach(f => f());
    for (const t of runtime.targets) runtime.requestTargetsUpdate(t);
    return {errors}; // empty, unless the clone limit was reached
  };
  return {write, toYaml, parse, read};
})();
