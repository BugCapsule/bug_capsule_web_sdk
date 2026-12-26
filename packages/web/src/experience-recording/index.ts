/**
 * `@bugcapsule/web/experience-recording`: visual session recording for
 * Experience Analytics (masked DOM reconstruction, not video). Loaded lazily
 * by `@bugcapsule/web/experience` only for sessions sampled for recording;
 * never import it eagerly. "Replay" stays reserved for executable Capsule
 * replay: this entry records, a sandboxed console player plays it back.
 */
import { streamGzip } from '../core/codec.js';
import type { Recorder, RecorderHost } from '../experience/engine.js';
import { Mirror, maskText, sanitizeCss, type SNode } from './serialize.js';
import { sha256Hex } from './sha256.js';

export { Mirror, maskText, sanitizeCss, type SNode } from './serialize.js';
export { sha256Hex, sha256Js } from './sha256.js';

/** Contract §2.2 limits for one chunk. */
const MAX_RAW = 8 * 1024 * 1024 - 4096;
const encoder = new TextEncoder();

/**
 * Encodes one chunk (contract §8): `{schema, sessionId, chunkIndex, kind:
 * 'web.dom', tStart, tEnd, screenVisitId?, sha256, data}` as gzip JSON;
 * `sha256` is the hex digest of the uncompressed `data` JSON.
 */
export async function encodeChunk(sessionId: string, chunkIndex: number, c: { tStart: number; tEnd: number; screenVisitId: string | null; data: unknown }): Promise<Uint8Array | null> {
  const dataJson = JSON.stringify(c.data);
  const raw = encoder.encode(dataJson);
  if (raw.length > MAX_RAW) return null;
  const head = JSON.stringify({ schema: 1, sessionId, chunkIndex, kind: 'web.dom', tStart: c.tStart, tEnd: c.tEnd, ...(c.screenVisitId ? { screenVisitId: c.screenVisitId } : {}), sha256: await sha256Hex(raw) });
  return streamGzip.gzip(encoder.encode(`${head.substring(0, head.length - 1)},"data":${dataJson}}`));
}

function viewportNow(): Viewport {
  const html = document.documentElement;
  const dir = getComputedStyle(html).direction === 'rtl' ? 'rtl' : 'ltr';
  const lang = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(html.lang) ? html.lang : undefined;
  return { w: window.innerWidth, h: window.innerHeight, dir, ...(lang ? { lang } : {}) };
}

/** Chunk cadence (contract §8): close at 10 s, ~256 KiB raw or on a new screen visit; full snapshot at least every 60 s. */
export const CHUNK_MS = 10_000;
export const CHUNK_RAW_BYTES = 256 * 1024;
export const SNAPSHOT_EVERY_MS = 60_000;
export const MAX_MUTATIONS_PER_CHUNK = 5000;

/**
 * Mutations as the backend's chunk sanitizer accepts them (`src/experience/recording.ts`):
 * `add` inserts `node` under `parent` before `before` (end when null); `scroll` id 0 is the page.
 */
type Mutation =
  | { t: number; op: 'add'; parent: number; before: number | null; node: SNode }
  | { t: number; op: 'remove'; id: number }
  | { t: number; op: 'attr'; id: number; name: string; value: string | null }
  | { t: number; op: 'text'; id: number; text: string }
  | { t: number; op: 'scroll'; id: number; x: number; y: number }
  | { t: number; op: 'viewport'; w: number; h: number };

interface Viewport {
  w: number;
  h: number;
  dir: 'ltr' | 'rtl';
  lang?: string;
}

interface Chunk {
  tStart: number;
  tEnd: number;
  screenVisitId: string | null;
  data: {
    tab: string;
    /** Full masked node tree (contract §8.1), at the start of the chunk. */
    snapshot?: SNode;
    /** The snapshot was cut at the node limit. */
    truncated?: true;
    /** DOM changes, scroll positions and viewport changes in time order. */
    mutations: Mutation[];
    /** Viewport at the start of the chunk; changes are `viewport` mutations. */
    viewport: Viewport;
    unsupported: number;
  };
  bytes: number;
}

