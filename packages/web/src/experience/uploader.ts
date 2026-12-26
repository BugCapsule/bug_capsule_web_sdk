import type { EaStore, QueueKind, QueueRecord } from './store.js';
import type { EaSendResult, EaTransport } from './transport.js';

export const BACKOFF_BASE_MS = 2000;
export const BACKOFF_MAX_MS = 5 * 60_000;
/** Keepalive request bodies are limited to 64 KiB by browsers (shared by all in-flight keepalive requests). */
export const KEEPALIVE_MAX_BYTES = 60 * 1024;
/** Lease lifetime and heartbeat (insecure origins): a page that went away blocks others for at most LEASE_MS. */
const LEASE_MS = 10_000;
const LEASE_RENEW_MS = 4_000;

const decoder = new TextDecoder();

/** Batch bodies are stored with `"sentAt":0`; the send time is written in at upload (contract §3.3). */
export function withSentAt(body: Uint8Array, sentAt: number): string {
  return decoder.decode(body).replace('"sentAt":0', `"sentAt":${Math.floor(sentAt)}`);
}

export interface UploaderOptions {
  store: EaStore;
  transport: EaTransport;
  now?: () => number;
  random?: () => number;
  /** Uploads are allowed now (consent, kill switch, remote config fresh, online). */
  allowed: (kind: QueueKind) => boolean;
  /** Per-record gate (e.g. a chunk waits until its own session was acknowledged as recording); skipped records stay queued. */
  recordAllowed?: (kind: QueueKind, rec: QueueRecord) => boolean;
  /** Called for every finished upload (ok/rejected), the kill switch (disabled) and a backend without EA (unsupported). */
  onResult: (kind: QueueKind, record: QueueRecord, result: EaSendResult) => void;
  lockName?: string;
}

/**
 * Sends queued batches and chunks, oldest first, one at a time per kind. A
 * retryable failure stops the pass and backs off 2 s → 5 min (×2, ±20 %
 * jitter) or `Retry-After` when longer. Final rejections are deleted. `abort`
 * cancels in-flight requests at once (consent withdrawal, stop, kill).
 */
export class EaUploader {
  private readonly failures: Record<QueueKind, number> = { batch: 0, chunk: 0 };
  private readonly retryAt: Record<QueueKind, number> = { batch: 0, chunk: 0 };
  private readonly running: Partial<Record<QueueKind, Promise<void>>> = {};
  private readonly followUp: Partial<Record<QueueKind, Promise<void>>> = {};
  private timers: Partial<Record<QueueKind, ReturnType<typeof setTimeout>>> = {};
  private controller = new AbortController();
  private epoch = 0;
  private stopped = false;

  constructor(private readonly o: UploaderOptions) {}

  private get now() {
    return (this.o.now ?? Date.now)();
  }

  /** Milliseconds until the next retry of `kind` (0 when not backing off). */
  backoffMs(kind: QueueKind): number {
    return Math.max(0, this.retryAt[kind] - this.now);
  }

  failureCount(kind: QueueKind): number {
    return this.failures[kind];
  }

