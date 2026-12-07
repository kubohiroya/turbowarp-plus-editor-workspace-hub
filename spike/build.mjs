// Bundles the pinned scratch-vm and copies scratch-blocks / comlink / yjs for the browser spike.
import {build} from 'esbuild';
import {cpSync, mkdirSync} from 'node:fs';
const www = new URL('./www/', import.meta.url).pathname;
mkdirSync(www, {recursive: true});
const stubs = {
  name: 'stubs',
  setup(b) {
    // webpack-only loader requests (fonts etc.) are not needed to edit blocks.
    b.onResolve({filter: /!/}, a => ({path: a.path, namespace: 'stub'}));
    b.onResolve({filter: /^(stream|fs|path|crypto|module)$/}, a => ({path: a.path, namespace: 'stub'}));
    b.onLoad({filter: /.*/, namespace: 'stub'}, () => ({contents: 'module.exports = "";', loader: 'js'}));
  }
};
await build({
  entryPoints: [new URL('./vm-entry.cjs', import.meta.url).pathname],
  bundle: true, platform: 'browser', format: 'iife', outfile: www + 'scratch-vm.js',
  define: {global: 'globalThis', 'process.env.NODE_ENV': '"production"'},
  loader: {'.png': 'dataurl', '.svg': 'text', '.wav': 'binary', '.mp3': 'binary'},
  plugins: [stubs], logLevel: 'warning', logLimit: 3
});
await build({
  entryPoints: [new URL('./hub-entry.mjs', import.meta.url).pathname],
  bundle: true, platform: 'browser', format: 'iife', outfile: www + 'yjs.js', logLevel: 'warning'
});
await build({
  entryPoints: [new URL('./actor-state-entry.mjs', import.meta.url).pathname],
  bundle: true, platform: 'browser', format: 'iife', outfile: www + 'actor-state-libs.js', logLevel: 'warning'
});
const sb = new URL('../node_modules/scratch-blocks/', import.meta.url).pathname;
for (const f of ['blockly_compressed_vertical.js', 'blocks_compressed.js', 'blocks_compressed_vertical.js', 'msg/messages.js']) cpSync(sb + f, www + 'scratch-blocks/' + f);
cpSync(sb + 'media', www + 'scratch-blocks/media', {recursive: true});
cpSync(new URL('../node_modules/comlink/dist/umd/comlink.js', import.meta.url).pathname, www + 'comlink.js');
// The Plus Editor's breakpoints (turbowarp-plus-editor-workbench, MPL-2.0), at a fixed commit, to see how
// they behave when another tab changes the marked blocks. The file imports nothing.
const breakpointsCommit = '24f17db699dc1505259d3e1cb57c67ce7318fbec';
const source = await (await fetch(`https://raw.githubusercontent.com/kubohiroya/turbowarp-plus-editor-workbench/${breakpointsCommit}/src/debugger-breakpoints.ts`)).text();
await build({
  stdin: {contents: source, loader: 'ts', sourcefile: 'debugger-breakpoints.ts'},
  bundle: false, format: 'iife', globalName: 'debuggerBreakpoints', outfile: www + 'debugger-breakpoints.js', logLevel: 'warning'
});