const idle = (fn: () => void): void => {
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (ric) ric(fn, { timeout: 500 });
  else setTimeout(fn, 50);
};

/** Creates a recorder for the current document; null when the browser cannot record (no MutationObserver/CompressionStream). */
export function createRecorder(host: RecorderHost): Recorder | null {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined' || typeof CompressionStream === 'undefined') return null;
  return new DomRecorder(host);
}

class DomRecorder implements Recorder {
  private mirror: Mirror;
  private mo: MutationObserver | null = null;
  private records: MutationRecord[] = [];
  private flushScheduled = false;
  private chunk: Chunk | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastSnapshotT = 0;
  private mode: 'live' | 'buffer' = 'live';
  private ring: Chunk[] = [];
  private stopped = false;
  private readonly undo: (() => void)[] = [];
  private readonly tab = Math.random().toString(36).substring(2, 10);
  private readonly throttle = new Map<string, number>();
  private emitting: Promise<unknown> = Promise.resolve();

  constructor(private readonly host: RecorderHost) {
    this.mirror = new Mirror({ maskSelectors: host.maskSelectors, scrub: host.scrub });
  }

  get unsupportedRegions(): number {
    return this.mirror.unsupported;
  }

  start(mode: 'live' | 'buffer'): void {
    this.mode = mode;
    this.newChunk(true);
    this.mo = new MutationObserver((recs) => {
      for (const r of recs) this.records.push(r);
      this.scheduleFlush();
    });
    this.mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    const on = (target: EventTarget, type: string, fn: (e: Event) => void) => {
      const h = (e: Event) => {
        try {
          fn(e);
        } catch (err) {
          this.host.log(`recording listener error ignored: ${String(err)}`);
        }
      };
      target.addEventListener(type, h, { capture: true, passive: true });
      this.undo.push(() => target.removeEventListener(type, h, { capture: true }));
    };
    on(document, 'scroll', (e) => {
      const target = e.target;
      const isDoc = target === document || target === document.documentElement || target === document.scrollingElement;
      const el = isDoc ? null : (target as Element);
      const id = isDoc ? 0 : this.mirror.idOf(el!);
      if (id === undefined || !this.allow(`s${id}`, 100)) return;
      const x = Math.max(0, Math.round(isDoc ? window.scrollX : el!.scrollLeft));
      const y = Math.max(0, Math.round(isDoc ? window.scrollY : el!.scrollTop));
      this.push({ t: this.host.t(), op: 'scroll', id, x, y }, 50);
    });
    // Focus and typing are not recorded: the server keeps only DOM, scroll and viewport changes.
    on(window, 'resize', () => {
      if (!this.allow('vp', 200)) return;
      this.push({ t: this.host.t(), op: 'viewport', w: Math.max(1, window.innerWidth), h: Math.max(1, window.innerHeight) }, 50);
    });
    this.timer = setInterval(() => this.tick(), 1000);
  }

  private allow(key: string, ms: number): boolean {
    const now = performance.now();
    if (now - (this.throttle.get(key) ?? -Infinity) < ms) return false;
    this.throttle.set(key, now);
    return true;
  }

  /** Scroll and viewport samples (DOM changes arrive through the observer). */
  private push(m: Mutation, bytes: number): void {
    const c = this.chunk;
    if (!c || this.stopped || c.data.mutations.length >= MAX_MUTATIONS_PER_CHUNK) return;
    c.data.mutations.push(m);
    c.bytes += bytes;
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    idle(() => {
      this.flushScheduled = false;
      this.processMutations();
    });
  }

