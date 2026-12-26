/**
 * Experience Analytics persistence: its own IndexedDB database (the core
 * `bugcapsule` database and its version are untouched), with an in-memory
 * fallback. Sequence numbers are allocated inside the same readwrite
 * transaction that stores a batch, so tabs sharing a session never reuse a
 * `seq` (IndexedDB serializes the transactions across tabs).
 */

import { done, eaDatabaseName, idPrefix, request as req } from '../storage/idb.js';


export type QueueKind = 'batch' | 'chunk';

export interface QueueRecord {
  /** `<createdAt padded>_<kind>_<uuid>`: oldest first when sorted. */
  id: string;
  kind: QueueKind;
  createdAt: number;
  sessionId: string;
  size: number;
  body: Uint8Array;
  /** Events in a batch record (drop accounting when evicted). */
  events?: number;
  /** The `dropped` count this batch carries; passed on to the next batch if it is evicted. */
  carried?: number;
}

export interface QueueLimits {
  maxCount: number;
  maxBytes: number;
  maxAgeMs: number;
}

export interface EaStore {
  readonly shared: boolean;
  /**
   * Atomically: reserves `count` sequence numbers for `counter`, then puts
   * the record built from the first one, evicting expired/oldest records of
   * its kind beyond `limits`. Resolves the first sequence number and whether
   * the record was kept.
   */
  sealWithSeq(counter: string, count: number, build: (firstSeq: number) => QueueRecord, limits: QueueLimits, now: number): Promise<{ first: number; kept: boolean; evictedEvents: number; evictedCarried: number }>;
  /** Stores a record, evicting expired/oldest records of its kind beyond `limits`; false when it was not kept. */
  put(record: QueueRecord, limits: QueueLimits, now: number): Promise<boolean>;
  /** Atomic counter (recording chunk index). */
  next(counter: string, now: number): Promise<number>;
  list(kind: QueueKind): Promise<QueueRecord[]>;
  remove(ids: string[]): Promise<void>;
  /** Deletes queued records (optionally only one kind). */
  purge(kind?: QueueKind): Promise<void>;
  /** Deletes everything, counters included. */
  clear(): Promise<void>;
  getKv<T>(key: string): Promise<T | undefined>;
  setKv(key: string, value: unknown): Promise<void>;
  /** Cross-tab lease (one transaction) where Web Locks are unavailable (insecure origins). */
  tryLease(name: string, owner: string, ttlMs: number, now: number): Promise<boolean>;
  releaseLease(name: string, owner: string): Promise<void>;
  close(): void;
}

interface Lease {
  owner: string;
  until: number;
}

/** Zero-padded time prefix of record ids (the core outbox's `idPrefix`). */
export const padTime = idPrefix;

/** Ids to evict: expired first, then oldest while over count or bytes. */
export function evictions(records: QueueRecord[], limits: QueueLimits, now: number): string[] {
  const sorted = [...records].sort((a, b) => (a.id < b.id ? -1 : 1));
  const remove: string[] = [];
  const live: QueueRecord[] = [];
  for (const r of sorted) {
    if (now - r.createdAt > limits.maxAgeMs) remove.push(r.id);
    else live.push(r);
  }
  let bytes = live.reduce((s, r) => s + r.size, 0);
  let count = live.length;
  for (const r of live) {
    if (count <= limits.maxCount && bytes <= limits.maxBytes) break;
    remove.push(r.id);
    count--;
    bytes -= r.size;
  }
  return remove;
}

interface Counter {
  next: number;
  at: number;
}

const COUNTER_TTL_MS = 8 * 86_400_000;

export class MemoryEaStore implements EaStore {
  readonly shared = false;
  readonly records = new Map<string, QueueRecord>();
  readonly kv = new Map<string, unknown>();

