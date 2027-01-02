// SPDX-License-Identifier: MPL-2.0
//
// CI runs each suite once, validating design IDs on the same test stream (#990).
//   node scripts/id-check.ts --suite node
//   node scripts/id-check.ts --suite browser [--browser chromium|firefox|webkit]   (BROWSER でもよい)
//
// 試験を node:test で走らせ、次のすべてが成り立つときだけ成功する。
// - 詳細設計 13章の段階1の ID（と下の PF）のうち、この組のものが、それぞれちょうど1つある。
// - このパッケージで行う試験は、すべて通る。
// - ほかのリポジトリの ID（PE、TR-05〜09）は数えない（詳細設計 13.10・13.7）。Electron の分は todo である。
// - 環境で行わない BR（test/browser/applicability.ts）は skip である。
// 失敗した試験、足りない・余分な・重複した ID、ID のない試験は、理由を出して失敗にする。
// 設計に ID を足したのに試験を書き忘れる、試験を消す、todo のまま残す、を止めるためのもの。
//
// 段階2（詳細設計 15章）の ID も、このパッケージの分は通ることを期待する（環境を限るものは skip）。
// 骨組みの NotImplementedError（src/not-implemented.ts）で失敗したものは pending と数え、失敗にする。
// ほかのリポジトリの ID（CV・WN・PE）は数えない（詳細設計 15.14）。段階2の試験は test/stage2/ に置き、`npm test`・`npm run test:browser` に含める。

import {run} from 'node:test';
import {readFileSync, readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {skipReason, type BrowserName, type RunContext} from '../test/browser/applicability.ts';
import {isNotImplemented} from '../src/not-implemented.ts';

type Expected = 'pass' | 'todo' | 'skip' | 'pending';
type Outcome = 'pass' | 'todo' | 'skip' | 'fail' | 'pending';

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

const designText = readFileSync(root + 'docs/detailed-design.ja.md', 'utf8');
const idsIn = (section: string) => [...section.matchAll(/^\| ([A-Z]{2}-\d{2}) \|/gm)].map(match => match[1]);
/** The stage 1 test ids of the detailed design, section 13 (the first cell of each table row). */
function designIds(): string[] {
    return idsIn(designText.slice(designText.indexOf('## 13.'), designText.indexOf('## 14.')));
}
/** The test ids of stage 2 (section 15) and co-creation (section 16). CV, WN and PE belong to other repositories. */
function stage2Ids(): string[] {
    const start = designText.indexOf('## 15.');
    return start < 0 ? [] : idsIn(designText.slice(start));
}
const STAGE2_NODE = new Set(['CN', 'UB', 'AS', 'DB', 'EG', 'JN', 'SV', 'RC', 'SU', 'RM', 'CS']);
const STAGE2_BROWSER = new Set(['CP', 'RP', 'BR', 'PF', 'CO', 'LK', 'RO']);
const STAGE2_ELSEWHERE = new Set(['CV', 'WN', 'PE']);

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
            // Tested in other repositories (sections 13.7 and 13.10), so not counted here.
            if (group === 'PE' || (group === 'TR' && number(id) >= 5)) continue;
            expected.set(id, 'pass');
        } else if (group === 'BR') {
            expected.set(id, skipReason(id, context) ? 'skip' : 'pass');
        }
    }
    if (suite === 'node') for (const id of ELECTRON_TODO) expected.set(id, 'todo');
    for (const id of PERFORMANCE[suite]) expected.set(id, 'pass');
    for (const id of stage2Ids()) {
        const group = id.slice(0, 2);
        if (expected.has(id)) throw new Error(`${id} is both a stage 1 and a stage 2 id`);
        if (STAGE2_ELSEWHERE.has(group)) continue;
        if (suite === 'node' && STAGE2_NODE.has(group)) expected.set(id, 'pass');
        else if (suite === 'browser' && STAGE2_BROWSER.has(group)) expected.set(id, skipReason(id, context) ? 'skip' : 'pass');
    }
    return expected;
}

