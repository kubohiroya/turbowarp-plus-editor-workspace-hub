// Spike only: the tab's link to the worker, kept alive by a heartbeat.
//
// The browser may end the SharedWorker and start a new one (WebKit appeared to do so in CI). Calls on the
// old port then never answer, and the worker no longer knows the tab. Every tab sends a heartbeat once a
// second (a hidden tab's timer may be slowed by the browser; it beats again at the latest when it is
// shown). When no answer comes within 2 seconds, or the answer comes from a new worker (another epoch),
// the tab connects again, registers again and runs its reconnect steps (catch up with the project,
// subscribe again, claim the right to edit again if it has it).
//
// `hub` retries a call that was cut off by a lost worker once the tab has connected again. Calls that
// change the project carry a request id, so the worker ignores one it has already applied.
self.connectHub = ({tabId, beatMs = 1000, timeoutMs = 2000}) => {
  const LOST = new Error('worker lost');
  let remote = null;
  let epoch = null;
  let lostReject = null;
  let lost = null;
  let reconnecting = null;
  let connecting = null;
  const steps = [];
  const reconnects = [];
  const beats = {sent: 0, late: 0, paused: false};
  const newLost = () => { lost = new Promise((_, reject) => { lostReject = reject; }); lost.catch(() => {}); };
  const timeout = (p, ms) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

  const connect = async () => {
    for (;;) {
      remote = Comlink.wrap(new SharedWorker('hub.js', {name: 'hub'}).port);
      try { epoch = await timeout(remote.register(tabId), timeoutMs); return; } catch { /* the old worker is still closing: try again */ }
    }
  };
  const reconnect = reason => {
    if (reconnecting) return reconnecting;
    const started = Date.now();
    reconnecting = (async () => {
      const before = epoch;
      lostReject(LOST); newLost();
      connecting = connect();
      await connecting;
      connecting = null;
      // The steps may call the worker themselves (through `hub`): calls wait only for the connection.
      for (const step of steps) await step(remote);
      reconnects.push({reason, at: started, ms: Date.now() - started, newWorker: epoch !== before});
    })().finally(() => { reconnecting = null; });
    return reconnecting;
  };
  // Every call goes to the worker connected now; a call cut off by a lost worker is sent again.
  const hub = new Proxy({}, {get: (_, name) => (name === 'then' ? undefined : async (...args) => {
    for (;;) {
      if (connecting) await connecting;
      try { return await Promise.race([remote[name](...args), lost]); } catch (e) { if (e !== LOST) throw e; }
    }
  })});
  // One heartbeat at a time, and only for the worker connected now: a late answer from (or a timeout on)
  // a worker already replaced must not start another reconnect.
  let beating = false;
  const beat = async () => {
    if (reconnecting || beating || beats.paused) return;
    beating = true;
    beats.sent++;
    const to = remote;
    try {
      const answer = await timeout(to.heartbeat(tabId, link.info ? link.info() : null), timeoutMs);
      if (to === remote && answer.epoch !== epoch) await reconnect('new worker');
      // The worker took this tab for gone (its heartbeat was silent too long): register and catch up again.
      else if (to === remote && answer.known === false) await reconnect('forgotten');
    } catch {
      if (to === remote) { beats.late++; await reconnect('no answer'); }
    } finally {
      beating = false;
    }
  };
  const ready = (async () => {
    newLost();
    await connect();
    setInterval(beat, beatMs);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') beat(); });
    // Say goodbye when the page goes away; the Web Lock and the heartbeat cover a tab that cannot.
    window.addEventListener('pagehide', () => { try { remote.bye(tabId); } catch {} });
  })();
  const link = {hub, ready, onReconnect: step => steps.push(step), reconnects, beats, raw: () => remote, epoch: () => epoch, reconnect, info: null};
  return link;
};
