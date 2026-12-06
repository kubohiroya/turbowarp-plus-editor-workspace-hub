// Spike only: a tab takes the user's input only while it is the shown, focused tab, and only once every
// change made in the tab used before has reached the worker and been applied here.
//
// The right to edit a project is a Web Lock ('edit:<project>'), so at most one tab has it.
// - When the tab becomes shown and focused, it asks for the lock. Once granted, it waits until it has
//   applied every change the worker has, and only then takes input.
// - When it stops being shown or focused, it stops taking input at once, ends any drag, waits until its
//   changes have been sent and the worker has answered, and only then lets the lock go.
// So the next tab cannot take input while a change from the previous one is still on its way.
// Input that arrives while the tab cannot edit (pointer, keys, wheel, clipboard, drag and drop) is
// stopped before the page sees it. A click that focuses the tab is stopped too: the next one is taken.
self.installEditGate = ({hub, projectId, tabId, applied, drain, endGesture, onChange = () => {}}) => {
  const lockName = 'edit:' + projectId;
  let state = 'idle'; // idle | waiting | editable | releasing
  let abort = null;
  let releaseLock = null;
  const active = () => document.visibilityState === 'visible' && document.hasFocus();
  const show = editable => { document.documentElement.dataset.editable = editable; onChange(editable); };
  const log = [];
  const note = what => log.push({what, at: Date.now(), version: applied()});

  const acquire = () => {
    if (state !== 'idle') return;
    state = 'waiting'; note('ask');
    abort = new AbortController();
    navigator.locks.request(lockName, {signal: abort.signal}, () => new Promise(async resolve => {
      releaseLock = resolve;
      note('granted');
      // Catch up with every change the worker has (sent by the tab that had the lock before).
      const target = await hub.version(projectId);
      while (applied() < target) await new Promise(r => setTimeout(r, 5));
      if (!active()) { state = 'releasing'; return finishRelease(); }
      await hub.claimEdit(projectId, tabId);
      state = 'editable'; note('editable'); show(true);
      if (!active()) release();
    })).catch(() => { if (state === 'waiting') state = 'idle'; });
  };
  const finishRelease = async () => {
    await hub.releaseEdit(projectId, tabId);
    const r = releaseLock; releaseLock = null; state = 'idle'; note('released'); r();
    if (active()) acquire();
  };
  const release = async () => {
    if (state === 'waiting' && !releaseLock) { abort.abort(); state = 'idle'; return; }
    if (state !== 'editable') return; // still catching up: the lock callback checks active() itself
    state = 'releasing'; note('stop input'); show(false);
    endGesture();
    await drain();
    note('drained');
    await finishRelease();
  };
  const update = () => (active() ? acquire() : release());
  for (const type of ['focus', 'blur', 'pageshow', 'pagehide']) window.addEventListener(type, update);
  document.addEventListener('visibilitychange', update);

  // Stop user input before anything on the page sees it.
  const blocked = [];
  const stop = e => {
    if (state === 'editable') return;
    e.preventDefault(); e.stopImmediatePropagation();
    blocked.push(e.type);
  };
  for (const type of ['pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup', 'mousemove', 'click', 'dblclick',
    'contextmenu', 'touchstart', 'touchmove', 'touchend', 'wheel', 'keydown', 'keyup', 'keypress', 'beforeinput', 'input',
    'paste', 'cut', 'copy', 'dragstart', 'dragover', 'drop']) {
    window.addEventListener(type, stop, {capture: true, passive: false});
  }
  show(false);
  update();
  return {editable: () => state === 'editable', state: () => state, log, blocked, update};
};
