/**
 * Turns pointer down/move/up/cancel into logical gestures (contract §4):
 * tap (down→up ≤ 500 ms, ≤ 10 px), long press (≥ 500 ms, ≤ 10 px), double
 * tap (second tap ≤ 300 ms and ≤ 20 px after the first; emitted in addition
 * to the second tap), swipe (touch/pen moved > 30 px within 1 s). Mouse
 * drags, text selection drags and cancelled pointers produce nothing.
 * Pure logic: no DOM, so it is unit-tested in Node.
 */

export interface PointerSample {
  id: number;
  x: number;
  y: number;
  t: number;
  kind: string;
}

export type Gesture =
  | { type: 'tap'; x: number; y: number; t: number; downT: number; kind: string }
  | { type: 'double_tap'; x: number; y: number; t: number; kind: string }
  | { type: 'long_press'; x: number; y: number; t: number; downT: number; durationMs: number; kind: string }
  | { type: 'swipe'; x: number; y: number; t: number; downT: number; dx: number; dy: number; direction: 'left' | 'right' | 'up' | 'down'; kind: string };

export const TAP_MAX_MS = 500;
export const TAP_SLOP_PX = 10;
export const DOUBLE_MAX_MS = 300;
export const DOUBLE_SLOP_PX = 20;
export const SWIPE_MIN_PX = 30;
export const SWIPE_MAX_MS = 1000;

interface Down {
  x: number;
  y: number;
  t: number;
  maxDist: number;
  lastX: number;
  lastY: number;
  kind: string;
}

export class GestureClassifier {
  private readonly downs = new Map<number, Down>();
  private lastTap: { x: number; y: number; t: number; paired: boolean } | null = null;

  down(p: PointerSample): void {
    // Multi-touch (pinch/zoom) is not a tap: a second concurrent pointer cancels all.
    if (this.downs.size > 0) {
      for (const d of this.downs.values()) d.maxDist = Number.POSITIVE_INFINITY;
    }
    this.downs.set(p.id, { x: p.x, y: p.y, t: p.t, maxDist: this.downs.size > 0 ? Number.POSITIVE_INFINITY : 0, lastX: p.x, lastY: p.y, kind: p.kind });
  }

  move(p: PointerSample): void {
    const d = this.downs.get(p.id);
    if (!d) return;
    d.lastX = p.x;
    d.lastY = p.y;
    const dist = Math.hypot(p.x - d.x, p.y - d.y);
    if (dist > d.maxDist) d.maxDist = dist;
  }

  cancel(id: number): void {
    this.downs.delete(id);
  }

  /** The gestures completed by this pointer up (0, 1 or 2: tap + double tap). */
  up(p: PointerSample): Gesture[] {
    const d = this.downs.get(p.id);
    if (!d) return [];
    this.downs.delete(p.id);
    this.move(p);
    const dist = Math.max(d.maxDist, Math.hypot(p.x - d.x, p.y - d.y));
    const held = p.t - d.t;
    if (!Number.isFinite(dist)) return [];
    if (dist <= TAP_SLOP_PX) {
      if (held >= TAP_MAX_MS) {
        this.lastTap = null;
        return [{ type: 'long_press', x: d.x, y: d.y, t: p.t, downT: d.t, durationMs: Math.round(held), kind: d.kind }];
      }
      const out: Gesture[] = [{ type: 'tap', x: d.x, y: d.y, t: p.t, downT: d.t, kind: d.kind }];
      const prev = this.lastTap;
      if (prev && !prev.paired && d.t - prev.t <= DOUBLE_MAX_MS && Math.hypot(d.x - prev.x, d.y - prev.y) <= DOUBLE_SLOP_PX) {
        out.push({ type: 'double_tap', x: d.x, y: d.y, t: p.t, kind: d.kind });
        this.lastTap = { x: d.x, y: d.y, t: p.t, paired: true };
      } else {
        this.lastTap = { x: d.x, y: d.y, t: p.t, paired: false };
      }
      return out;
    }
    // Moved: a mouse drag (selection, slider) is never a gesture; touch/pen flicks are swipes.
    if (d.kind !== 'mouse' && held <= SWIPE_MAX_MS) {
      const dx = p.x - d.x;
      const dy = p.y - d.y;
      if (Math.hypot(dx, dy) >= SWIPE_MIN_PX) {
        const direction = Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 'left' : 'right') : dy < 0 ? 'up' : 'down';
        return [{ type: 'swipe', x: d.x, y: d.y, t: p.t, downT: d.t, dx, dy, direction, kind: d.kind }];
      }
    }
    return [];
  }

  reset(): void {
    this.downs.clear();
    this.lastTap = null;
  }
}
