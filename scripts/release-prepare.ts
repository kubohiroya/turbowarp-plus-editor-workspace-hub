// SPDX-License-Identifier: MPL-2.0
//
// リリースの準備（turbowarp-plus-packages の release executor が、package.json の版を上げたあとに呼ぶ）：
// src/version.ts の PACKAGE_VERSION を package.json の版に合わせる。scripts/build.ts は両者が違うと止まる。
// 何度実行しても同じ結果になる。
//   node scripts/release-prepare.ts

import {readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = (JSON.parse(readFileSync(`${root}package.json`, 'utf8')) as {version: string}).version;
const path = `${root}src/version.ts`;
const before = readFileSync(path, 'utf8');
const pattern = /export const PACKAGE_VERSION = '[^']*';/u;
if (!pattern.test(before)) throw new Error('src/version.ts has no PACKAGE_VERSION constant to update');
const after = before.replace(pattern, `export const PACKAGE_VERSION = '${version}';`);
if (after !== before) writeFileSync(path, after);
