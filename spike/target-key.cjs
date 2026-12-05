// Spike: can a stable target key survive save/load in the pinned VM?
const VM = require('scratch-vm');
const costume = {name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0};
const t = (isStage, name) => ({isStage, name, variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100, layerOrder: isStage ? 0 : 1});
const json = JSON.stringify({targets: [t(true, 'Stage'), t(false, 'Sprite1'), t(false, 'Sprite2')], monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}});
(async () => {
  const a = new VM(); await a.loadProject(json);
  const b = new VM(); await b.loadProject(json);
  const out = {idsDifferBetweenLoads: a.runtime.targets.map(x => x.id).join() !== b.runtime.targets.map(x => x.id).join()};
  // 1) extensionStorage on each target
  a.runtime.targets.forEach((x, i) => { x.extensionStorage.workspaceHub = {key: 'k' + i}; });
  let changed = 0; a.on('PROJECT_CHANGED', () => changed++);
  const saved = a.toJSON();
  out.extensionStorageSerialized = JSON.parse(saved).targets.map(x => x.extensionStorage);
  const c = new VM(); await c.loadProject(saved);
  out.extensionStorageRestored = c.runtime.targets.map(x => x.extensionStorage && x.extensionStorage.workspaceHub && x.extensionStorage.workspaceHub.key);
  out.projectChangedBySettingStorage = changed;
  // 2) renaming keeps extensionStorage, breaks name keys
  c.renameSprite(c.runtime.targets[1].id, 'Renamed');
  out.afterRename = c.runtime.targets.map(x => [x.getName(), x.extensionStorage.workspaceHub && x.extensionStorage.workspaceHub.key]);
  // 3) duplicate copies extensionStorage? (would need re-keying)
  out.duplicateCopiesKey = "see source";

  // 4) does the order of targets in project.json survive a load / save round-trip?
  const d = new VM(); await d.loadProject(json);
  out.orderStable = JSON.parse(d.toJSON()).targets.map(x => x.name).join() === JSON.parse(json).targets.map(x => x.name).join();
  console.log(JSON.stringify(out, null, 1));
})();