  async sealWithSeq(counter: string, count: number, build: (firstSeq: number) => QueueRecord, limits: QueueLimits, now: number) {
    const c = (this.kv.get(`c:${counter}`) as Counter | undefined)?.next ?? 0;
    this.kv.set(`c:${counter}`, { next: c + count, at: now });
    const rec = build(c);
    const all = [...this.records.values()].filter((r) => r.kind === rec.kind);
    const remove = evictions([...all, rec], limits, now);
    const gone = all.filter((r) => remove.includes(r.id));
    const evictedEvents = gone.reduce((n, r) => n + (r.events ?? 0), 0);
    const evictedCarried = gone.reduce((n, r) => n + (r.carried ?? 0), 0);
    for (const id of remove) this.records.delete(id);
    const kept = !remove.includes(rec.id);
    if (kept) this.records.set(rec.id, rec);
    return { first: c, kept, evictedEvents, evictedCarried };
  }
  async put(rec: QueueRecord, limits: QueueLimits, now: number) {
    return (await this.sealWithSeq('none', 0, () => rec, limits, now)).kept;
  }
  async next(counter: string, now: number) {
    const c = (this.kv.get(`c:${counter}`) as Counter | undefined)?.next ?? 0;
    this.kv.set(`c:${counter}`, { next: c + 1, at: now });
    return c;
  }
  async list(kind: QueueKind) {
    return [...this.records.values()].filter((r) => r.kind === kind).sort((a, b) => (a.id < b.id ? -1 : 1));
  }
  async remove(ids: string[]) {
    for (const id of ids) this.records.delete(id);
  }
  async purge(kind?: QueueKind) {
    for (const [id, r] of this.records) if (!kind || r.kind === kind) this.records.delete(id);
  }
  async clear() {
    this.records.clear();
    this.kv.clear();
  }
  async getKv<T>(key: string) {
    return this.kv.get(`k:${key}`) as T | undefined;
  }
  async setKv(key: string, value: unknown) {
    this.kv.set(`k:${key}`, value);
  }
  async tryLease(name: string, owner: string, ttlMs: number, now: number) {
    const cur = this.kv.get(`l:${name}`) as Lease | undefined;
    if (cur && cur.until > now && cur.owner !== owner) return false;
    this.kv.set(`l:${name}`, { owner, until: now + ttlMs });
    return true;
  }
  async releaseLease(name: string, owner: string) {
    if ((this.kv.get(`l:${name}`) as Lease | undefined)?.owner === owner) this.kv.delete(`l:${name}`);
  }
  close() {}
}


const isRecord = (v: unknown): v is QueueRecord => {
  const r = v as QueueRecord | null;
  return !!r && typeof r.id === 'string' && (r.kind === 'batch' || r.kind === 'chunk') && r.body instanceof Uint8Array && typeof r.createdAt === 'number';
};

class IdbEaStore implements EaStore {
  readonly shared = true;
  constructor(private readonly db: IDBDatabase) {
    db.onversionchange = () => db.close();
  }

  async sealWithSeq(counter: string, count: number, build: (firstSeq: number) => QueueRecord, limits: QueueLimits, now: number) {
    const tx = this.db.transaction(['queue', 'kv'], 'readwrite');
    const completed = done(tx);
    const kv = tx.objectStore('kv');
    const q = tx.objectStore('queue');
    const c = ((await req(kv.get(`c:${counter}`))) as Counter | undefined)?.next ?? 0;
    kv.put({ next: c + count, at: now } satisfies Counter, `c:${counter}`);
    const rec = build(c);
    const all = ((await req(q.getAll())) as unknown[]).filter(isRecord).filter((r) => r.kind === rec.kind);
    const remove = evictions([...all, rec], limits, now);
    const gone = all.filter((r) => remove.includes(r.id));
    const evictedEvents = gone.reduce((n, r) => n + (r.events ?? 0), 0);
    const evictedCarried = gone.reduce((n, r) => n + (r.carried ?? 0), 0);
    for (const id of remove) if (id !== rec.id) q.delete(id);
    const kept = !remove.includes(rec.id);
    if (kept) q.put(rec);
    await completed;
    return { first: c, kept, evictedEvents, evictedCarried };
  }

  async put(rec: QueueRecord, limits: QueueLimits, now: number) {
    const tx = this.db.transaction('queue', 'readwrite');
    const completed = done(tx);
    const q = tx.objectStore('queue');
    const all = ((await req(q.getAll())) as unknown[]).filter(isRecord).filter((r) => r.kind === rec.kind);
    const remove = evictions([...all, rec], limits, now);
    for (const id of remove) if (id !== rec.id) q.delete(id);
    const kept = !remove.includes(rec.id);
    if (kept) q.put(rec);
    await completed;
    return kept;
  }

