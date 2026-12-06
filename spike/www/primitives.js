// Spike only: give every input value in a project.json a block id that all tabs share.
//
// project.json stores most input values (a number, a text, a colour, a variable or list reporter, a
// broadcast menu) in a short form without a block id: [4, '10'], [10, 'hello'], [12, 'score', 'varId'].
// scratch-vm gives each of them a random id when it loads the project, so the same input has another id
// in every tab, and an edit to it (say, a new number) names a block the other tabs do not have.
// This writes those values out as blocks with ids, which scratch-vm loads as they are:
// - the worker, for a project it receives first, with ids made from the block and the input;
// - a tab, for a snapshot or a sprite it sends, with the ids its VM uses.
(function (root) {
  const TYPES = {
    4: ['math_number', 'NUM'], 5: ['math_positive_number', 'NUM'], 6: ['math_whole_number', 'NUM'],
    7: ['math_integer', 'NUM'], 8: ['math_angle', 'NUM'], 9: ['colour_picker', 'COLOUR'], 10: ['text', 'TEXT'],
    11: ['event_broadcast_menu', 'BROADCAST_OPTION'], 12: ['data_variable', 'VARIABLE'], 13: ['data_listcontents', 'LIST']
  };
  // idFor(targetIndex, blockId, inputName, 'shadow' | 'block') returns the id to use.
  const expandPrimitives = (project, idFor) => {
    project.targets.forEach((target, index) => {
      const blocks = target.blocks || {};
      for (const [blockId, block] of Object.entries(blocks)) {
        if (Array.isArray(block) || !block.inputs) continue; // a loose reporter already has its id as key
        for (const [name, input] of Object.entries(block.inputs)) {
          // [1, shadow] / [2, block] / [3, block, shadow]
          for (let k = 1; k < input.length; k++) {
            const value = input[k];
            if (!Array.isArray(value) || !TYPES[value[0]]) continue;
            const shadow = input[0] === 1 || (input[0] === 3 && k === 2);
            const id = idFor(index, blockId, name, shadow ? 'shadow' : 'block');
            if (!id || blocks[id]) continue;
            const [type, text, refId] = value;
            const [opcode, field] = TYPES[type];
            blocks[id] = {opcode, next: null, parent: blockId, inputs: {}, shadow, topLevel: false,
              fields: {[field]: type >= 11 ? [text, refId] : [text, null]}};
            input[k] = id;
          }
        }
      }
    });
    return project;
  };
  // Ids made from the block and the input: the same in every worker that receives the same project.
  const fixedIds = (index, blockId, name, which) => `${blockId}:${name}${which === 'block' ? ':b' : ''}`;
  // The ids a VM uses, for the targets in the order project.json lists them.
  const vmIds = targets => (index, blockId, name, which) => {
    const block = targets[index] && targets[index].blocks.getBlock(blockId);
    const input = block && block.inputs[name];
    return input ? (which === 'shadow' ? input.shadow : input.block) : null;
  };
  root.primitives = {expandPrimitives, fixedIds, vmIds};
})(self);
