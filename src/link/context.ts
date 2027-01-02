// SPDX-License-Identifier: MPL-2.0
//
// 文書ごとの hub の結線と、VM からそれを引く表（詳細設計 5.1・5.5）。`installWorkspaceHub` が登録し、
// 保存の調停（VM を受け取る）と作品フォルダの保存（VM を受け取らない、文書の VM を使う）が引く。

import type {HubTiming, WorkspaceHubFeedback} from '../types.ts';
import type {ConflictDialogDeps} from '../ui/conflict-dialog.ts';
import type {HubClock} from '../worker/hub-core.ts';
import type {EditGateLocks} from './edit-gate.ts';
import type {HubLink} from './hub-link.ts';
import type {ProjectSessionAttachment, ProjectSessionReads} from './project-session.ts';
import type {TransferChannel} from './transfer-channel.ts';

export interface DocumentHub {
    readonly document: Document;
    readonly link: HubLink;
    readonly clock: HubClock;
    readonly timing: HubTiming;
    /** The newest options' locale read and dialog dependencies (a language switch installs again). */
    getLocale(): string;
    dialog?: ConflictDialogDeps;
    feedback?: WorkspaceHubFeedback;
    /** The VM installed last: the one a folder save is for (a tab edits one VM, 4.6). */
    lastVm?: object;
    readonly attachments: Set<ProjectSessionAttachment>;
    channel?: TransferChannel;
    /** Stage 2: the page's Web Locks (the edit lock, 10.9); undefined for a tab that works alone. */
    locks?: EditGateLocks;
    log(message: string, detail?: unknown): void;
}

export interface VmBinding {
    hub: DocumentHub;
    reads: ProjectSessionReads;
}

const documents = new WeakMap<Document, DocumentHub>();
const vms = new WeakMap<object, VmBinding>();

export function documentHub(document: Document | undefined): DocumentHub | undefined {
    return document ? documents.get(document) : undefined;
}

export function setDocumentHub(document: Document, hub: DocumentHub | undefined): void {
    if (hub) documents.set(document, hub);
    else documents.delete(document);
}

export function vmBinding(vm: object | undefined | null): VmBinding | undefined {
    return vm && typeof vm === 'object' ? vms.get(vm) : undefined;
}

export function bindVm(vm: object, binding: VmBinding): void {
    vms.set(vm, binding);
}
