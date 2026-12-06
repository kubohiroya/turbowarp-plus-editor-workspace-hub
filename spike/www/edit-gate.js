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
//
// A tab and the windows it opened (the stage or the code in a separate window, which run in the tab and
// use its VM) are one unit: the tab takes input while any of them is shown and focused. Moving the focus
// between them passes through a moment where none has it, so losing the focus is acted on only when no
// window of the tab has it `graceMs` later.
self.installEditGate = ({hub, projectId, tabId, applied, drain, endGesture, onChange = () => {}, graceMs = 50}) => {
  const lockName = 'edit:' + projectId;
  let state = 'idle'; // idle | waiting | editable | releasing
  let abort = null;
  let releaseLock = null;
  const windows = new Set([window]);
  const focused = w => { try { return !w.closed && w.document.visibilityState === 'visible' && w.document.hasFocus(); } catch { return false; } };
  const active = () => [...windows].some(focused);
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
  let lossCheck = null;
  const update = () => {
    if (active()) { clearTimeout(lossCheck); lossCheck = null; acquire(); return; }
    if (lossCheck) return;
    lossCheck = setTimeout(() => { lossCheck = null; if (!active()) release(); }, graceMs);
  };

  // Stop user input before anything on the page sees it, in the tab and in each window it opened.
  const blocked = [];
  const stop = e => {
    if (state === 'editable') return;
    e.preventDefault(); e.stopImmediatePropagation();
    blocked.push(e.type);
  };
  const inputs = ['pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup', 'mousemove', 'click', 'dblclick',
    'contextmenu', 'touchstart', 'touchmove', 'touchend', 'wheel', 'keydown', 'keyup', 'keypress', 'beforeinput', 'input',
    'paste', 'cut', 'copy', 'dragstart', 'dragover', 'drop'];
  const watch = w => {
    for (const type of ['focus', 'blur', 'pageshow', 'pagehide']) w.addEventListener(type, update);
    w.document.addEventListener('visibilitychange', update);
    for (const type of inputs) w.addEventListener(type, stop, {capture: true, passive: false});
  };
  watch(window);
  // A window this tab opened (call once its document has loaded). It leaves the unit when it closes.
  const attachWindow = w => {
    if (windows.has(w)) return;
    windows.add(w);
    watch(w);
    w.addEventListener('pagehide', () => { windows.delete(w); update(); });
    update();
  };
  show(false);
  update();
  return {editable: () => state === 'editable', state: () => state, log, blocked, update, attachWindow, windows: () => windows.size};
};
