// SPDX-License-Identifier: MPL-2.0
//
// 作品フォルダの保存の調停（詳細設計 4.6）。project-folder の `saveWithLock` を包む。
// 保存の結果の `status` が 'saved' なら確定、'unchanged' か例外なら中止する。
// `saveWithLock` は VM を受け取らないので、文書（既定は `globalThis.document`）のプロジェクトの記録を使う。
// 調停（とダイアログ）は `inner`（Git の排他）の外で行い、`save` は `inner` の中で走らせる。

import type {SaveWithLock} from '../types.ts';
import {documentHub} from './context.ts';
import {sessionInternals} from './project-session.ts';
import {abortArbitrated, arbitrate, commitArbitrated} from './save-arbitration.ts';

/** What project-folder's save resolves with; only `status` is read. */
export interface FolderSaveResult {
    status: 'saved' | 'unchanged' | string;
}

export function withFolderSaveArbitration(inner?: SaveWithLock, options?: {document?: Document}): SaveWithLock {
    return async <T>(save: () => Promise<T>): Promise<T> => {
        const run = () => inner ? inner(save) : save();
        const document = options?.document ?? (globalThis as {document?: Document}).document;
        const hub = documentHub(document);
        const vm = hub?.lastVm;
        const session = vm ? sessionInternals(vm) : undefined;
        const record = session?.current();
        const folderHandle = record?.identity.folderHandle;
        if (!hub || !session || !record || !folderHandle || hub.link.state().kind === 'alone') return run();

        const decided = await arbitrate(hub, session, record, {kind: 'folder', folderHandle});
        if (decided.kind === 'pass') return run();
        let result: T;
        try {
            result = await run();
        } catch (error) {
            abortArbitrated(hub, decided.save);
            throw error;
        }
        if ((result as FolderSaveResult | undefined)?.status === 'saved') {
            commitArbitrated(hub, session, decided.save, session.reads?.readTitle());
        } else {
            abortArbitrated(hub, decided.save);
        }
        return result;
    };
}
