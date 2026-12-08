# turbowarp-plus-editor-workspace-hub

Shares the edit state of several projects across browser tabs through a SharedWorker, for TurboWarp Plus Editor. Part of the turbowarp-plus family, licensed under MPL-2.0.

**Status: stage 1 (save arbitration and the shared script clipboard) is implemented (0.1.0).** Stage 2 (relaying edits) is not. `spike/` holds throwaway prototypes, not product code. The full documentation is in Japanese: [README.ja.md](README.ja.md), [docs/detailed-design.ja.md](docs/detailed-design.ja.md).

## Wiring in Plus Editor

Plus Editor pins the version and hands these to the GUI's existing connection points (detailed design, chapter 8). The user-visible wording (Japanese and English dialogs) lives in this package.

```ts
import {
    installWorkspaceHub,
    withSaveArbitration,
    withFolderSaveArbitration,
    sharedScriptClipboard
} from '@kubohiroya/turbowarp-plus-editor-workspace-hub';

const hub = installWorkspaceHub(vm, {
    document,
    // The build copies dist/hub-worker.js (subpath export `./hub-worker.js`) to a same-origin URL.
    workerUrl: new URL(`static/workspace-hub/${WORKSPACE_HUB_VERSION}/hub-worker.js`, document.baseURI),
    readFileHandle: () => readGuiFileHandle(),          // FileSystemFileHandle | null
    readFolderHandle: () => projectFolderDirectory(vm) ?? null,
    readUrlProjectId: () => readGuiUrlProjectId(),      // string | null
    readTitle: () => readGuiTitle(),                    // string | undefined
    subscribe: listener => store.subscribe(listener),   // returns the unsubscribe function
    getLocale: () => readGuiLocale()
});
// on teardown: hub.dispose()

const prepare = withSaveArbitration(prepareProjectSb3Save);   // the GUI's save preparation
const saveWithLock = withFolderSaveArbitration(folderSaveWithLock);
const sharedClipboard = sharedScriptClipboard(document);       // undefined in a tab that works alone
```

A tab without SharedWorker or Web Locks, without a first answer within 5 s, with a protocol mismatch, or whose hub throws, works alone exactly as before.

**Rollback:** revert the wiring, or do not call `installWorkspaceHub`. With nothing wired, every tab works alone as it does today.

## Tests

```sh
npm ci
npm run typecheck
npm test && npm run test:ids                     # Node
npm run test:browser && npm run test:browser:ids # headless, BROWSER=chromium|firefox|webkit
```
