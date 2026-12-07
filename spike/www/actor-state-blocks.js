// Spike only: blocks that serialize and deserialize the actors' state (actor-state.js), so a project does
// it in its own code: for example a picture-story app that, when it starts, reads the state "start" if
// the project has one. Being code, they work the same in Scratch's way and the TurboWarp Plus way.
//
// - States kept in the project are named YAML documents (documents()), like costumes and sounds.
// - States as text go in and out of blocks, for a project to keep where it likes (a variable, a list).
// - A state that cannot be read changes nothing; the blocks say whether the last read worked, and why not.
self.installActorStateBlocks = ({vm, documents}) => {
  const last = {ok: true, error: ''};
  const fail = errors => { last.ok = false; last.error = errors.map(e => `${e.where} ${e.message}`).join('\n'); return false; };
  const readText = text => {
    const parsed = actorState.parse(String(text));
    if (parsed.errors) return fail(parsed.errors);
    const {errors} = actorState.read(vm, parsed.doc);
    if (errors.length) return fail(errors);
    last.ok = true; last.error = '';
    return true;
  };
  class ActorStateBlocks {
    getInfo() {
      const name = {type: 'string', defaultValue: 'start'};
      return {
        id: 'actorstate',
        name: 'Actor state',
        blocks: [
          {opcode: 'readDocument', blockType: 'command', text: 'read state [NAME]', arguments: {NAME: name}},
          {opcode: 'hasDocument', blockType: 'Boolean', text: 'state [NAME] exists?', arguments: {NAME: name}},
          {opcode: 'readText', blockType: 'command', text: 'read state from text [TEXT]', arguments: {TEXT: {type: 'string', defaultValue: ''}}},
          {opcode: 'stateText', blockType: 'reporter', text: 'state of [SCOPE] as text', arguments: {SCOPE: {type: 'string', menu: 'scope', defaultValue: 'this sprite'}}},
          {opcode: 'lastReadOk', blockType: 'Boolean', text: 'last read worked?'},
          {opcode: 'lastReadError', blockType: 'reporter', text: 'why the last read failed'}
        ],
        menus: {scope: {acceptReporters: false, items: ['this sprite', 'all', 'stage']}}
      };
    }
    readDocument({NAME}) {
      const text = documents()[String(NAME)];
      if (text === undefined) return fail([{where: '/', message: `no state named "${NAME}"`}]);
      return readText(text);
    }
    hasDocument({NAME}) { return Object.hasOwn(documents(), String(NAME)); }
    readText({TEXT}) { return readText(TEXT); }
    stateText({SCOPE}, util) {
      const scope = String(SCOPE);
      const options = scope === 'stage' ? {sprites: []} :
        scope === 'this sprite' ? {stage: false, clones: false, sprites: util.target.isStage ? [] : [util.target.sprite.name]} : {};
      return actorState.toYaml(actorState.write(vm, options));
    }
    lastReadOk() { return last.ok; }
    lastReadError() { return last.error; }
  }
  vm.extensionManager.addBuiltinExtension('actorstate', ActorStateBlocks);
  return {last};
};
