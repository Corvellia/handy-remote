// Thin client for the Handy REST API v3 (https://www.handyfeeling.com/api/handy-rest/v3/docs/)
// Handy 2 / Handy 2 Pro run firmware 4 only, which is only reachable through API v3.
// v3 requires an Application ID (sent as X-Api-Key) in addition to the device Connection Key.

export const DEFAULT_BASE = 'https://www.handyfeeling.com/api/handy-rest/v3';

const round = (n, d) => { const f = 10 ** d; return Math.round(n * f) / f; };

function parseError(status, data) {
  const dev = (data && data.error) || (data && data.message ? data : null);
  let kind = 'other';
  if (status === 401 || status === 403) kind = 'auth';
  else if (status === 429) kind = 'rate';
  else if (status === 400) kind = 'bad';
  else if (dev && dev.code === 1001) kind = 'offline';
  else if (dev && dev.code === 1002) kind = 'devtimeout';
  const name = (dev && (dev.name || dev.code)) || '';
  const message = (dev && (dev.message || dev.name)) || (status ? `HTTP ${status}` : 'Request failed');
  return { kind, code: dev && dev.code, name, message, status };
}

// Human-readable error, including which credential the server rejected.
export function describeError(out) {
  if (!out || out.ok) return '';
  const e = out.error || {};
  const bits = [];
  if (out.status) bits.push(`HTTP ${out.status}`);
  if (e.name && String(e.name) && String(e.name) !== String(e.message)) bits.push(String(e.name));
  if (e.message) bits.push(String(e.message));
  if (e.kind === 'auth') {
    bits.push('The server rejected the Application ID (X-Api-Key), not the connection key. A bad connection key would show the Handy as offline. Use Application ID from user.handyfeeling.com → API tokens — not a Channel API key, Application Key, or login access token.');
  } else if (e.kind === 'bad' && /connection key/i.test(e.message || '')) {
    bits.push('The connection key was missing or invalid (X-Connection-Key).');
  }
  return bits.join(' — ');
}

export class ClockSync {
  constructor(api) { this.api = api; this.offset = 0; this.rtd = 0; this.ready = false; }
  estimate() { return Math.round(Date.now() + this.offset); }
  async sync(samples = 8) {
    const rows = [];
    for (let i = 0; i < samples; i++) {
      const start = Date.now();
      const r = await this.api.serverTime();
      const end = Date.now();
      if (!r.ok) continue;
      const ts = (r.result && (r.result.server_time || r.result.serverTime)) || 0;
      if (!ts) continue;
      const rtd = end - start;
      rows.push({ rtd, offset: (ts + rtd / 2) - end });
    }
    if (!rows.length) return false;
    rows.sort((a, b) => a.rtd - b.rtd);
    const keep = rows.slice(0, Math.max(1, rows.length - Math.min(2, Math.floor(rows.length / 4))));
    this.offset = keep.reduce((s, x) => s + x.offset, 0) / keep.length;
    this.rtd = keep.reduce((s, x) => s + x.rtd, 0) / keep.length;
    this.ready = true;
    return true;
  }
}

export class HandyApi {
  constructor({ baseUrl, appId, key, onLog, xpScale } = {}) {
    this.xpScale = xpScale === 100 ? 100 : 1;
    this.base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
    this.appId = appId || '';
    this.key = key || '';
    this.onLog = onLog || (() => {});
    this.clock = new ClockSync(this);
  }

