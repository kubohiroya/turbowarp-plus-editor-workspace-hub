// SPDX-License-Identifier: MPL-2.0
//
// 「未実装のため失敗している」ことの検査（#990）。CI はこれを実行する。
//   node scripts/pending-check.ts --suite node
//   node scripts/pending-check.ts --suite browser [--browser chromium|firefox|webkit]   (BROWSER でもよい)
//
// 試験を node:test で走らせ、次のすべてが成り立つときだけ成功する。
// - 詳細設計 13章の段階1の ID（と下の PF）のうち、この組のものが、それぞれちょうど1つある。
// - 実装を待つ試験（pending）は、すべて失敗し、その原因がすべて NotImplementedError である。
// - 別のリポジトリへ移す ID（PE、TR-05〜09）と Electron の分は todo である。
// - 環境で行わない BR（test/browser/applicability.ts）は skip である。
// 通った試験、ほかのエラー、足りない・余分な・重複した ID、ID のない試験は、理由を出して失敗にする。
// 実装が進んで試験が通るようになったら、その ID をここで「pass を期待する」へ移す（または検査をやめて `npm test` にする）。

import {run} from 'node:test';
import {readFileSync, readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {isNotImplemented} from '../src/not-implemented.ts';
import {skipReason, type BrowserName, type RunContext} from '../test/browser/applicability.ts';

type Expected = 'pending' | 'todo' | 'skip';
type Outcome = 'pass' | 'todo' | 'skip' | 'fail-not-implemented' | 'fail-other';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const option = (name: string) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : undefined;
};
const suiteOption = option('suite') ?? 'node';
if (suiteOption !== 'node' && suiteOption !== 'browser') throw new Error(`--suite must be node or browser: ${suiteOption}`);
const suite: 'node' | 'browser' = suiteOption;
const browser = (option('browser') ?? process.env.BROWSER ?? 'chromium') as BrowserName;
const context: RunContext = {browser, ci: !!process.env.CI};
process.env.BROWSER = browser;

/** The stage 1 test ids of the detailed design, section 13 (the first cell of each table row). */
function designIds(): string[] {
    const text = readFileSync(root + 'docs/detailed-design.ja.md', 'utf8');
    const section = text.slice(text.indexOf('## 13.'), text.indexOf('## 14.'));
    return [...section.matchAll(/^\| ([A-Z]{2}-\d{2}) \|/gm)].map(match => match[1]);
}

/** Performance ids from #990 (basic design 11.1, 11.2), outside the 123 of the design. */
const PERFORMANCE = {node: ['PF-03'], browser: ['PF-01', 'PF-02']};
/** Environments of a BR case that stage 1 does not test (Q16): todo in the node suite. */
const ELECTRON_TODO = ['BR-01/Electron', 'BR-10/Electron'];

function expectations(ids: string[]): Map<string, Expected> {
    const expected = new Map<string, Expected>();
    const number = (id: string) => Number(id.slice(3));
    for (const id of ids) {
        const group = id.slice(0, 2);
        if (suite === 'node') {
            if (group === 'BR') continue;
            if (group === 'PE' || (group === 'TR' && number(id) >= 5)) expected.set(id, 'todo');
            else expected.set(id, 'pending');
        } else if (group === 'BR') {
            expected.set(id, skipReason(id, context) ? 'skip' : 'pending');
        }
    }
    if (suite === 'node') for (const id of ELECTRON_TODO) expected.set(id, 'todo');
    for (const id of PERFORMANCE[suite]) expected.set(id, 'pending');
    return expected;
}

function testFiles(): string[] {
    const dirs = suite === 'node' ? ['test/unit/', 'test/external/'] : ['test/browser/'];
    return dirs.flatMap(dir => readdirSync(root + dir).filter(name => name.endsWith('.test.ts')).map(name => root + dir + name));
}

const ids = designIds();
const expected = expectations(ids);
const outcomes = new Map<string, Outcome[]>();
const problems: string[] = [];
const idOf = (name: string) => /^([A-Z]{2}-\d{2}(?:\/[A-Za-z]+)?) /.exec(name)?.[1];

const stream = run({files: testFiles(), concurrency: suite === 'browser' ? 1 : true, timeout: 120_000});
stream.on('test:stderr', () => {});
for await (const event of stream) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const data = event.data as {name: string; nesting: number; todo?: unknown; skip?: unknown;
        details: {type?: string; error?: Error & {cause?: unknown; failureType?: string}}};
    if (data.details.type === 'suite') continue;
    const id = idOf(data.name);
    let outcome: Outcome;
    if (data.todo !== undefined && data.todo !== false) outcome = 'todo';
    else if (data.skip !== undefined && data.skip !== false) outcome = 'skip';
    else if (event.type === 'test:pass') outcome = 'pass';
    else outcome = isNotImplemented(data.details.error?.cause) ? 'fail-not-implemented' : 'fail-other';
    if (!id) {
        problems.push(`a test without an id (or a file-level failure): "${data.name}" (${outcome})` +
            (outcome === 'fail-other' ? `: ${String((data.details.error?.cause as Error | undefined)?.message ?? data.details.error?.message).split('\n')[0]}` : ''));
        continue;
    }
    outcomes.set(id, [...(outcomes.get(id) ?? []), outcome]);
    if (outcome === 'fail-other') {
        const cause = data.details.error?.cause as Error | undefined;
        const message = String(cause?.message ?? data.details.error?.message ?? data.details.error?.failureType).split('\n')[0];
        problems.push(`${id}: failed with something other than NotImplementedError: ${cause?.name ?? 'Error'}: ${message}`);
    }
}

const want: Record<Expected, Outcome> = {pending: 'fail-not-implemented', todo: 'todo', skip: 'skip'};
for (const [id, expectation] of expected) {
    const got = outcomes.get(id) ?? [];
    if (got.length === 0) problems.push(`${id}: missing (expected ${expectation})`);
    else if (got.length > 1) problems.push(`${id}: present ${got.length} times (${got.join(', ')})`);
    else if (got[0] !== want[expectation] && got[0] !== 'fail-other') {
        problems.push(`${id}: expected ${expectation}, got ${got[0] === 'pass' ? 'a pass (implemented? move it out of pending)' : got[0]}`);
    }
}
for (const id of outcomes.keys()) if (!expected.has(id)) problems.push(`${id}: not an expected id of the ${suite} suite`);

const count = (kind: Expected) => [...expected.values()].filter(value => value === kind).length;
const groups = new Map<string, {pending: number; todo: number; skip: number}>();
for (const [id, expectation] of expected) {
    const group = id.slice(0, 2) + (id.includes('/') ? id.slice(id.indexOf('/')) : '');
    const counts = groups.get(group) ?? {pending: 0, todo: 0, skip: 0};
    counts[expectation]++;
    groups.set(group, counts);
}
console.log(`pending check: suite ${suite}${suite === 'browser' ? ` (${browser}${context.ci ? ', CI' : ''})` : ''}; ` +
    `design ids ${ids.length}; expected here: ${count('pending')} pending, ${count('todo')} todo, ${count('skip')} skip`);
for (const [group, counts] of groups) console.log(`  ${group.padEnd(12)} pending ${counts.pending}  todo ${counts.todo}  skip ${counts.skip}`);
if (problems.length > 0) {
    console.log(`FAILED: ${problems.length} problem(s)`);
    for (const problem of problems) console.log(`  - ${problem}`);
    process.exitCode = 1;
} else {
    console.log('OK: every pending test failed with NotImplementedError only; todo and skip as expected.');
}