  /** Turns observed DOM changes into sanitized mutation ops (in idle time). */
  private processMutations(): void {
    const recs = this.records;
    this.records = [];
    const c = this.chunk;
    if (!c || this.stopped || recs.length === 0) return;
    const t = this.host.t();
    const m = this.mirror;
    const out: Mutation[] = [];
    const added = new Set<Node>();
    for (const r of recs) {
      if (r.type === 'childList') {
        if (m.ignored(r.target)) continue;
        if ((r.target as Element).tagName === 'STYLE') {
          // Text children of <style> are CSS: re-sent whole through the CSS sanitizer, never as text nodes.
          const sid = m.idOf(r.target);
          if (sid !== undefined) out.push({ t, op: 'text', id: sid, text: sanitizeCss((r.target as Element).textContent ?? '') });
          continue;
        }
        for (const n of Array.from(r.removedNodes)) {
          const id = m.idOf(n);
          if (id !== undefined) {
            out.push({ t, op: 'remove', id });
            m.forget(n);
          }
          added.delete(n);
        }
        for (const n of Array.from(r.addedNodes)) added.add(n);
      } else if (r.type === 'attributes') {
        const el = r.target as Element;
        const id = m.idOf(el);
        if (id === undefined || m.ignored(el.parentNode ?? el) || !r.attributeName) continue;
        if (m.opaque.has(el)) continue;
        if (m.sensitive(el)) {
          // Became sensitive (type=password, data-bugcapsule-sensitive…): replace it by a masked box.
          out.push({ t, op: 'remove', id });
          m.forget(el);
          added.add(el);
          continue;
        }
        const raw = el.getAttribute(r.attributeName);
        const value = raw === null ? null : m.attr(el, r.attributeName, raw);
        if (raw !== null && value === null) continue;
        out.push({ t, op: 'attr', id, name: r.attributeName, value });
      } else if (r.type === 'characterData') {
        const id = m.idOf(r.target);
        if (id === undefined || m.ignored(r.target.parentNode ?? r.target)) continue;
        const parent = r.target.parentElement;
        if (parent?.tagName === 'STYLE') {
          const pid = m.idOf(parent);
          if (pid !== undefined) out.push({ t, op: 'text', id: pid, text: sanitizeCss(parent.textContent ?? '') });
        } else {
          out.push({ t, op: 'text', id, text: maskText(r.target.textContent ?? '') });
        }
      }
    }
    for (const n of added) {
      if (!n.isConnected || !n.parentNode) continue;
      if (m.idOf(n) !== undefined) continue; // already serialized as part of an added ancestor
      const parent = n.parentNode;
      const pid = parent === document ? undefined : m.idOf(parent);
      if (pid === undefined || m.ignored(parent)) continue;
      const node = m.serialize(n);
      if (!node) continue;
      let next: number | null = null;
      for (let s = n.nextSibling; s; s = s.nextSibling) {
        const sid = m.idOf(s);
        if (sid !== undefined) {
          next = sid;
          break;
        }
      }
      out.push({ t, op: 'add', parent: pid, before: next, node });
    }
    if (out.length === 0) return;
    if (c.data.mutations.length + out.length > MAX_MUTATIONS_PER_CHUNK) {
      // A storm of changes: a fresh snapshot is cheaper to send and play than the deltas.
      this.closeChunk();
      this.newChunk(true);
      return;
    }
    const bytes = JSON.stringify(out).length;
    c.data.mutations.push(...out);
    c.bytes += bytes;
    if (c.bytes >= CHUNK_RAW_BYTES) {
      this.closeChunk();
      this.newChunk(false);
    }
  }

  private takeSnapshot(c: Chunk, t: number): void {
    this.mirror = new Mirror({ maskSelectors: this.host.maskSelectors, scrub: this.host.scrub });
    const root = this.mirror.serialize(document.documentElement);
    if (!root) return;
    c.data.snapshot = root;
    if (this.mirror.truncated) c.data.truncated = true;
    c.data.mutations.push({ t, op: 'scroll', id: 0, x: Math.max(0, Math.round(window.scrollX)), y: Math.max(0, Math.round(window.scrollY)) });
  }