function testFiles(): string[] {
    const dirs = suite === 'node' ? ['test/unit/', 'test/external/', 'test/stage2/unit/'] : ['test/browser/', 'test/stage2/browser/'];
    return dirs.flatMap(dir => readdirSync(root + dir).filter(name => name.endsWith('.test.ts')).map(name => root + dir + name));
}

const ids = designIds();
const expected = expectations(ids);
const outcomes = new Map<string, Outcome[]>();
const problems: string[] = [];
const idOf = (name: string) => /^([A-Z]{2}-\d{2}(?:\/[A-Za-z]+)?) /.exec(name)?.[1];

const stream = run({files: testFiles(), concurrency: suite === 'browser' ? 1 : true, timeout: 120_000});
stream.on('test:stderr', data => process.stderr.write(data.message));
for await (const event of stream) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const data = event.data as {name: string; nesting: number; todo?: unknown; skip?: unknown;
        details: {type?: string; error?: Error & {cause?: unknown; failureType?: string}}};
    if (data.details.type === 'suite') {
        // An after hook can fail after every individual case has passed.
        if (event.type === 'test:fail' && !data.todo && !data.skip) {
            problems.push(`suite failed: ${data.name}: ${data.details.error?.message}`);
        }
        continue;
    }
    const id = idOf(data.name);
    let outcome: Outcome;
    if (data.todo !== undefined && data.todo !== false) outcome = 'todo';
    else if (data.skip !== undefined && data.skip !== false) outcome = 'skip';
    else if (event.type === 'test:pass') outcome = 'pass';
    else if (isNotImplemented(data.details.error?.cause) || isNotImplemented(data.details.error)) outcome = 'pending';
    else outcome = 'fail';
    if (!id) {
        problems.push(`a test without an id (or a file-level failure): "${data.name}" (${outcome})` +
            (outcome === 'fail' ? `: ${String((data.details.error?.cause as Error | undefined)?.message ?? data.details.error?.message).split('\n')[0]}` : ''));
        continue;
    }
    outcomes.set(id, [...(outcomes.get(id) ?? []), outcome]);
    if (outcome === 'fail') {
        const cause = data.details.error?.cause as Error | undefined;
        const message = String(cause?.message ?? data.details.error?.message ?? data.details.error?.failureType).split('\n')[0];
        problems.push(`${id}: failed: ${cause?.name ?? 'Error'}: ${message}`);
    }
}

for (const [id, expectation] of expected) {
    const got = outcomes.get(id) ?? [];
    if (got.length === 0) problems.push(`${id}: missing (expected ${expectation})`);
    else if (got.length > 1) problems.push(`${id}: present ${got.length} times (${got.join(', ')})`);
    else if (got[0] !== expectation && got[0] !== 'fail') {
        problems.push(`${id}: expected ${expectation}, got ${got[0]}`);
    }
}
for (const id of outcomes.keys()) if (!expected.has(id)) problems.push(`${id}: not an expected id of the ${suite} suite`);

const count = (kind: Expected) => [...expected.values()].filter(value => value === kind).length;
const groups = new Map<string, {pass: number; todo: number; skip: number; pending: number}>();
for (const [id, expectation] of expected) {
    const group = id.slice(0, 2) + (id.includes('/') ? id.slice(id.indexOf('/')) : '');
    const counts = groups.get(group) ?? {pass: 0, todo: 0, skip: 0, pending: 0};
    counts[expectation]++;
    groups.set(group, counts);
}
console.log(`id check: suite ${suite}${suite === 'browser' ? ` (${browser}${context.ci ? ', CI' : ''})` : ''}; ` +
    `design ids ${ids.length} + stage 2 ${stage2Ids().length}; expected here: ${count('pass')} pass, ${count('pending')} pending, ` +
    `${count('todo')} todo, ${count('skip')} skip`);
for (const [group, counts] of groups) {
    console.log(`  ${group.padEnd(12)} pass ${counts.pass}  pending ${counts.pending}  todo ${counts.todo}  skip ${counts.skip}`);
}
if (problems.length > 0) {
    console.log(`FAILED: ${problems.length} problem(s)`);
    for (const problem of problems) console.log(`  - ${problem}`);
    process.exitCode = 1;
} else {
    console.log('OK: every id is present once; tests of this package pass; todo and skip as expected.');
}
