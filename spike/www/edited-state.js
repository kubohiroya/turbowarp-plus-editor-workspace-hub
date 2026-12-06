// Spike only: the project the worker keeps is the result of editing, not of running.
//
// Running a project changes sprites (position, direction, size, shown or not, costume, layer, ...) and
// the values of variables and lists. Those changes stay in the tab that ran it: they are not sent, and a
// snapshot does not carry them. This keeps, per target (by key), the values the last edit gave them; a
// snapshot takes the project from the VM (blocks, costumes, names, ...) and puts these values back.
// To keep what a run produced, the user saves the project to a file from that tab.
self.createEditedState = () => {
  // Values a running project can change. An edit sets them through a 'state' operation (from the GUI, while
  // no run is on: dragging a sprite on the stage, the sprite info fields, a variable's slider, choosing or
  // deleting a costume, ...; or keeping what a run has as the values it starts from).
  const FIELDS = ['x', 'y', 'direction', 'size', 'visible', 'draggable', 'rotationStyle', 'currentCostume', 'volume',
    'layerOrder', 'tempo', 'videoTransparency', 'videoState', 'textToSpeechLanguage'];
  const byKey = new Map();
  // Project settings (the way of running), kept in project.json's meta.
  let settings = {};
  const META = 'turbowarp-plus';
  const fromTarget = t => ({
    fields: Object.fromEntries(FIELDS.filter(f => f in t).map(f => [f, t[f]])),
    variables: Object.fromEntries(Object.entries(t.variables || {}).map(([id, v]) => [id, v[1]])),
    lists: Object.fromEntries(Object.entries(t.lists || {}).map(([id, v]) => [id, v[1]]))
  });
  // From a project.json and the keys of its targets, in order.
  const init = (json, keys) => {
    byKey.clear();
    const project = JSON.parse(json);
    settings = {...((project.meta && project.meta[META]) || {})};
    project.targets.forEach((t, i) => byKey.set(keys[i], fromTarget(t)));
  };
  // Every operation this tab sends or applies.
  const track = ({target, event: e}) => {
    if (e.type === 'setting') {
      if (e.after === undefined) delete settings[e.key]; else settings[e.key] = e.after;
    } else if (e.type === 'state') {
      const s = byKey.get(target);
      if (s) for (const f of FIELDS) if (e.after && f in e.after) s.fields[f] = e.after[f];
      // Values of variables and lists: set by moving a slider while no run is on, or by keeping a run's values.
      if (s && e.after && e.after.values) for (const [id, v] of Object.entries(e.after.values)) (id in s.lists ? s.lists : s.variables)[id] = v;
    } else if (e.type === 'spriteAdd') {
      byKey.set(e.key, fromTarget(e.sprite));
    } else if (e.type === 'spriteDelete') {
      byKey.delete(e.key);
    } else if (e.type === 'var_create') {
      const s = byKey.get(target);
      if (s) (e.varType === 'list' ? s.lists : s.variables)[e.varId] = e.varType === 'list' ? [] : 0;
    } else if (e.type === 'var_delete') {
      const s = byKey.get(target);
      if (s) { delete s.variables[e.varId]; delete s.lists[e.varId]; }
    }
  };
  // The VM's project.json with the edited values put back.
  const apply = (json, keys) => {
    const project = JSON.parse(json);
    if (Object.keys(settings).length) project.meta = {...project.meta, [META]: {...settings}};
    project.targets.forEach((t, i) => {
      const s = byKey.get(keys[i]);
      if (!s) return;
      for (const [f, v] of Object.entries(s.fields)) if (f in t) t[f] = v;
      for (const [id, v] of Object.entries(t.variables || {})) if (id in s.variables) v[1] = s.variables[id];
      for (const [id, v] of Object.entries(t.lists || {})) if (id in s.lists) v[1] = s.lists[id];
    });
    return JSON.stringify(project);
  };
  return {init, track, apply, get: key => byKey.get(key), setting: k => settings[k]};
};
