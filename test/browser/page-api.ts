// SPDX-License-Identifier: MPL-2.0
// BR の試験のページが `window.hubTest` に出す口の型。Node 側（Playwright）とページ側の両方が使う。

import type {HubDiagnostics, LinkState, TransferEntry} from '../../src/types.ts';

export interface PageSession {
    key: string;
    kind: string;
    baseSaveSeq: number;
    knownSaveSeq: number;
    stale: boolean;
}

export interface PageSaveResult {
    ok: boolean;
    /** The error's name when the save was stopped (AbortError) or failed. */
    error?: string;
}

export interface HubTestApi {
    /** Installs the hub in this page with a fake VM and GUI state; resolves with the first settled link state. */
    start(options?: {title?: string; locale?: string}): Promise<LinkState | undefined>;
    /** Sets the GUI state and fires PROJECT_LOADED; resolves once the session has the project. */
    load(identity: {urlProjectId?: string; opfsFile?: string}): Promise<PageSession | null>;
    session(): PageSession | null;
    state(): LinkState | undefined;
    /** A GUI save to the current file (or a download) through withSaveArbitration; the conflict dialog answers "don't save". */
    save(target?: 'current' | 'download'): Promise<PageSaveResult>;
    /** Codes of the conflict dialogs shown in this page. */
    dialogs(): string[];
    /** A second connection to the same SharedWorker that only reads diagnostics (it says hello as its own tab). */
    observe(): Promise<string>;
    diagnostics(): Promise<HubDiagnostics>;
    /** Round-trip times (ms) of `n` calls on the observer connection. */
    roundTrips(n: number): Promise<number[]>;
    /** The test hook of the worker (`test-hooks=1`): closes the worker. */
    stopWorker(): Promise<void>;
    clipboardAvailable(): boolean;
    clipboardPut(entry: TransferEntry): Promise<void>;
    clipboardLatest(): TransferEntry | null;
    /** Stops (and restarts) this tab's interval timers, which carry the heartbeat: a background tab, imitated. */
    pauseHeartbeats(): void;
    resumeHeartbeats(): void;
}
