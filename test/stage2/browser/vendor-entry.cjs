// SPDX-License-Identifier: MPL-2.0
//
// 段階2のブラウザーの試験のページが読む、固定版の scratch-vm とストレージ（scripts/build.ts --test-page が
// esbuild で IIFE の dist/test-page2/vendor.js にする。試作 spike/vm-entry.cjs と同じ形）。
// 製品には入らない。Plus Editor が VM を固定するので、ここでは試験のための読み込みだけを持つ。

globalThis.VirtualMachine = require('scratch-vm');
const Storage = require('@turbowarp/scratch-storage');
globalThis.ScratchStorage = Storage.default || Storage.ScratchStorage || Storage;
// What Plus Editor passes as `vmModules` (10.13): loading a costume or a sound another tab sent.
globalThis.vmModules = {
    loadCostume: require('scratch-vm/src/import/load-costume').loadCostume,
    loadSound: require('scratch-vm/src/import/load-sound').loadSound
};
