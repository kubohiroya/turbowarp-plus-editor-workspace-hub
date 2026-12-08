// SPDX-License-Identifier: MPL-2.0
//
// The package version, sent as `clientVersion` and `workerVersion` (diagnostics only). `scripts/build.ts` refuses to
// build when it differs from package.json, so a release cannot ship a stale number.

export const PACKAGE_VERSION = '0.1.0';
