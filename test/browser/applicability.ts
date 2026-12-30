// SPDX-License-Identifier: MPL-2.0
//
// BR の試験のうち、決まった環境でだけ行うもの（詳細設計 13.9）。試験と `scripts/id-check.ts` の両方が読む。
// ここにない ID は、Chromium・Firefox・WebKit のすべてで行う。

export type BrowserName = 'chromium' | 'firefox' | 'webkit';

export interface RunContext {
    browser: BrowserName;
    /** GitHub Actions sets CI=true. */
    ci: boolean;
}

export const onlyIn: Record<string, {when(context: RunContext): boolean; reason: string}> = {
    'BR-03': {
        when: ({browser, ci}) => browser === 'chromium' && !ci,
        reason: 'クラッシュのロックでの検知はローカルの Chromium だけ（CI の headless shell では起きない）'
    },
    'BR-05': {when: ({browser}) => browser === 'chromium', reason: 'ファイルのハンドルを Worker に渡す S1 が前提（Chromium）'},
    'BR-06': {when: ({browser}) => browser === 'webkit', reason: 'タブを閉じると Worker も終わる WebKit の場合'},
    'BR-10': {when: ({browser}) => browser === 'chromium', reason: 'S1：ハンドルを Worker のメモリに持つ（Chromium。Electron は Q16 で段階1の対象外）'},
    'BR-16': {when: ({browser}) => browser === 'chromium', reason: 'ファイルのハンドル（OPFS）を Worker に渡す S1 が前提（Chromium、詳細設計 15.12）'},
    'BR-23': {when: ({browser}) => browser === 'chromium', reason: 'ファイルのハンドル（OPFS）を Worker に渡す S1 が前提（Chromium、詳細設計 15.12）'},
    'BR-24': {when: ({browser}) => browser === 'chromium', reason: 'ファイルのハンドル（OPFS）を Worker に渡す S1 が前提（Chromium、詳細設計 15.12）'},
    'BR-25': {when: ({browser}) => browser === 'chromium', reason: 'ファイルのハンドル（OPFS）を Worker に渡す S1 が前提（Chromium、詳細設計 15.12）'}
};

/** Groups of stage 2 that run in one browser only (detailed design 15): the real scratch-vm and scratch-blocks. */
export const onlyInGroup: Record<string, {when(context: RunContext): boolean; reason: string}> = {
    CP: {when: ({browser}) => browser === 'chromium', reason: '実際の scratch-vm と scratch-blocks での捕捉（Chromium、詳細設計 15章）'},
    CO: {when: ({browser}) => browser === 'chromium', reason: '実際の scratch-vm と scratch-blocks での共同編集（Chromium、詳細設計 16章）'},
    LK: {when: ({browser}) => browser === 'chromium', reason: '実際の scratch-vm と scratch-blocks での編集の止め方（Chromium、詳細設計 16章）'},
    RP: {when: ({browser}) => browser === 'chromium', reason: '実際の scratch-vm と scratch-blocks での反映（Chromium、詳細設計 15章）'}
};

/** The skip reason of `id` in `context`, or false when the test runs there. */
export function skipReason(id: string, context: RunContext): string | false {
    const rule = onlyIn[id] ?? onlyInGroup[id.slice(0, 2)];
    return rule && !rule.when(context) ? `${context.browser}${context.ci ? '（CI）' : ''}では行わない：${rule.reason}` : false;
}

export function runContext(): RunContext {
    const browser = (process.env.BROWSER ?? 'chromium') as BrowserName;
    if (!['chromium', 'firefox', 'webkit'].includes(browser)) throw new Error(`BROWSER must be chromium, firefox or webkit: ${browser}`);
    return {browser, ci: !!process.env.CI};
}
