// Thin client for the Handy REST API v3 (https://www.handyfeeling.com/api/handy-rest/v3/docs/)
// Handy 2 / Handy 2 Pro run firmware 4 only, which is only reachable through API v3.
// v3 requires an Application ID (sent as X-Api-Key) in addition to the device Connection Key.

export const DEFAULT_BASE = 'https://www.handyfeeling.com/api/handy-rest/v3';

const round = (n, d) => { const f = 10 ** d; return Math.round(n * f) / f; };

export class HandyApi {
  constructor({ baseUrl, appId, key, onLog, xpScale } = {}) {
    this.xpScale = xpScale === 100 ? 100 : 1; // official demo sends 0..1; the OpenAPI file says 0..100 -> switchable in Advanced
    this.base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
    this.appId = appId || '';
    this.key = key || '';
    this.onLog = onLog || (() => {});
  }

  // Resolves to { ok, status, latency, result?, error? } and never throws.
  // error.kind: auth | rate | offline | devtimeout | timeout | network | bad | other
  async request(method, path, body, timeoutMs = 6000) {
    const t0 = performance.now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const headers = { Accept: 'application/json', 'X-Api-Key': this.appId, 'X-Connection-Key': this.key };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const out = { ok: false, status: 0, latency: 0 };
    try {
      const r = await fetch(this.base + path, {
        method, headers, signal: ctl.signal, cache: 'no-store',
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      out.status = r.status;
      let data = null;
      try { data = await r.json(); } catch (_) { /* empty body */ }
      out.latency = performance.now() - t0;
      const devErr = data && data.error;
      if (r.ok && !devErr) {
        out.ok = true;
        out.result = data && data.result !== undefined ? data.result : data;
      } else {
        let kind = 'other';
        if (r.status === 401 || r.status === 403) kind = 'auth';
        else if (r.status === 429) kind = 'rate';
        else if (r.status === 400) kind = 'bad';
        else if (devErr && devErr.code === 1001) kind = 'offline';
        else if (devErr && devErr.code === 1002) kind = 'devtimeout';
        out.error = { kind, code: devErr && devErr.code, message: (devErr && (devErr.message || devErr.name)) || `HTTP ${r.status}` };
      }
    } catch (e) {
      out.latency = performance.now() - t0;
      out.error = { kind: e && e.name === 'AbortError' ? 'timeout' : 'network', message: (e && e.message) || 'Network error' };
    } finally {
      clearTimeout(timer);
    }
    this.onLog(method, path, body, out);
    return out;
  }

  // GET /connected -> { result: { connected: bool } }
  connected() { return this.request('GET', '/connected'); }
  // GET /info -> { result: { fw_version, fw_status, hw_model_name, ... } }
  info() { return this.request('GET', '/info'); }
  // PUT /mode2 {mode}  (0 HAMP, 1 HSSP, 2 HDSP, 4 HSP, 7 idle ...)
  setMode(mode) { return this.request('PUT', '/mode2', { mode }); }
  // GET /slider/state -> { result: { position: 0..1, position_absolute (mm), ... } }
  sliderState() { return this.request('GET', '/slider/state'); }
  // PUT /hdsp/xpt  xp = relative position 0..1 (0 = bottom), t = ms to reach it.
  // immediate_rsp: don't wait for the device to finish; stop_on_target: halt on arrival.
  xpt(xp, t, stopOnTarget = false) {
    return this.request('PUT', '/hdsp/xpt', {
      xp: round(Math.min(1, Math.max(0, xp)) * this.xpScale, 4),
      t: Math.max(1, Math.round(t)),
      stop_on_target: !!stopOnTarget,
      immediate_rsp: true,
    }, 5000);
  }
}

// Offline simulator used by "Demo mode" (connection key "demo"): same interface, no network.
export class DemoApi {
  constructor({ onLog } = {}) { this.onLog = onLog || (() => {}); }
  async _ok(method, path, body, result) {
    await new Promise((r) => setTimeout(r, 40));
    const out = { ok: true, status: 200, latency: 40, result };
    this.onLog(method, path, body, out);
    return out;
  }
  connected() { return this._ok('GET', '/connected', undefined, { connected: true }); }
  info() { return this._ok('GET', '/info', undefined, { fw_version: 'demo', hw_model_name: 'Simulator' }); }
  setMode(mode) { return this._ok('PUT', '/mode2', { mode }, { mode, mode_session_id: 1 }); }
  sliderState() { return this._ok('GET', '/slider/state', undefined, { position: 0.5 }); }
  xpt(xp, t, stop = false) { return this._ok('PUT', '/hdsp/xpt', { xp: round(xp, 4), t: Math.round(t), stop_on_target: stop, immediate_rsp: true }, 'ok'); }
}
