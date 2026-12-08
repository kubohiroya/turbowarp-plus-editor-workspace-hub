// SPDX-License-Identifier: MPL-2.0
// 試験の補助：ファイルとフォルダのハンドルの偽物。同じ `path` のものを `isSameEntry` が真と答える。

interface FakeHandleFields {
    kind: 'file' | 'directory';
    name: string;
    path: string;
}

const sameEntry = (self: FakeHandleFields, other: unknown) =>
    Promise.resolve(!!other && typeof other === 'object' &&
        (other as FakeHandleFields).kind === self.kind && (other as FakeHandleFields).path === self.path);

/**
 * A handle as the worker receives it, with `isSameEntry`. Its method is an own property, so it cannot be
 * structured-cloned: IndexedDB refuses it with DataCloneError, as browsers that cannot store handles do.
 */
export function fakeFileHandle(path: string): FileSystemFileHandle {
    const fields: FakeHandleFields = {kind: 'file', name: path.split('/').pop() ?? path, path};
    return {...fields, isSameEntry: (other: unknown) => sameEntry(fields, other)} as unknown as FileSystemFileHandle;
}

export function fakeFolderHandle(path: string): FileSystemDirectoryHandle {
    const fields: FakeHandleFields = {kind: 'directory', name: path.split('/').pop() ?? path, path};
    return {...fields, isSameEntry: (other: unknown) => sameEntry(fields, other)} as unknown as FileSystemDirectoryHandle;
}

/** A plain object that structured clone (comlink, IndexedDB) copies as is: for the tab side and for storing. */
export function cloneableFileHandle(path: string): FileSystemFileHandle {
    return {kind: 'file', name: path.split('/').pop() ?? path, path} as unknown as FileSystemFileHandle;
}

export function cloneableFolderHandle(path: string): FileSystemDirectoryHandle {
    return {kind: 'directory', name: path.split('/').pop() ?? path, path} as unknown as FileSystemDirectoryHandle;
}

/** The path of a fake handle after it crossed structured clone. */
export function pathOf(handle: unknown): string | undefined {
    return handle && typeof handle === 'object' ? (handle as FakeHandleFields).path : undefined;
}
