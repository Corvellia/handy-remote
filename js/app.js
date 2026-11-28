import { HandyApi, DemoApi, DEFAULT_BASE, describeError } from './api.js';
import { MoveBuffer } from './mover.js';
import { loadLoops, saveLoops, simplify, buildCycle, posAt, nextCorner, svgPath, uid, valid } from './loops.js';

const CFG = window.HANDY_CONFIG || {};
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

/* ------------------------------------------------------------------ storage / settings */
const LS = {
  get(k, d = '') { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
const DEFAULTS = { appId: '', baseUrl: '', rate: 8, minFull: 300, lo: 0, hi: 100, invert: false, seam: true, wake: true, speed: 1, showLog: false, xpScale: 1, lowLatency: true, deviceLoops: true, moveBuffer: 6, maxCatch: 1.4 };
const s = Object.assign({}, DEFAULTS, (() => { try { return JSON.parse(LS.get('handy.settings', '{}')); } catch { return {}; } })());
if (s.lowLatency === undefined) s.lowLatency = true;
if (s.deviceLoops === undefined) s.deviceLoops = true;
const persist = () => LS.set('handy.settings', JSON.stringify(s));
const mover = new MoveBuffer({ size: s.moveBuffer, maxCatch: s.maxCatch });
const player = { timer: null, nextAt: 0 };

/* ------------------------------------------------------------------ app state */
const app = {
  api: null, status: 'off', modeOk: false, loops: loadLoops(), play: null, pollTimer: null, keepTimer: null, wakeLock: null, demo: false,
  rec: { state: 'idle', t0: 0, pts: [], lastP: 0, lastT: 0, timer: null },
  pad: { ptr: null, p: 0.5, dragging: false },
  motion: { t: 0, p: 0.5, v: 0 },
  log: [],
};

function toast(msg, err = false, ms = 3200) {
  const t = $('toast'); t.textContent = msg; t.className = 'show' + (err ? ' err' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.className = ''; }, ms);
}
function setConnMsg(text, isErr = false) {
  const el = $('connMsg'); el.textContent = text || ''; el.classList.toggle('err', !!isErr);
}

const lo = () => s.lo / 100, hi = () => s.hi / 100;
const toDevice = (p) => lo() + (s.invert ? 1 - p : p) * (hi() - lo());
const toPad = (d) => { const q = clamp((d - lo()) / Math.max(0.0001, hi() - lo()), 0, 1); return s.invert ? 1 - q : q; };

function syncAppId(from) {
  const v = (from === 'main' ? $('appIdMain') : $('appId')).value.trim();
  s.appId = v; persist();
  const other = from === 'main' ? $('appId') : $('appIdMain');
  if (other && other.value.trim() !== v) other.value = v;
  if (app.api && app.api.appId !== undefined) app.api.appId = v;
}

/* ------------------------------------------------------------------ command sender (rate-limited, coalescing, pipelined) */
const sender = {
  penalty: 1, okCount: 0, inflight: 0, pending: null, timer: null, lastSendAt: 0, cmd: null, fails: 0, lat: 0, lastRateToast: 0,
  get low() { return !!s.lowLatency; },
  get maxInflight() { return this.low ? 2 : 1; },
  get rate() { return this.low ? Math.max(s.rate, 12) : s.rate; },
  get interval() { return (1000 / this.rate) * this.penalty; },
  get tMul() { return this.low ? 1.08 : 1.3; },
  reset() { clearTimeout(this.timer); this.timer = null; this.pending = null; this.inflight = 0; resetMover(); },
  estimate() {
    if (!this.cmd) return null;
    const c = this.cmd; const f = c.dur > 0 ? clamp((now() - c.at) / c.dur, 0, 1) : 1;
    return c.from + (c.to - c.from) * f;
  },
  clampDur(pos, dur) {
    const from = this.estimate();
    const travel = from == null ? 1 : Math.abs(pos - from);
    return Math.max(dur, travel * s.minFull);
  },
  // burst = several moves are queued: allow a shorter gap (half the normal interval, never below 40 ms) so quick strokes stay as drawn
  readyIn(burst) {
    const gap = burst ? Math.max(40, this.interval * 0.5) : this.interval;
    const wait = Math.max(0, this.lastSendAt + gap - now());
    if (this.inflight >= this.maxInflight) return Math.max(wait, 8);
    return wait;
  },
  send(pos, dur) { this.pending = { pos, dur }; this.pump(); },
  pump() {
    if (this.inflight >= this.maxInflight || !this.pending || !app.api) return;
    const w = this.readyIn();
    if (w > 0) { if (!this.timer) this.timer = setTimeout(() => { this.timer = null; this.pump(); }, w); return; }
    const p = this.pending; this.pending = null; this.dispatch(p.pos, p.dur);
  },
  dispatch(pos, dur) {
    const d = this.clampDur(pos, dur);
    const from = this.estimate();
    this.cmd = { from: from == null ? pos : from, to: pos, dur: d, at: now() };
    this.lastSendAt = now(); this.inflight++;
    onCommand(pos, d);
    const api = app.api;
    (async () => {
      if (!app.modeOk) { const m = await api.setMode(2); app.modeOk = m.ok; }
      const r = await api.xpt(pos, d, false);
      this.inflight = Math.max(0, this.inflight - 1);
      if (api === app.api) this.handle(r);
      this.pump();
    })();
    return d;
  },
  handle(r) {
    if (r.ok) {
      this.fails = 0; this.okCount++; this.lat = this.lat ? this.lat * 0.75 + r.latency * 0.25 : r.latency;
      showLatency();
      if (this.penalty > 1 && this.okCount % 25 === 0) this.penalty = Math.max(1, this.penalty * 0.9);
      return;
    }
    const k = r.error && r.error.kind;
    if (k === 'rate') {
      this.penalty = Math.min(8, this.penalty * 1.6);
      if (now() - this.lastRateToast > 5000) { this.lastRateToast = now(); toast(`API rate limit hit – slowing to ${(1000 / this.interval).toFixed(1)} commands/s`); }
    } else if (k === 'auth') { fatal(describeError(r) || 'The Handy API rejected the Application ID.'); }
    else if (k === 'offline') { linkDown('Handy went offline'); }
    else if (++this.fails >= 4) { this.fails = 0; stopAll(true); setStatus('err', 'Connection problem'); toast('Lost contact with the Handy API – stopped. Tap Connect to retry.', true); }
  },
};

function showLatency() {
  const rtt = Math.round(sender.lat || 0);
  const bits = [];
  if (rtt) bits.push(`API ${rtt} ms`);
  if (s.lowLatency && rtt) bits.push(`lead ${(clamp(rtt, 40, 220) * 0.5) | 0} ms`);
  if (app.play && app.play.mode === 'hsp') bits.push('on device');
  else if (app.status === 'on') {
    const st = mover.stats();
    let b = `buf ${st.turns}/${st.size}`;
    if (st.f > 1.001 && st.turns > st.size) b += ` ×${st.f.toFixed(2)}`;
    if (st.dropped) b += ` drop ${st.dropped}`;
    bits.push(b);
  }
  $('latency').textContent = bits.join(' · ');
}

function onCommand(devPos, dur) {
  const p = toPad(devPos);
  const g = $('ghost'); g.style.transitionDuration = `${Math.round(dur)}ms`; g.style.setProperty('--g', p);
  if (app.play && app.play.mode !== 'hsp') {
    const h = $('handle'); h.classList.remove('idle'); h.style.transition = `top ${Math.round(dur)}ms linear`; h.style.setProperty('--p', p); showReadout(devPos);
  }
}

/* ------------------------------------------------------------------ connection */
function setStatus(kind, text) {
  app.status = kind;
  const el = $('status'); el.className = 'pill ' + { off: 'off', on: 'on', wait: 'wait', err: 'err', busy: 'wait' }[kind]; el.textContent = text;
  const connected = kind === 'on';
  $('btnConnect').textContent = kind === 'off' || kind === 'err' ? 'Connect' : 'Disconnect';
  $('btnConnect').classList.toggle('live', !(kind === 'off' || kind === 'err'));
  $('pad').classList.toggle('disabled', !connected && app.rec.state === 'idle');
  $('hint').textContent = connected ? (app.demo ? 'Demo mode – no real device' : '') : 'Connect first, then slide your finger up and down';
  if (!connected) $('latency').textContent = '';
}

function makeApi(key) {
  const onLog = (method, path, body, out) => {
    const line = `${new Date().toLocaleTimeString()} ${method} ${path} ${out.ok ? 'OK' : ((out.error && out.error.kind) + ' ' + (out.error && out.error.message))} ${Math.round(out.latency)}ms${body ? ' ' + JSON.stringify(body) : ''}`;
    app.log.push(line); if (app.log.length > 80) app.log.shift();
    if (s.showLog && !$('settings').hidden) renderLog();
  };
  if (key.toLowerCase() === 'demo') { app.demo = true; return new DemoApi({ onLog }); }
  app.demo = false;
  return new HandyApi({ baseUrl: s.baseUrl || CFG.baseUrl || DEFAULT_BASE, appId: s.appId || CFG.appId, key, onLog, xpScale: s.xpScale });
}

function maybeWarnKeyShape(appId) {
  if (!appId) return '';
  if (/^chref:/i.test(appId) || /^cid:/i.test(appId)) return 'That looks like a channel reference, not an Application ID. Paste the Application ID from user.handyfeeling.com → API tokens.';
  if (/^[A-Za-z0-9]{5,10}$/.test(appId) && appId.length <= 10) return 'That value is short, like a connection key. The Application ID is a separate token from the API tokens page (not a Channel API key).';
  return '';
}

async function connect() {
  const key = $('key').value.trim();
  const appId = ($('appIdMain') && $('appIdMain').value.trim()) || s.appId || CFG.appId || '';
  if ($('appIdMain')) syncAppId('main');
  if (!key) { setConnMsg('Enter your Handy connection key.'); $('key').focus(); return; }
  if (key.toLowerCase() !== 'demo' && !/^[A-Za-z0-9]{5,64}$/.test(key) && !/^chref:/i.test(key)) {
    setConnMsg('Connection keys are 5–64 letters/numbers.'); return;
  }
  LS.set('handy.key', key);
  if (key.toLowerCase() !== 'demo' && !appId) {
    setConnMsg('Enter your Application ID below, then tap Connect. Get it at user.handyfeeling.com → API tokens → Application ID (not a Channel API key).', true);
    $('appIdMain').focus();
    setStatus('err', 'Need Application ID');
    return;
  }
  const shape = maybeWarnKeyShape(appId);
  disconnect(true);
  app.api = makeApi(key); app.modeOk = false;
  setStatus('busy', 'Connecting…'); setConnMsg(shape);
  const api = app.api;
  const r = await api.connected();
  if (api !== app.api) return;
  if (!r.ok) {
    if (r.error && r.error.kind === 'auth') return fatal(describeError(r));
    if (r.error && (r.error.kind === 'network' || r.error.kind === 'timeout')) {
      setStatus('err', 'No internet'); setConnMsg('Could not reach the Handy API. Check the iPad\'s connection.', true); app.api = null; return;
    }
    setStatus('err', 'Error'); setConnMsg(describeError(r) || (r.error && r.error.message) || 'Request failed', true); app.api = null; return;
  }
  if (r.result && r.result.connected) await linkUp(); else linkDown('Handy is offline – is it powered on and in Wi-Fi mode?', true);
  schedulePoll();
  startKeepAlive();
}

async function linkUp() {
  const api = app.api;
  setStatus('on', 'Connected');
  const [info, mode, st] = await Promise.all([api.info(), api.setMode(2), api.sliderState()]);
  if (api !== app.api) return;
  app.modeOk = mode.ok;
  if (st.ok && st.result && typeof st.result.position === 'number') {
    sender.cmd = { from: st.result.position, to: st.result.position, dur: 0, at: now() };
    $('ghost').style.transitionDuration = '0ms'; $('ghost').style.setProperty('--g', toPad(st.result.position));
    if (!app.pad.dragging) { app.pad.p = toPad(st.result.position); drawHandle(app.pad.p, true); }
  } else sender.cmd = null;
  const bits = [];
  if (info.ok && info.result) {
    const i = info.result; const fw = i.fw_version || '?';
    bits.push(`${i.hw_model_name || 'Handy'} · firmware ${fw}`);
    if (parseInt(fw, 10) < 4) bits.push('needs firmware 4 for API v3 – update in Handyverse');
  }
  setConnMsg(bits.join(' — '));
  acquireWake();
  toast(app.demo ? 'Demo mode on' : 'Connected to your Handy');
  // Clock sync in the background (needed for on-device loop playback)
  if (api.clock && api.clock.sync) api.clock.sync(8).then(() => showLatency()).catch(() => {});
}

function linkDown(msg, quiet) {
  stopLoop(); sender.reset();
  setStatus('wait', 'Handy offline'); setConnMsg(msg, true);
  if (!quiet) toast(msg, true);
}

function fatal(msg) {
  stopAll(true); clearTimeout(app.pollTimer); stopKeepAlive(); app.api = null; releaseWake();
  setStatus('err', 'Auth error'); setConnMsg(msg, true); toast('Auth error – see the message under Connect', true, 5000);
  if ($('appIdMain')) $('appIdMain').focus();
}

function disconnect(silent) {
  stopAll(true); clearTimeout(app.pollTimer); app.pollTimer = null; stopKeepAlive(); app.api = null; app.modeOk = false; app.demo = false; releaseWake();
  setStatus('off', 'Disconnected'); if (!silent) { setConnMsg(''); toast('Disconnected'); }
}

function schedulePoll() {
  clearTimeout(app.pollTimer);
  const api = app.api; if (!api) return;
  app.pollTimer = setTimeout(async () => {
    if (api !== app.api) return;
    if (document.hidden) { schedulePoll(); return; }
    const r = await api.connected();
    if (api !== app.api) return;
    if (r.ok && r.result && r.result.connected) { if (app.status !== 'on') await linkUp(); }
    else if (r.ok) { if (app.status === 'on') linkDown('Handy went offline'); }
    else if (r.error && r.error.kind === 'auth') return fatal(describeError(r));
    schedulePoll();
  }, app.status === 'on' ? 15000 : 4000);
}

function startKeepAlive() {
  stopKeepAlive();
  const tick = async () => {
    const api = app.api;
    if (!api || document.hidden) return;
    try {
      if (api.serverTime) {
        const r = await api.serverTime();
        if (r.ok && r.latency) { sender.lat = sender.lat ? sender.lat * 0.7 + r.latency * 0.3 : r.latency; showLatency(); }
      }
    } catch { /* ignore */ }
  };
  app.keepTimer = setInterval(tick, 8000);
  tick();
}
function stopKeepAlive() { if (app.keepTimer) { clearInterval(app.keepTimer); app.keepTimer = null; } }

async function acquireWake() {
  if (!s.wake || !('wakeLock' in navigator) || app.wakeLock) return;
  try { app.wakeLock = await navigator.wakeLock.request('screen'); app.wakeLock.addEventListener('release', () => { app.wakeLock = null; }); } catch { /* ignore */ }
}
function releaseWake() { try { app.wakeLock && app.wakeLock.release(); } catch { /* ignore */ } app.wakeLock = null; }

/* ------------------------------------------------------------------ STOP */
async function halt() {
  const api = app.api; if (!api || app.status !== 'on') return;
  if (app.play && app.play.mode === 'hsp' && api.hspStop) {
    try { await api.hspStop(); } catch { /* ignore */ }
    try { await api.setMode(2); app.modeOk = true; } catch { app.modeOk = false; }
  }
  const pos = sender.estimate() ?? (sender.cmd && sender.cmd.to);
  if (pos == null) return;
  sender.cmd = { from: pos, to: pos, dur: 80, at: now() };
  for (let i = 0; i < 4; i++) {
    const r = await api.xpt(pos, 80, true);
    if (r.ok || (r.error && (r.error.kind === 'auth' || r.error.kind === 'offline'))) return;
    await sleep(200 * (i + 1));
  }
}
function stopAll(silent) {
  stopLoop(true); sender.reset();
  if (app.pad.dragging) app.pad.muted = true; // a finger still on the pad must not drive the device again after STOP until it is lifted
  if (app.rec.state !== 'idle') cancelRecording();
  if (!silent) toast('Stopped');
  return halt();
}

/* ------------------------------------------------------------------ move buffer player */
function resetMover() { clearTimeout(player.timer); player.timer = null; player.nextAt = 0; clearTimeout(app.idleT); mover.reset(); }
function movePump() {
  if (player.timer || !app.api || app.status !== 'on' || app.play) return;
  if (!mover.length) return;
  const w = Math.max(player.nextAt - now(), sender.readyIn(mover.length > 1));
  if (w > 0) { player.timer = setTimeout(() => { player.timer = null; movePump(); }, w + 0.5); return; }
  const m = mover.take(); if (!m) return;
  const used = sender.dispatch(toDevice(m.p), m.dur); // device max-speed clamp still applies inside dispatch
  player.nextAt = now() + used;
  showLatency();
  if (mover.length) movePump();
}
function scheduleIdleFlush() {
  clearTimeout(app.idleT);
  app.idleT = setTimeout(() => { mover.flush(app.pad.p, now()); movePump(); showLatency(); }, 110);
}
let lastStats = 0;
function throttledStats() { const t = now(); if (t - lastStats > 120) { lastStats = t; showLatency(); } }

/* ------------------------------------------------------------------ the pad + velocity prediction */
function drawHandle(p, idle) {
  const h = $('handle'); h.style.transition = 'none'; h.style.setProperty('--p', p); h.classList.toggle('idle', !!idle);
}
function showReadout(devPos) { $('readout').textContent = Math.round(devPos * 100) + '%'; }
function padPos(e) {
  const r = $('pad').querySelector('.track').getBoundingClientRect();
  return clamp(1 - (e.clientY - r.top) / r.height, 0, 1);
}
function notePad(p) {
  const t = now(); const m = app.motion; const dt = t - m.t;
  if (dt > 8 && dt < 90) {
    const inst = (p - m.p) / dt;
    m.v = (inst * m.v < 0) ? inst * 0.25 : (m.v * 0.35 + inst * 0.65);
  } else if (dt >= 90) m.v = 0;
  m.t = t; m.p = p;
}
function predictedPad() {
  if (!s.lowLatency) return app.motion.p;
  const lead = clamp(sender.lat || 80, 40, 220) * 0.5; // modest lead: real peaks are queued exactly, only filler waypoints use it
  return clamp(app.motion.p + app.motion.v * lead, 0, 1);
}
function applyPad(p, fromUser) {
  app.pad.p = p; drawHandle(p, false);
  notePad(p);
  showReadout(toDevice(p));
  if (app.status === 'on' && fromUser && !app.pad.muted) {
    mover.configure({ wayGap: sender.interval * sender.tMul });
    mover.input(p, now(), predictedPad());
    movePump(); scheduleIdleFlush(); throttledStats();
  }
}

function recSample(p, tAbs, force) {
  const r = app.rec; if (r.state !== 'on') return;
  const t = Math.max(0, Math.round(tAbs - r.t0));
  if (!force && (t - r.lastT < 15 || Math.abs(p - r.lastP) < 0.002)) return;
  r.pts.push([t, +p.toFixed(4)]); r.lastT = t; r.lastP = p;
}

function bindPad() {
  const pad = $('pad');
  pad.addEventListener('pointerdown', (e) => {
    if (app.pad.ptr !== null) return;
    e.preventDefault();
    if (app.status !== 'on' && app.rec.state === 'idle') { toast('Connect to your Handy first (or enter "demo")'); return; }
    app.pad.muted = false; app.pad.ptr = e.pointerId; app.pad.dragging = true; try { pad.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    if (app.play) { stopLoop(true); toast('Loop stopped – manual control'); }
    const p = padPos(e), t = e.timeStamp || now();
    app.motion = { t: now(), p, v: 0 }; mover.begin();
    const r = app.rec;
    if (r.state === 'armed') startRecording(p, t);
    else if (r.state === 'on') { if (t - r.t0 - 1 > r.lastT) recSample(r.lastP, t - 1, true); recSample(p, t, true); }
    applyPad(p, true);
  });
  pad.addEventListener('pointermove', (e) => {
    if (e.pointerId !== app.pad.ptr) return;
    e.preventDefault();
    const evs = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
    if (app.rec.state === 'on') for (const ce of evs) recSample(padPos(ce), ce.timeStamp, false);
    const p = padPos(e);
    if (app.rec.state === 'on') recSample(p, e.timeStamp || now(), false);
    applyPad(p, true);
  });
  const end = (e) => {
    if (e.pointerId !== app.pad.ptr) return;
    const muted = app.pad.muted; app.pad.muted = false;
    app.pad.ptr = null; app.pad.dragging = false; app.motion.v = 0;
    if (app.status === 'on' && !muted) { clearTimeout(app.idleT); mover.end(app.pad.p, now()); movePump(); showLatency(); }
    if (app.rec.state === 'on') recSample(app.pad.p, e.timeStamp || now(), true);
    $('handle').classList.add('idle');
  };
  pad.addEventListener('pointerup', end); pad.addEventListener('pointercancel', end); pad.addEventListener('lostpointercapture', end);
  ['gesturestart', 'gesturechange', 'gestureend'].forEach((n) => document.addEventListener(n, (e) => e.preventDefault()));
  document.addEventListener('touchmove', (e) => { if (e.touches.length > 1 || pad.contains(e.target)) e.preventDefault(); }, { passive: false });
  document.addEventListener('contextmenu', (e) => e.preventDefault());
}

/* ------------------------------------------------------------------ recording */
function toggleRecord() {
  const r = app.rec;
  if (r.state === 'idle') {
    if (app.play) stopLoop(true);
    r.state = 'armed'; updateRecUi(); toast('Touch the pad to start recording');
  } else if (r.state === 'armed') { r.state = 'idle'; updateRecUi(); }
  else finishRecording();
}
function startRecording(p, t) {
  const r = app.rec; r.state = 'on'; r.t0 = t; r.pts = [[0, +p.toFixed(4)]]; r.lastP = p; r.lastT = 0;
  clearInterval(r.timer); r.timer = setInterval(() => {
    const sec = Math.floor((now() - r.t0) / 1000); $('recTime').textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
    if (sec > 600) finishRecording();
  }, 250);
  $('recTime').textContent = '0:00'; updateRecUi();
}
function cancelRecording() { const r = app.rec; clearInterval(r.timer); r.state = 'idle'; r.pts = []; updateRecUi(); }
function updateRecUi() {
  const r = app.rec, b = $('btnRec');
  b.className = 'rec' + (r.state === 'armed' ? ' armed' : r.state === 'on' ? ' on' : '');
  b.textContent = r.state === 'idle' ? '● Record' : r.state === 'armed' ? 'Touch pad to start (cancel)' : '■ Finish';
  $('recBadge').hidden = r.state !== 'on'; $('pad').classList.toggle('rec', r.state === 'on');
}
let pendingLoop = null;
function finishRecording() {
  const r = app.rec; if (r.state !== 'on') return;
  const t = Math.round(now() - r.t0);
  if (t - r.lastT > 1) { r.pts.push([t, r.lastP]); }
  clearInterval(r.timer); r.state = 'idle'; updateRecUi();
  const pts = simplify(r.pts, 0.01); r.pts = [];
  const span = Math.max(...pts.map((p) => p[1])) - Math.min(...pts.map((p) => p[1]));
  if (t < 600 || pts.length < 2 || span < 0.03) { toast('That loop was too short or flat – try again'); return; }
  pendingLoop = { id: uid(), name: `Loop ${app.loops.length + 1}`, created: Date.now(), duration: t, points: pts };
  $('loopName').value = pendingLoop.name;
  $('savePreview').querySelector('path').setAttribute('d', svgPath(pendingLoop, 240, 60));
  $('saveDlg').hidden = false; setTimeout(() => $('loopName').select(), 50);
}
function commitLoop(play) {
  if (!pendingLoop) return;
  pendingLoop.name = $('loopName').value.trim() || pendingLoop.name;
  app.loops.unshift(pendingLoop); persistLoops(); const id = pendingLoop.id; pendingLoop = null;
  $('saveDlg').hidden = true; renderLoops(); if (play) playLoop(id);
}
function persistLoops() { if (!saveLoops(app.loops)) toast('Could not save loops (storage full or blocked)', true); }

/* ------------------------------------------------------------------ loop playback (HSP on-device, HDSP fallback) */
function toHspPoints(cycle, maxPts) {
  const raw = cycle.pts.map(([t, p]) => ({ t: Math.round(t), x: clamp(Math.round(toDevice(p) * 100), 0, 100) }));
  const pts = [];
  for (const pt of raw) {
    if (!pts.length) { pts.push(pt); continue; }
    const last = pts[pts.length - 1];
    if (pt.t <= last.t) { if (pt.t === last.t) last.x = pt.x; continue; }
    pts.push(pt);
  }
  if (pts.length && pts[0].t !== 0) pts.unshift({ t: 0, x: pts[0].x });
  if (pts.length <= maxPts) return pts;
  // keep start, end, and evenly spaced samples — prefer extrema
  const keep = new Array(pts.length).fill(false);
  keep[0] = keep[pts.length - 1] = true;
  for (let i = 1; i < pts.length - 1; i++) {
    const d1 = pts[i].x - pts[i - 1].x, d2 = pts[i + 1].x - pts[i].x;
    if (d1 * d2 <= 0 && (d1 || d2)) keep[i] = true;
  }
  let picked = keep.filter(Boolean).length;
  const step = Math.max(1, Math.floor(pts.length / maxPts));
  for (let i = 0; i < pts.length && picked < maxPts; i += step) {
    if (!keep[i]) { keep[i] = true; picked++; }
  }
  return pts.filter((_, i) => keep[i]).slice(0, maxPts);
}

async function startHsp(play) {
  const api = app.api;
  if (!api || !api.hspSetup) return { ok: false, error: { message: 'HSP not available' } };
  if (api.clock && api.clock.sync && !api.clock.ready) await api.clock.sync(8);
  const sid = (Math.floor(Math.random() * 0x7fffffff) + 1) >>> 0;
  let r = await api.hspSetup(sid);
  if (!r.ok) {
    await api.setMode(4);
    app.modeOk = false;
    r = await api.hspSetup(sid);
  }
  if (!r.ok) return r;
  const maxPts = (r.result && r.result.max_points) || 100;
  const points = toHspPoints(play.cycle, maxPts);
  if (points.length < 2) return { ok: false, error: { message: 'Loop too short for HSP' } };
  for (let i = 0; i < points.length; i += 100) {
    const batch = points.slice(i, i + 100);
    const add = await api.hspAdd({ points: batch, flush: i === 0, tail_point_stream_index: i + batch.length - 1 });
    if (!add.ok) return add;
  }
  const serverTime = api.clock && api.clock.estimate ? api.clock.estimate() : Date.now();
  return api.hspPlay({ server_time: serverTime, start_time: 0, loop: true, playback_rate: s.speed });
}

function startHspVisual(play) {
  const tick = () => {
    if (app.play !== play || play.mode !== 'hsp') return;
    const elapsed = (now() - play.t0) * s.speed;
    const p = posAt(play.cycle, elapsed);
    const dev = toDevice(p);
    const h = $('handle'); h.classList.remove('idle'); h.style.transition = 'none'; h.style.setProperty('--p', p);
    $('ghost').style.transitionDuration = '0ms'; $('ghost').style.setProperty('--g', p);
    showReadout(dev);
    play.visual = requestAnimationFrame(tick);
  };
  play.t0 = now();
  play.visual = requestAnimationFrame(tick);
}

async function playLoop(id) {
  const loop = app.loops.find((l) => l.id === id); if (!loop) return;
  if (app.status !== 'on') { toast('Connect to your Handy first'); return; }
  if (app.rec.state !== 'idle') { toast('Finish recording first'); return; }
  stopLoop(true); sender.reset();
  const play = { loop, cycle: buildCycle(loop, s.seam), phase: 0, nextAt: now(), timer: null, first: true, mode: 'hdsp' };
  app.play = play;
  $('ghost').style.opacity = '0.5';
  renderLoops(); renderNow();
  if (s.deviceLoops && app.api && app.api.hspSetup) {
    setConnMsg('Uploading loop to the Handy…');
    const r = await startHsp(play);
    if (app.play !== play) return;
    if (r && r.ok) {
      play.mode = 'hsp';
      startHspVisual(play);
      renderLoops(); renderNow(); showLatency();
      setConnMsg('');
      toast('Loop playing on the device');
      return;
    }
    const why = (r && describeError(r)) || (r && r.error && r.error.message) || 'unknown error';
    toast('On-device playback unavailable – using live commands');
    setConnMsg(`HSP fallback: ${why}`);
    app.modeOk = false;
    try { await app.api.setMode(2); app.modeOk = true; } catch { /* ignore */ }
  }
  tick(play);
}

function tick(play) {
  if (app.play !== play || play.mode === 'hsp') return;
  const w = sender.readyIn();
  if (w > 0) { play.timer = setTimeout(() => tick(play), w + 1); return; }
  const I = sender.interval, span = I * s.speed;
  let target = play.phase + span;
  if (!play.first) {
    const c = nextCorner(play.cycle, play.phase);
    if (c !== null && c <= play.phase + span * 1.4) target = c;
  }
  let pos, dur;
  if (play.first) { pos = toDevice(posAt(play.cycle, 0)); dur = I; target = 0; play.first = false; }
  else { pos = toDevice(posAt(play.cycle, target)); dur = Math.max(I, (target - play.phase) / s.speed); }
  const used = sender.dispatch(pos, dur);
  play.phase = target;
  play.nextAt = Math.max(now(), play.nextAt) + used;
  play.timer = setTimeout(() => tick(play), Math.max(0, play.nextAt - now()));
}

function stopLoop(silent) {
  const p = app.play; if (!p) return;
  clearTimeout(p.timer); if (p.visual) cancelAnimationFrame(p.visual);
  const wasHsp = p.mode === 'hsp';
  app.play = null; $('ghost').style.opacity = '';
  $('handle').style.transition = 'none'; $('handle').classList.add('idle');
  renderLoops(); renderNow(); showLatency();
  if (wasHsp && app.api && app.api.hspStop) {
    const api = app.api;
    api.hspStop().then(() => api.setMode(2)).then((m) => { if (m && m.ok) app.modeOk = true; }).catch(() => { app.modeOk = false; });
  }
  if (!silent) toast('Loop stopped');
}
function renderNow() {
  const p = app.play; $('nowPlaying').hidden = !p;
  if (p) {
    $('npName').innerHTML = '';
    $('npName').appendChild(document.createTextNode(p.loop.name));
    if (p.mode === 'hsp') {
      const tag = document.createElement('span'); tag.className = 'tag'; tag.textContent = 'ON DEVICE';
      $('npName').appendChild(tag);
    }
  }
  $('spdTxt').textContent = s.speed.toFixed(2) + '×'; $('speed').value = s.speed;
}
function setSpeed(v) {
  s.speed = clamp(Math.round(v * 20) / 20, 0.25, 3); persist(); renderNow();
  if (app.play && app.play.mode === 'hsp' && app.api && app.api.hspPlaybackRate) app.api.hspPlaybackRate(s.speed);
}

function renderLoops() {
  const ul = $('loopList'); ul.innerHTML = '';
  $('noLoops').hidden = app.loops.length > 0;
  for (const l of app.loops) {
    const li = document.createElement('li'); li.dataset.id = l.id;
    const playing = app.play && app.play.loop.id === l.id; if (playing) li.className = 'playing';
    li.innerHTML = `<button class="play" data-act="play" aria-label="${playing ? 'Stop' : 'Play'}">${playing ? '■' : '▶'}</button>
      <div class="meta"><div class="name"></div><div class="muted small">${(l.duration / 1000).toFixed(1)} s</div>
      <svg viewBox="0 0 120 36" preserveAspectRatio="none"><path d="${svgPath(l)}"/></svg></div>
      <div class="acts"><button data-act="rename">Rename</button><button data-act="delete">Delete</button></div>`;
    li.querySelector('.name').textContent = l.name;
    ul.appendChild(li);
  }
}

/* ------------------------------------------------------------------ dialogs */
function ask({ title, text = '', input = null, ok = 'OK' }) {
  return new Promise((res) => {
    $('askTitle').textContent = title; $('askText').textContent = text; $('askText').hidden = !text;
    const inp = $('askInput'); inp.hidden = input === null; if (input !== null) inp.value = input;
    $('askOk').textContent = ok; $('askDlg').hidden = false; if (input !== null) setTimeout(() => inp.select(), 50);
    const done = (v) => { $('askDlg').hidden = true; $('askOk').onclick = $('askCancel').onclick = null; res(v); };
    $('askOk').onclick = () => done(input !== null ? inp.value : true);
    $('askCancel').onclick = () => done(null);
  });
}

function renderLog() { const el = $('log'); el.hidden = !s.showLog; if (s.showLog) { el.textContent = app.log.slice(-40).join('\n'); el.scrollTop = el.scrollHeight; } }
function openSettings() {
  $('appId').value = s.appId || CFG.appId || ''; $('baseUrl').value = s.baseUrl || CFG.baseUrl || DEFAULT_BASE; $('rate').value = s.rate; $('minFull').value = s.minFull;
  $('invert').checked = s.invert; $('seam').checked = s.seam; $('wake').checked = s.wake; $('showLog').checked = s.showLog; $('xpScale').value = String(s.xpScale);
  $('lowLatencySet').checked = s.lowLatency; $('deviceLoops').checked = s.deviceLoops;
  $('moveBuffer').value = s.moveBuffer; $('maxCatch').value = s.maxCatch;
  syncSettingTexts(); renderLog(); $('settings').hidden = false;
}
function syncSettingTexts() {
  const eff = s.lowLatency ? Math.max(s.rate, 12) : s.rate;
  $('rateTxt').textContent = s.lowLatency && eff !== s.rate ? `${s.rate}/s (low latency uses ${eff}/s)` : `${s.rate}/s`;
  $('fullTxt').textContent = `${s.minFull} ms`;
  $('bufTxt').textContent = `${s.moveBuffer} moves`; $('catchTxt').textContent = `${s.maxCatch.toFixed(2)}×`;
}
function setLowLatency(on) {
  s.lowLatency = !!on; persist();
  $('lowLatency').checked = s.lowLatency;
  if ($('lowLatencySet')) $('lowLatencySet').checked = s.lowLatency;
  sender.penalty = 1; syncSettingTexts(); showLatency();
}

function syncRange(which) {
  let l = +$('lo').value, h = +$('hi').value;
  if (h - l < 5) { if (which === 'lo') { l = h - 5; } else { h = l + 5; } if (l < 0) { l = 0; h = 5; } if (h > 100) { h = 100; l = 95; } $('lo').value = l; $('hi').value = h; }
  s.lo = l; s.hi = h; persist(); $('rangeTxt').textContent = `${l}% – ${h}%`;
  if (app.status === 'on' && !app.play) showReadout(toDevice(app.pad.p));
}

/* ------------------------------------------------------------------ wire up */
function init() {
  $('key').value = LS.get('handy.key', '');
  $('appIdMain').value = s.appId || CFG.appId || '';
  $('appId').value = s.appId || CFG.appId || '';
  $('lowLatency').checked = s.lowLatency;
  $('lo').value = s.lo; $('hi').value = s.hi; syncRange('lo');
  renderLoops(); renderNow(); setStatus('off', 'Disconnected'); drawHandle(0.5, true); showReadout(toDevice(0.5));
  bindPad();

  $('btnConnect').addEventListener('click', () => { if (app.status === 'off' || app.status === 'err') connect(); else disconnect(); });
  $('key').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.target.blur(); connect(); } });
  $('appIdMain').addEventListener('change', () => syncAppId('main'));
  $('appIdMain').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.target.blur(); syncAppId('main'); connect(); } });
  $('stop').addEventListener('pointerdown', (e) => { e.preventDefault(); stopAll(false); });
  $('btnRec').addEventListener('click', toggleRecord);
  $('btnLoopStop').addEventListener('click', () => stopLoop());
  $('spdDown').addEventListener('click', () => setSpeed(s.speed - 0.05)); $('spdUp').addEventListener('click', () => setSpeed(s.speed + 0.05));
  $('spdReset').addEventListener('click', () => setSpeed(1)); $('speed').addEventListener('input', (e) => setSpeed(+e.target.value));
  $('lo').addEventListener('input', () => syncRange('lo')); $('hi').addEventListener('input', () => syncRange('hi'));
  $('lowLatency').addEventListener('change', (e) => setLowLatency(e.target.checked));

  $('loopList').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-act]'); if (!b) return;
    const id = b.closest('li').dataset.id, act = b.dataset.act, loop = app.loops.find((l) => l.id === id);
    if (act === 'play') { if (app.play && app.play.loop.id === id) stopLoop(); else playLoop(id); }
    else if (act === 'rename') { const n = await ask({ title: 'Rename loop', input: loop.name, ok: 'Rename' }); if (n && n.trim()) { loop.name = n.trim(); persistLoops(); renderLoops(); renderNow(); } }
    else if (act === 'delete') { if (await ask({ title: `Delete “${loop.name}”?`, text: 'This cannot be undone.', ok: 'Delete' })) { if (app.play && app.play.loop.id === id) stopLoop(true); app.loops = app.loops.filter((l) => l.id !== id); persistLoops(); renderLoops(); } }
  });

  $('saveOnly').addEventListener('click', () => commitLoop(false));
  $('savePlay').addEventListener('click', () => commitLoop(true));
  $('saveDiscard').addEventListener('click', () => { pendingLoop = null; $('saveDlg').hidden = true; });

  $('btnSettings').addEventListener('click', openSettings);
  $('btnCloseSettings').addEventListener('click', () => { $('settings').hidden = true; });
  $('appId').addEventListener('change', () => syncAppId('settings'));
  $('baseUrl').addEventListener('change', (e) => { const v = e.target.value.trim().replace(/\/+$/, ''); s.baseUrl = v === DEFAULT_BASE ? '' : v; persist(); });
  $('xpScale').addEventListener('change', (e) => { s.xpScale = +e.target.value; persist(); if (app.api && app.api.xpScale !== undefined) app.api.xpScale = s.xpScale === 100 ? 100 : 1; });
  $('rate').addEventListener('input', (e) => { s.rate = +e.target.value; sender.penalty = 1; persist(); syncSettingTexts(); });
  $('minFull').addEventListener('input', (e) => { s.minFull = +e.target.value; persist(); syncSettingTexts(); });
  $('lowLatencySet').addEventListener('change', (e) => setLowLatency(e.target.checked));
  $('moveBuffer').addEventListener('input', (e) => { s.moveBuffer = +e.target.value; mover.configure({ size: s.moveBuffer }); persist(); syncSettingTexts(); showLatency(); });
  $('maxCatch').addEventListener('input', (e) => { s.maxCatch = +e.target.value; mover.configure({ maxCatch: s.maxCatch }); persist(); syncSettingTexts(); });
  $('deviceLoops').addEventListener('change', (e) => { s.deviceLoops = e.target.checked; persist(); });
  for (const k of ['invert', 'seam', 'wake', 'showLog']) $(k).addEventListener('change', (e) => { s[k] = e.target.checked; persist(); if (k === 'showLog') renderLog(); if (k === 'wake') { e.target.checked ? acquireWake() : releaseWake(); } });

  $('btnExport').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify({ app: 'handy-remote', loops: app.loops }, null, 1)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'handy-loops.json'; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  });
  $('btnImport').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try {
      const data = JSON.parse(await f.text()); const list = (Array.isArray(data) ? data : data.loops || []).filter(valid);
      const have = new Set(app.loops.map((l) => l.id)); let n = 0;
      for (const l of list) { if (have.has(l.id)) l.id = uid(); app.loops.push({ id: l.id, name: String(l.name || 'Imported'), created: l.created || Date.now(), duration: +l.duration, points: l.points.map((p) => [+p[0], +p[1]]) }); n++; }
      persistLoops(); renderLoops(); toast(`Imported ${n} loop${n === 1 ? '' : 's'}`);
    } catch { toast('That file is not a valid loops backup', true); }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (app.status === 'on') { stopAll(true); } }
    else if (app.status === 'on') { acquireWake(); startKeepAlive(); }
  });
  window.addEventListener('pagehide', () => { if (app.status === 'on') stopAll(true); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') stopAll(false); });

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('sw.js').catch(() => {});

  const key = LS.get('handy.key', '');
  if (key && (key.toLowerCase() === 'demo' || s.appId || CFG.appId) && !location.search.includes('noauto')) connect();
  window.__handy = { app, s, sender, mover, toDevice, toPad };
}
init();
