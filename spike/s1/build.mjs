// Bundles the S1 page and SharedWorker with comlink into spike/s1/www.
import {build} from 'esbuild';
import {copyFileSync, mkdirSync} from 'node:fs';
const here = new URL('./', import.meta.url).pathname, www = here + 'www/';
mkdirSync(www, {recursive: true});
for (const [entry, out] of [['worker.mjs', 's1-worker.js'], ['page.mjs', 's1-page.js']])
  await build({entryPoints: [here + entry], bundle: true, platform: 'browser', format: 'iife', outfile: www + out, logLevel: 'warning'});
copyFileSync(here + 'index.html', www + 'index.html');