  flush(kind: QueueKind, opts: { keepalive?: boolean; force?: boolean } = {}): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (!opts.force && this.retryAt[kind] > this.now) return Promise.resolve();
    const prior = this.running[kind];
    if (prior) {
      // A pass snapshots the queue once. A concurrent flush may have sealed new
      // records since that snapshot. Share one follow-up pass per queue.
      const epoch = this.epoch;
      if (opts.keepalive) return prior.then(() => epoch === this.epoch ? this.flush(kind, opts) : undefined);
      return this.followUp[kind] ??= prior.then(() => {
        delete this.followUp[kind];
        if (epoch === this.epoch) return this.flush(kind, opts);
      }, (err) => {
        delete this.followUp[kind];
        throw err;
      });
    }
    const p = this.withLock(kind, () => this.pass(kind, opts.keepalive === true)).finally(() => {
      if (this.running[kind] === p) delete this.running[kind];
    });
    this.running[kind] = p;
    return p;
  }

  private readonly owner = Math.random().toString(36).substring(2);
  /** Lease names this uploader holds (insecure origins only). */
  private readonly leases = new Set<string>();

  /** One tab uploads a queue at a time; another tab finding it busy skips (the records are shared). */
  private async withLock(kind: QueueKind, fn: () => Promise<void>): Promise<void> {
    if (!this.o.lockName) return fn();
    const name = `${this.o.lockName}:${kind}`;
    const locks = (globalThis.navigator as Navigator | undefined)?.locks;
    if (locks?.request) {
      await locks.request(name, { ifAvailable: true }, async (lock) => {
        if (lock) await fn();
      });
      return;
    }
    // Insecure origins have no Web Locks: an expiring lease record in the queue database,
    // kept alive by a heartbeat while held. A page that went away stops renewing, so its
    // lease lapses within LEASE_MS. A hidden page's last keepalive pass takes no lease.
    if (!this.o.store.shared || this.hidden) return fn();
    if (!(await this.renew(name))) return;
    this.leases.add(name);
    const beat = setInterval(() => {
      if (!this.hidden) void this.renew(name);
    }, LEASE_RENEW_MS);
    try {
      await fn();
    } finally {
      clearInterval(beat);
      this.leases.delete(name);
      await this.o.store.releaseLease(name, this.owner).catch(() => {});
    }
  }

  private renew(name: string): Promise<boolean> {
    return this.o.store.tryLease(name, this.owner, LEASE_MS, this.now).catch(() => false);
  }

  private hidden = false;

  /** Back from the back/forward cache: uploads take leases again. */
  resumeLeases(): void {
    this.hidden = false;
  }

  /** Page hide: give up held leases now (best effort; they expire anyway). */
  releaseLeases(): void {
    this.hidden = true;
    for (const name of this.leases) void this.o.store.releaseLease(name, this.owner).catch(() => {});
  }

  private async pass(kind: QueueKind, keepalive: boolean): Promise<void> {
    const epoch = this.epoch;
    let records: QueueRecord[];
    try {
      records = await this.o.store.list(kind);
    } catch {
      return;
    }
    for (const rec of records) {
      if (this.stopped || epoch !== this.epoch || !this.o.allowed(kind)) return;
      if (keepalive && rec.size > KEEPALIVE_MAX_BYTES) continue;
      if (this.o.recordAllowed && !this.o.recordAllowed(kind, rec)) continue;
      const signal = this.controller.signal;
      let result: EaSendResult;
      try {
        result =
          kind === 'batch'
            ? await this.o.transport.sendBatch(withSentAt(rec.body, this.now), { keepalive, signal })
            : await this.o.transport.sendChunk(rec.body, { signal });
      } catch (e) {
        result = { status: 'retry', code: String(e) };
      }
      if (epoch !== this.epoch) return; // purged while in flight: forget the result
      if (result.status === 'retry') {
        this.failures[kind]++;
        const exp = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(this.failures[kind] - 1, 16));
        let delay = Math.round(exp * (0.8 + (this.o.random ?? Math.random)() * 0.4));
        if (result.retryAfterMs !== undefined && result.retryAfterMs > delay) delay = result.retryAfterMs;
        this.retryAt[kind] = this.now + delay;
        this.schedule(kind, delay);
        return;
      }
      if (result.status === 'disabled' || result.status === 'unsupported') {
        this.o.onResult(kind, rec, result);
        return;
      }
      this.failures[kind] = 0;
      this.retryAt[kind] = 0;
      await this.o.store.remove([rec.id]).catch(() => {});
      this.o.onResult(kind, rec, result);
    }
  }

  private schedule(kind: QueueKind, delay: number): void {
    const t = this.timers[kind];
    if (t) clearTimeout(t);
    this.timers[kind] = setTimeout(() => {
      delete this.timers[kind];
      void this.flush(kind);
    }, delay);
  }

  /** Cancels in-flight uploads and pending retries; results of cancelled requests are ignored. */
  abort(): void {
    this.epoch++;
    this.controller.abort();
    this.controller = new AbortController();
    for (const t of Object.values(this.timers)) if (t) clearTimeout(t);
    this.timers = {};
    this.failures.batch = this.failures.chunk = 0;
    this.retryAt.batch = this.retryAt.chunk = 0;
  }

  dispose(): void {
    this.abort();
    this.stopped = true;
  }
}
