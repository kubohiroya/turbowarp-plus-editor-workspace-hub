// Spike: Yjs converges, but the Scratch block tree can still break.
const Y = require('yjs');
const sync = (a, b) => { Y.applyUpdate(a, Y.encodeStateAsUpdate(b)); Y.applyUpdate(b, Y.encodeStateAsUpdate(a)); };
const seed = (doc, rows) => { const m = doc.getMap('blocks'); for (const [id, parent, next] of rows) { const b = new Y.Map(); b.set('parent', parent); b.set('next', next); m.set(id, b); } };
const dump = d => d.getMap('blocks').toJSON();
const out = {};
{ // delete vs move
  const a = new Y.Doc(), b = new Y.Doc(); seed(a, [['hat', null, 'say'], ['say', 'hat', null], ['other', null, null]]); sync(a, b);
  a.transact(() => { a.getMap('blocks').delete('say'); a.getMap('blocks').get('hat').set('next', null); });
  b.transact(() => { const m = b.getMap('blocks'); m.get('say').set('parent', 'other'); m.get('other').set('next', 'say'); m.get('hat').set('next', null); });
  sync(a, b); const s = dump(a);
  out.deleteVsMove = {converged: JSON.stringify(s) === JSON.stringify(dump(b)), danglingNext: Object.entries(s).filter(([, v]) => v.next && !s[v.next]).map(([k]) => k)};
}
{ // two blocks attached to the same next
  const a = new Y.Doc(), b = new Y.Doc(); seed(a, [['hat', null, null], ['x', null, null], ['y', null, null]]); sync(a, b);
  a.transact(() => { const m = a.getMap('blocks'); m.get('hat').set('next', 'x'); m.get('x').set('parent', 'hat'); });
  b.transact(() => { const m = b.getMap('blocks'); m.get('hat').set('next', 'y'); m.get('y').set('parent', 'hat'); });
  sync(a, b); const s = dump(a);
  out.doubleAttach = {converged: JSON.stringify(s) === JSON.stringify(dump(b)), parentMismatch: Object.entries(s).filter(([k, v]) => v.parent && s[v.parent].next !== k && !Object.values(s[v.parent].inputs || {}).includes(k)).map(([k]) => k)};
}
console.log(JSON.stringify(out, null, 1));
