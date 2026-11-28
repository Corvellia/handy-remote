// Move buffer for the live slider ("game-style move buffering").
//
// The finger produces a stream of (time, pad position) samples. We keep:
//   * TURNING points  – direction reversals (the peaks/valleys), the start and the rest points.
//   * WAYPOINTS       – light filler points along a long one-way slide so the device keeps following.
// The buffer holds up to `size` turning points. Every point is played in order at its RECORDED speed
// (segment duration = time between points). Only when more than `size` turning points are waiting:
//   1. time compression: the oldest points are played faster, ramping from 1x to `maxCatch` as the
//      overflow grows from 1 to K = ceil(size/2) turning points (the device's own max-speed clamp still applies);
//   2. drop-off: only if the overflow exceeds K even at full compression, the oldest turning point
//      (and the filler before it) is dropped; its time is merged into the next segment.
// Positions are pad-space (0 bottom .. 1 top); the caller maps them to device positions.

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export class MoveBuffer {
  constructor({ size = 6, maxCatch = 1.4, theta = 0.02, wayGap = 90 } = {}) {
    this.configure({ size, maxCatch, theta, wayGap });
    this.reset();
  }

  configure({ size, maxCatch, theta, wayGap } = {}) {
    if (size !== undefined) this.size = clamp(Math.round(size), 2, 12);
    if (maxCatch !== undefined) this.maxCatch = clamp(maxCatch, 1, 2);
    if (theta !== undefined) this.theta = theta;       // reversal threshold (fraction of stroke)
    if (wayGap !== undefined) this.wayGap = wayGap;    // ms between waypoints on a one-way slide
  }

  get overflowSpan() { return Math.max(2, Math.ceil(this.size / 2)); } // K
  get cap() { return this.size + this.overflowSpan; }                  // most turning points ever held

  reset() {
    this.q = [];
    this.d = null;          // gesture detector state
    this.lastTaken = null;
    this.dropped = 0;       // turning points dropped (drop-off)
    this.f = 1;             // last compression factor used
  }

  get turns() { let n = 0; for (const it of this.q) if (it.kind === 'turn') n++; return n; }
  get length() { return this.q.length; }
  stats() { return { turns: this.turns, len: this.q.length, size: this.size, f: this.f, dropped: this.dropped }; }

  _tail() { return this.q.length ? this.q[this.q.length - 1] : this.lastTaken; }

  _push(p, t, kind, forceDur) {
    const tail = this._tail();
    let tt = t;
    if (tail && tt <= tail.t) tt = tail.t + 1;
    const dur = forceDur !== undefined ? forceDur : (tail ? clamp(tt - tail.t, 20, 1500) : 150);
    this.q.push({ p: clamp(p, 0, 1), t: tt, dur, kind });
    this._enforce();
  }

  // Start a new finger gesture (touch down): the detector restarts, queued moves are kept.
  begin() { this.d = null; }

  // Feed one finger sample. `aim` optionally replaces p for waypoints (e.g. a lead/prediction).
  input(p, t, aim) {
    p = clamp(p, 0, 1);
    let d = this.d;
    if (!d) {
      this.d = { dir: 0, ext: { p, t }, last: { p, t } };
      this._push(p, t, 'turn', 150);
      return;
    }
    if (d.dir === 0) {
      if (Math.abs(p - d.ext.p) >= this.theta) { d.dir = Math.sign(p - d.ext.p); d.ext = { p, t }; }
    } else if ((p - d.ext.p) * d.dir > 0) {
      d.ext = { p, t };
    } else if ((d.ext.p - p) * d.dir >= this.theta) {
      this._turn(d.ext);
      d.dir = -d.dir; d.ext = { p, t };
    }
    if (t - d.last.t >= this.wayGap && Math.abs(p - d.last.p) >= 0.01) {
      this._push(aim === undefined ? p : aim, t, 'way');
      d.last = { p, t };
    }
  }

  // A reversal was confirmed: the extreme `ext` is a turning point. Waypoints already queued past it are discarded.
  _turn(ext) {
    while (this.q.length && this.q[this.q.length - 1].kind === 'way' && this.q[this.q.length - 1].t >= ext.t) this.q.pop();
    this._push(ext.p, ext.t, 'turn');
    this.d.last = { p: ext.p, t: this.q[this.q.length - 1].t };
  }

  // Finger paused (or lifted): make sure the rest position is queued so the device ends where the finger is.
  flush(p, t) {
    const d = this.d; if (!d) return;
    p = clamp(p, 0, 1);
    const tail = this._tail();
    if (!tail || Math.abs(p - tail.p) > 0.003) {
      // a pending extreme that was never confirmed as a reversal still counts as the true end of the run
      this._push(p, t, 'turn');
    }
    d.last = { p, t }; d.dir = 0; d.ext = { p, t };
  }

  end(p, t) { this.flush(p, t); this.d = null; }

  _removeThrough(idx) {
    let merged = 0;
    for (let i = 0; i <= idx; i++) merged += this.q[i].dur;
    this.q.splice(0, idx + 1);
    if (this.q.length) this.q[0].dur = clamp(this.q[0].dur + merged, 20, 4000);
  }

  _enforce() {
    // drop-off: more turning points than we can ever catch up on -> oldest turning point goes (with the filler before it)
    while (this.turns > this.cap) {
      const i = this.q.findIndex((it) => it.kind === 'turn');
      if (i < 0) break;
      this._removeThrough(i);
      this.dropped++;
    }
    // bound the filler too (only matters during very long stalls)
    const maxLen = this.cap * 3 + 12;
    while (this.q.length > maxLen) {
      const i = this.q.findIndex((it) => it.kind === 'way');
      if (i < 0) break;
      this._removeThrough(i);
    }
  }

  // Compression factor for the next move given the current fill.
  factor() {
    const over = this.turns - this.size;
    if (over <= 0) return 1;
    return 1 + (this.maxCatch - 1) * Math.min(1, over / this.overflowSpan);
  }

  // Take the oldest queued move: { p, dur (compressed), kind, f } or null.
  take() {
    if (!this.q.length) return null;
    const f = this.factor();
    const it = this.q.shift();
    this.lastTaken = it; this.f = f;
    return { p: it.p, dur: Math.max(15, it.dur / f), kind: it.kind, f };
  }
}