  private newChunk(withSnapshot: boolean): void {
    if (this.stopped) return;
    const t = this.host.t();
    const c: Chunk = {
      tStart: t,
      tEnd: t,
      screenVisitId: this.host.screenVisitId(),
      data: { tab: this.tab, mutations: [], viewport: viewportNow(), unsupported: 0 },
      bytes: 0,
    };
    if (withSnapshot) {
      // Pending records describe the old tree: the snapshot supersedes them.
      this.records = [];
      this.mo?.takeRecords();
      this.takeSnapshot(c, t);
      c.bytes += JSON.stringify(c.data.snapshot ?? null).length;
      this.lastSnapshotT = t;
    }
    this.chunk = c;
  }

  private closeChunk(): void {
    const c = this.chunk;
    this.chunk = null;
    if (!c || this.stopped) return;
    c.tEnd = Math.max(c.tStart, this.host.t());
    c.data.unsupported = this.mirror.unsupported;
    const d = c.data;
    // The server needs a snapshot or mutations in every chunk.
    const empty = !d.snapshot && d.mutations.length === 0;
    if (empty) return;
    if (this.mode === 'buffer') {
      this.ring.push(c);
      this.trimRing();
      return;
    }
    void this.emit(c);
  }

  /** Buffer mode keeps the newest chunks back to the last snapshot older than `bufferMs`. */
  private trimRing(): void {
    const cutoff = this.host.t() - this.host.bufferMs;
    let keepFrom = 0;
    for (let i = 0; i < this.ring.length; i++) if (this.ring[i]!.data.snapshot && this.ring[i]!.tStart <= cutoff) keepFrom = i;
    if (keepFrom > 0) this.ring.splice(0, keepFrom);
  }

  private tick(): void {
    if (this.stopped || !this.chunk) return;
    const t = this.host.t();
    const snapshotDue = t - this.lastSnapshotT >= (this.mode === 'buffer' ? Math.max(5000, this.host.bufferMs / 2) : SNAPSHOT_EVERY_MS);
    if (t - this.chunk.tStart >= CHUNK_MS || snapshotDue) {
      this.processMutations();
      this.closeChunk();
      this.newChunk(snapshotDue);
    }
  }

  promote(): void {
    if (this.mode !== 'buffer' || this.stopped) return;
    this.mode = 'live';
    this.processMutations();
    this.closeChunk();
    const ring = this.ring;
    this.ring = [];
    for (const c of ring) void this.emit(c);
    this.newChunk(true);
  }

  /** Encodes and stores chunks one at a time, in order (chunk indexes follow time). */
  private emit(c: Chunk): Promise<unknown> {
    const run = async () => {
      if (!this.host.active()) return;
      const sessionId = this.host.sessionId();
      const index = await this.host.nextChunkIndex();
      const body = await encodeChunk(sessionId, index, c);
      if (!body) return this.host.log('a recording chunk was over 8 MiB and was dropped');
      if (!(await this.host.store(body, index))) this.stop();
    };
    this.emitting = this.emitting.then(run, run).catch((e) => this.host.log(`recording chunk failed: ${String(e)}`));
    return this.emitting;
  }

  checkpoint(): Promise<unknown> {
    if (this.stopped || this.mode === 'buffer') return Promise.resolve();
    this.processMutations();
    this.closeChunk();
    this.newChunk(false);
    return this.emitting;
  }

  newVisit(): void {
    if (this.stopped) return;
    this.processMutations();
    this.closeChunk();
    this.newChunk(true);
  }

  stop(): void {
    if (this.stopped) return;
    try {
      this.processMutations();
      this.closeChunk();
    } catch {
      // never break the app
    }
    this.stopped = true;
    this.mo?.disconnect();
    this.mo = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const u of this.undo.splice(0)) u();
    this.ring = [];
    this.records = [];
  }
}
