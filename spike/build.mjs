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
const sb = new URL('../node_modules/scratch-blocks/', import.meta.url).pathname;
for (const f of ['blockly_compressed_vertical.js', 'blocks_compressed.js', 'blocks_compressed_vertical.js', 'msg/messages.js']) cpSync(sb + f, www + 'scratch-blocks/' + f);
cpSync(sb + 'media', www + 'scratch-blocks/media', {recursive: true});
cpSync(new URL('../node_modules/comlink/dist/umd/comlink.js', import.meta.url).pathname, www + 'comlink.js');