  async next(counter: string, now: number) {
    const tx = this.db.transaction('kv', 'readwrite');
    const completed = done(tx);
    const kv = tx.objectStore('kv');
    const c = ((await req(kv.get(`c:${counter}`))) as Counter | undefined)?.next ?? 0;
    kv.put({ next: c + 1, at: now } satisfies Counter, `c:${counter}`);
    await completed;
    return c;
  }

  async list(kind: QueueKind) {
    const tx = this.db.transaction('queue', 'readonly');
    const all = (await req(tx.objectStore('queue').getAll())) as unknown[];
    return all.filter(isRecord).filter((r) => r.kind === kind).sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  async remove(ids: string[]) {
    if (ids.length === 0) return;
    const tx = this.db.transaction('queue', 'readwrite');
    const completed = done(tx);
    for (const id of ids) tx.objectStore('queue').delete(id);
    await completed;
  }

  async purge(kind?: QueueKind) {
    const tx = this.db.transaction('queue', 'readwrite');
    const completed = done(tx);
    const q = tx.objectStore('queue');
    if (!kind) q.clear();
    else for (const r of (await req(q.getAll())) as unknown[]) if (isRecord(r) && r.kind === kind) q.delete(r.id);
    await completed;
  }

  async clear() {
    const tx = this.db.transaction(['queue', 'kv'], 'readwrite');
    const completed = done(tx);
    tx.objectStore('queue').clear();
    tx.objectStore('kv').clear();
    await completed;
  }

  async getKv<T>(key: string) {
    const tx = this.db.transaction('kv', 'readonly');
    return (await req(tx.objectStore('kv').get(`k:${key}`))) as T | undefined;
  }

  async setKv(key: string, value: unknown) {
    const tx = this.db.transaction('kv', 'readwrite');
    const completed = done(tx);
    tx.objectStore('kv').put(value, `k:${key}`);
    await completed;
  }

  async tryLease(name: string, owner: string, ttlMs: number, now: number) {
    const tx = this.db.transaction('kv', 'readwrite');
    const completed = done(tx);
    const kv = tx.objectStore('kv');
    const cur = (await req(kv.get(`l:${name}`))) as Lease | undefined;
    const free = !cur || cur.until <= now || cur.owner === owner;
    if (free) kv.put({ owner, until: now + ttlMs } satisfies Lease, `l:${name}`);
    await completed;
    return free;
  }

  async releaseLease(name: string, owner: string) {
    const tx = this.db.transaction('kv', 'readwrite');
    const completed = done(tx);
    const kv = tx.objectStore('kv');
    if (((await req(kv.get(`l:${name}`))) as Lease | undefined)?.owner === owner) kv.delete(`l:${name}`);
    await completed;
  }

  /** Drops sequence counters of sessions not touched for 8 days. */
  async pruneCounters(now: number) {
    const tx = this.db.transaction('kv', 'readwrite');
    const completed = done(tx);
    const kv = tx.objectStore('kv');
    const keys = await req(kv.getAllKeys());
    for (const key of keys) {
      if (typeof key !== 'string' || !key.startsWith('c:')) continue;
      const v = (await req(kv.get(key))) as Counter | undefined;
      if (!v || now - v.at > COUNTER_TTL_MS) kv.delete(key);
    }
    await completed;
  }

  close() {
    this.db.close();
  }
}


/** Opens the Experience Analytics database; memory when IndexedDB is unusable (then sessions are per tab). */
export async function openEaStore(storageName: string, timeoutMs = 3000): Promise<EaStore> {
  if (typeof indexedDB === 'undefined') return new MemoryEaStore();
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('IndexedDB open timed out')), timeoutMs);
      const r = indexedDB.open(eaDatabaseName(storageName), 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('queue')) d.createObjectStore('queue', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      };
      r.onsuccess = () => {
        clearTimeout(timer);
        resolve(r.result);
      };
      r.onerror = () => {
        clearTimeout(timer);
        reject(r.error ?? new Error('IndexedDB open failed'));
      };
      r.onblocked = () => {
        clearTimeout(timer);
        reject(new Error('IndexedDB open blocked'));
      };
    });
    const store = new IdbEaStore(db);
    void store.pruneCounters(Date.now()).catch(() => {});
    return store;
  } catch {
    return new MemoryEaStore();
  }
}
