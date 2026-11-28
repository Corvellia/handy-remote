// Pure helpers for recorded loops. A loop = { id, name, created, duration, points: [[tMs, pos0..1], ...] }.
// pos is the position on the touch pad (0 = bottom, 1 = top); stroke range / invert are applied at playback.

const KEY = 'handy.loops.v1';

export function loadLoops() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(v) ? v.filter(valid) : [];
  } catch (_) { return []; }
}
export function saveLoops(loops) {
  try { localStorage.setItem(KEY, JSON.stringify(loops)); return true; } catch (_) { return false; }
}
export function valid(l) {
  return l && typeof l.id === 'string' && Array.isArray(l.points) && l.points.length >= 2 && l.duration > 0;
}

// Ramer-Douglas-Peucker on (t, pos) using vertical distance. Removes jitter, keeps reversals.
export function simplify(points, eps = 0.012) {
  if (points.length <= 2) return points.slice();
  const keep = new Array(points.length).fill(false);
  keep[0] = keep[points.length - 1] = true;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ta, pa] = points[a], [tb, pb] = points[b];
    let maxD = 0, idx = -1;
    for (let i = a + 1; i < b; i++) {
      // vertical distance to the segment (time is monotonic so this is the right metric for a motion path)
      const f = tb === ta ? 0 : (points[i][0] - ta) / (tb - ta);
      const d = Math.abs(points[i][1] - (pa + (pb - pa) * f));
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > eps && idx > 0) { keep[idx] = true; stack.push([a, idx], [idx, b]); }
  }
  return points.filter((_, i) => keep[i]);
}

// Build a playable closed cycle: points + (optional) seam back to the first position.
export function buildCycle(loop, seam = true) {
  const pts = loop.points.map((p) => [p[0], p[1]]);
  let D = loop.duration;
  const last = pts[pts.length - 1];
  if (last[0] < D) pts.push([D, last[1]]); // hold until the recorded end
  if (seam) {
    const gap = Math.abs(pts[pts.length - 1][1] - pts[0][1]);
    if (gap > 0.02) { D += Math.min(700, Math.max(120, gap * 600)); pts.push([D, pts[0][1]]); }
  }
  // corners = vertices where the direction changes (reversal, start/end of a hold). They are kept as explicit
  // targets during playback so peaks and pauses are never clipped by the update rate.
  const sign = (d) => (Math.abs(d) < 0.004 ? 0 : d > 0 ? 1 : -1);
  const ext = [];
  for (let i = 1; i < pts.length - 1; i++) {
    if (sign(pts[i][1] - pts[i - 1][1]) !== sign(pts[i + 1][1] - pts[i][1])) ext.push(pts[i][0]);
  }
  return { pts, D, ext };
}

// Linear interpolation of the cycle at time t (ms), wrapped.
export function posAt(cycle, t) {
  const { pts, D } = cycle;
  let x = t % D; if (x < 0) x += D;
  let lo = 0, hi = pts.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (pts[m][0] <= x) lo = m; else hi = m; }
  const [t0, p0] = pts[lo], [t1, p1] = pts[hi];
  if (t1 <= t0) return p1;
  return p0 + (p1 - p0) * ((x - t0) / (t1 - t0));
}

// First corner strictly after absolute loop-time `phase` (ms), or null when the loop has none.
export function nextCorner(cycle, phase) {
  const { ext, D } = cycle;
  if (!ext.length) return null;
  const base = Math.floor(phase / D) * D;
  const rel = phase - base;
  for (const e of ext) if (e > rel + 1) return base + e;
  return base + D + ext[0];
}

export function svgPath(loop, w = 120, h = 36) {
  const D = loop.duration;
  return loop.points.map(([t, p], i) => `${i ? 'L' : 'M'}${(t / D * w).toFixed(1)},${(h - 2 - p * (h - 4)).toFixed(1)}`).join('');
}

export function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