  // Resolves to { ok, status, latency, result?, error? } and never throws.
  async request(method, path, body, timeoutMs = 6000, { auth = true } = {}) {
    const t0 = performance.now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const headers = { Accept: 'application/json' };
    if (auth) {
      if (this.appId) headers['X-Api-Key'] = this.appId;
      if (this.key) headers['X-Connection-Key'] = this.key;
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const out = { ok: false, status: 0, latency: 0 };
    try {
      const r = await fetch(this.base + path, {
        method, headers, signal: ctl.signal, cache: 'no-store', keepalive: true,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      out.status = r.status;
      let data = null;
      try { data = await r.json(); } catch { /* empty body */ }
      out.latency = performance.now() - t0;
      const devErr = data && (data.error || (data.message && !data.result ? data : null));
      if (r.ok && !devErr) {
        out.ok = true;
        out.result = data && data.result !== undefined ? data.result : data;
      } else {
        out.error = parseError(r.status, data);
      }
    } catch (e) {
      out.latency = performance.now() - t0;
      out.error = { kind: e && e.name === 'AbortError' ? 'timeout' : 'network', name: e && e.name, message: (e && e.message) || 'Network error' };
    } finally {
      clearTimeout(timer);
    }
    this.onLog(method, path, body, out);
    return out;
  }

  connected() { return this.request('GET', '/connected'); }
  info() { return this.request('GET', '/info'); }
  setMode(mode) { return this.request('PUT', '/mode2', { mode }); }
  sliderState() { return this.request('GET', '/slider/state'); }
  // GET /servertime is unauthenticated (OpenAPI security: []). Used for clock sync and keep-alive.
  serverTime() { return this.request('GET', '/servertime', undefined, 4000, { auth: false }); }
  xpt(xp, t, stopOnTarget = false) {
    return this.request('PUT', '/hdsp/xpt', {
      xp: round(Math.min(1, Math.max(0, xp)) * this.xpScale, 4),
      t: Math.max(1, Math.round(t)),
      stop_on_target: !!stopOnTarget,
      immediate_rsp: true,
    }, 4000);
  }
  // HSP: on-device buffered playback (https://links.handyfeeling.com/docs-api-handy-rest-v3-hsp)
  hspSetup(stream_id) { return this.request('PUT', '/hsp/setup', { stream_id }, 10000); }
  hspAdd(data) { return this.request('PUT', '/hsp/add', data, 10000); }
  hspPlay(opts) { return this.request('PUT', '/hsp/play', opts, 8000); }
  hspStop() { return this.request('PUT', '/hsp/stop'); }
  hspLoop(loop) { return this.request('PUT', '/hsp/loop', { loop }); }
  hspPlaybackRate(playback_rate) { return this.request('PUT', '/hsp/playbackrate', { playback_rate }); }
}

export class DemoApi {
  constructor({ onLog } = {}) {
    this.onLog = onLog || (() => {});
    this.clock = { ready: true, rtd: 40, offset: 0, estimate: () => Date.now(), sync: async () => true };
  }
  async _ok(method, path, body, result) {
    await new Promise((r) => setTimeout(r, 8));
    const out = { ok: true, status: 200, latency: 8, result };
    this.onLog(method, path, body, out);
    return out;
  }
  connected() { return this._ok('GET', '/connected', undefined, { connected: true }); }
  info() { return this._ok('GET', '/info', undefined, { fw_version: 'demo', hw_model_name: 'Simulator' }); }
  setMode(mode) { return this._ok('PUT', '/mode2', { mode }, { mode, mode_session_id: 1 }); }
  sliderState() { return this._ok('GET', '/slider/state', undefined, { position: 0.5 }); }
  serverTime() { return this._ok('GET', '/servertime', undefined, { server_time: Date.now() }); }
  xpt(xp, t, stop = false) { return this._ok('PUT', '/hdsp/xpt', { xp: round(xp, 4), t: Math.round(t), stop_on_target: stop, immediate_rsp: true }, 'ok'); }
  hspSetup(stream_id) { return this._ok('PUT', '/hsp/setup', { stream_id }, { play_state: 2, points: 0, max_points: 100, loop: false, playback_rate: 1, stream_id }); }
  hspAdd(data) { return this._ok('PUT', '/hsp/add', data, { play_state: 2, points: (data.points || []).length, max_points: 100 }); }
  hspPlay(opts) { return this._ok('PUT', '/hsp/play', opts, { play_state: 1, loop: true, playback_rate: opts.playback_rate || 1 }); }
  hspStop() { return this._ok('PUT', '/hsp/stop', undefined, { play_state: 2 }); }
  hspLoop(loop) { return this._ok('PUT', '/hsp/loop', { loop }, { loop }); }
  hspPlaybackRate(playback_rate) { return this._ok('PUT', '/hsp/playbackrate', { playback_rate }, { playback_rate }); }
}
