window.VirtualMachine = require('scratch-vm');
const Storage = require('@turbowarp/scratch-storage');
window.ScratchStorage = Storage.default || Storage.ScratchStorage || Storage;
// VM internals the spike uses to load a costume or sound it received from another tab.
window.vmInternals = {
  sb3: require('scratch-vm/src/serialization/sb3'),
  loadCostume: require('scratch-vm/src/import/load-costume').loadCostume,
  loadSound: require('scratch-vm/src/import/load-sound').loadSound
};
