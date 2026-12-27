/**
 * Persistence for the SDK: IndexedDB when available, an in-memory fallback
 * otherwise (private windows that block IndexedDB, sandboxed iframes, tests).
 * Every operation rejects instead of throwing synchronously so callers can
 * catch quota and corruption errors without ever affecting the app.
 */
export interface StoredCapsule {
  /** `<enqueuedAtMs>_<capsuleId>`: oldest first when sorted. */
  id: string;
  /** The capsule id, or the envelope id in the `envelopes` store. */
  capsuleId: string;
  enqueuedAt: number;
  size: number;
  bytes: Uint8Array;
}

/** `envelopes`: the monitoring outbox (monitoring-v1 §1), separate from capsules. */
export type StoreName = 'outbox' | 'captures' | 'envelopes';

export interface SdkStorage {
  readonly persistent: boolean;
  /** Atomic read-modify-write of one object store (serialized across tabs by IndexedDB). */
  update<T>(store: StoreName, fn: (records: StoredCapsule[]) => { put?: StoredCapsule[]; remove?: string[]; result: T }): Promise<T>;
  list(store: StoreName): Promise<StoredCapsule[]>;
  remove(store: StoreName, ids: string[]): Promise<void>;
  /** Deletes records enqueued before `cutoffMs` by key range, without reading them. */
  removeOlderThan(store: StoreName, cutoffMs: number): Promise<void>;
  getKv<T>(key: string): Promise<T | undefined>;
  setKv(key: string, value: unknown): Promise<void>;
  /**
   * Takes the named lease for `owner` until `now + ttlMs` when it is free or
   * expired (one atomic transaction, so only one tab wins). Cross-tab mutual
   * exclusion where Web Locks are unavailable (insecure origins).
   */
  tryLease(name: string, owner: string, ttlMs: number, now: number): Promise<boolean>;
  releaseLease(name: string, owner: string): Promise<void>;
  /**
   * Deletes everything the SDK keeps (queued capsules and envelopes, saved
   * captures, cached remote config, retry state) in one transaction. Leases
   * are kept so a tab uploading right now still holds its lock.
   */
  clear(): Promise<void>;
  close(): void;
}

/** The Experience Analytics database (its own database; `experience/store.ts` opens it). */
export const eaDatabaseName = (storageName: string): string => (storageName === 'bugcapsule' ? 'bugcapsule-experience' : `bugcapsule-experience:${storageName}`);

/**
 * EA-51c C1 / D77: the localStorage key whose change tells the Experience Analytics engines running in other tabs of
 * this origin that Experience Analytics data was deleted (`clear:…` with the device id, `stop:…` otherwise). The
 * runtime turns it into a `clear` or `purge` signal (see `Runtime.installLifecycle`).
 */
export const eaPurgeKey = (storageName: string): string => `bugcapsule:${storageName}:ea.purge`;

/** Tells the other tabs (see {@link eaPurgeKey}); a new value every time, so every call is an event. */
export function signalEaPurge(storageName: string, deviceId: boolean): void {
  try {
    globalThis.localStorage?.setItem(eaPurgeKey(storageName), `${deviceId ? 'clear' : 'stop'}:${Date.now()}:${Math.random()}`);
  } catch {
    // blocked storage: other tabs learn of it at their next load
  }
}

/**
 * Deletes Experience Analytics data on this device when no Experience Analytics engine is running on this page
 * (EA-51b N1: `stop()`, consent withdrawal and `clearLocalData()` before or without `experience.start()`): the unload
 * stash (it holds the raw user id), the session and the queued records; with `deviceId`, the anonymous device id and
 * the sequence counters too. Consent choices are kept. Engines running in other tabs are told (D77 a) and drop their
 * own unsent data. The database itself stays (D77 c: deleting it closed those tabs' connections, so they stopped
 * sending) and is never created here.
 */
export async function purgeEaLocal(storageName: string, deviceId: boolean, kvs?: (Pick<Storage, 'removeItem'> | null)[]): Promise<void> {
  for (const kv of kvs ?? (['localStorage', 'sessionStorage'] as const).map((n) => { try { return globalThis[n] ?? null; } catch { return null; } }))
    for (const k of deviceId ? ['stash', 'session', 'anon'] : ['stash', 'session']) {
      try {
        kv?.removeItem(`bugcapsule:${storageName}:ea.${k}`);
      } catch {
        // blocked storage
      }
    }
  signalEaPurge(storageName, deviceId);
  if (typeof indexedDB === 'undefined') return;
  await new Promise<void>((resolve) => {
    try {
      const r = indexedDB.open(eaDatabaseName(storageName));
      // Not there: aborting the upgrade leaves no database behind.
      r.onupgradeneeded = () => r.transaction?.abort();
      r.onerror = r.onblocked = () => resolve();
      r.onsuccess = () => {
        const db = r.result;
        try {
          const tx = db.transaction(['queue', 'kv'], 'readwrite');
          tx.objectStore('queue').clear();
          if (deviceId) tx.objectStore('kv').clear();
          tx.oncomplete = tx.onerror = tx.onabort = () => {
            db.close();
            resolve();
          };
        } catch {
          db.close();
          resolve();
        }
      };
    } catch {
      resolve();
    }
  });
}

/** The id prefix of a record enqueued at `ms` (see {@link StoredCapsule.id}). */
export const idPrefix = (ms: number): string => String(Math.max(0, Math.floor(ms))).padStart(15, '0');

const isLeaseKey = (key: IDBValidKey) => typeof key === 'string' && key.startsWith('lease:');
const ALL_STORES: StoreName[] = ['outbox', 'captures', 'envelopes'];

interface Lease {
  owner: string;
  until: number;
}

/** 2 added the `envelopes` store. */
const VERSION = 2;

/** Shared with the Experience Analytics store. */
export function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

export function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function isRecord(v: unknown): v is StoredCapsule {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return typeof r.id === 'string' && typeof r.capsuleId === 'string' && typeof r.enqueuedAt === 'number' && r.bytes instanceof Uint8Array;
}

class IdbStorage implements SdkStorage {
  readonly persistent = true;
  constructor(private readonly db: IDBDatabase) {
    db.onversionchange = () => db.close();
  }

  async update<T>(
    store: StoreName,
    fn: (records: StoredCapsule[]) => { put?: StoredCapsule[]; remove?: string[]; result: T },
  ): Promise<T> {
    const tx = this.db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    const completed = done(tx);
    const raw = await request(os.getAll());
    const corrupt: string[] = [];
    const records: StoredCapsule[] = [];
    for (const r of raw) {
      if (isRecord(r)) records.push(r);
      else if (typeof (r as { id?: unknown })?.id === 'string') corrupt.push((r as { id: string }).id);
    }
    records.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const { put = [], remove = [], result } = fn(records);
    for (const id of [...corrupt, ...remove]) os.delete(id);
    for (const r of put) os.put(r);
    await completed;
    return result;
  }

  async list(store: StoreName): Promise<StoredCapsule[]> {
    return this.update(store, (records) => ({ result: records }));
  }

  async remove(store: StoreName, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const tx = this.db.transaction(store, 'readwrite');
    const completed = done(tx);
    for (const id of ids) tx.objectStore(store).delete(id);
    await completed;
  }

  async removeOlderThan(store: StoreName, cutoffMs: number): Promise<void> {
    const tx = this.db.transaction(store, 'readwrite');
    const completed = done(tx);
    // Ids start with the zero-padded enqueue time, so key order is age order.
    tx.objectStore(store).delete(IDBKeyRange.upperBound(idPrefix(cutoffMs), true));
    await completed;
  }

  async getKv<T>(key: string): Promise<T | undefined> {
    const tx = this.db.transaction('kv', 'readonly');
    return (await request(tx.objectStore('kv').get(key))) as T | undefined;
  }

  async setKv(key: string, value: unknown): Promise<void> {
    const tx = this.db.transaction('kv', 'readwrite');
    const completed = done(tx);
    tx.objectStore('kv').put(value, key);
    await completed;
  }

  async tryLease(name: string, owner: string, ttlMs: number, now: number): Promise<boolean> {
    const tx = this.db.transaction('kv', 'readwrite');
    const kv = tx.objectStore('kv');
    const completed = done(tx);
    const current = (await request(kv.get(`lease:${name}`))) as Lease | undefined;
    const free = !current || current.until <= now || current.owner === owner;
    if (free) kv.put({ owner, until: now + ttlMs } satisfies Lease, `lease:${name}`);
    await completed;
    return free;
  }

  async releaseLease(name: string, owner: string): Promise<void> {
    const tx = this.db.transaction('kv', 'readwrite');
    const kv = tx.objectStore('kv');
    const completed = done(tx);
    const current = (await request(kv.get(`lease:${name}`))) as Lease | undefined;
    if (current?.owner === owner) kv.delete(`lease:${name}`);
    await completed;
  }

  async clear(): Promise<void> {
    const tx = this.db.transaction([...ALL_STORES, 'kv'], 'readwrite');
    const completed = done(tx);
    for (const store of ALL_STORES) tx.objectStore(store).clear();
    const kv = tx.objectStore('kv');
    for (const key of await request(kv.getAllKeys())) if (!isLeaseKey(key)) kv.delete(key);
    await completed;
  }

  close(): void {
    this.db.close();
  }
}

/** Used when IndexedDB is unavailable: nothing survives a reload. */
export class MemoryStorage implements SdkStorage {
  readonly persistent = false;
  private readonly stores: Record<StoreName, Map<string, StoredCapsule>> = { outbox: new Map(), captures: new Map(), envelopes: new Map() };
  private readonly kv = new Map<string, unknown>();

  async update<T>(
    store: StoreName,
    fn: (records: StoredCapsule[]) => { put?: StoredCapsule[]; remove?: string[]; result: T },
  ): Promise<T> {
    const s = this.stores[store];
    const records = [...s.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const { put = [], remove = [], result } = fn(records);
    for (const id of remove) s.delete(id);
    for (const r of put) s.set(r.id, r);
    return result;
  }
  async list(store: StoreName): Promise<StoredCapsule[]> {
    return this.update(store, (records) => ({ result: records }));
  }
  async remove(store: StoreName, ids: string[]): Promise<void> {
    for (const id of ids) this.stores[store].delete(id);
  }
  async removeOlderThan(store: StoreName, cutoffMs: number): Promise<void> {
    const bound = idPrefix(cutoffMs);
    for (const id of [...this.stores[store].keys()]) if (id < bound) this.stores[store].delete(id);
  }
  async getKv<T>(key: string): Promise<T | undefined> {
    return structuredCloneSafe(this.kv.get(key)) as T | undefined;
  }
  async setKv(key: string, value: unknown): Promise<void> {
    this.kv.set(key, structuredCloneSafe(value));
  }
  async tryLease(name: string, owner: string, ttlMs: number, now: number): Promise<boolean> {
    const current = this.kv.get(`lease:${name}`) as Lease | undefined;
    if (current && current.until > now && current.owner !== owner) return false;
    this.kv.set(`lease:${name}`, { owner, until: now + ttlMs });
    return true;
  }
  async releaseLease(name: string, owner: string): Promise<void> {
    if ((this.kv.get(`lease:${name}`) as Lease | undefined)?.owner === owner) this.kv.delete(`lease:${name}`);
  }
  async clear(): Promise<void> {
    for (const store of ALL_STORES) this.stores[store].clear();
    for (const key of [...this.kv.keys()]) if (!isLeaseKey(key)) this.kv.delete(key);
  }
  close(): void {}
}

function structuredCloneSafe<T>(v: T): T {
  return v === undefined ? v : typeof structuredClone === 'function' ? structuredClone(v) : (JSON.parse(JSON.stringify(v)) as T);
}

/** Opens (or creates) the SDK database; falls back to memory when IndexedDB is unusable. */
export async function openStorage(name: string, timeoutMs = 3000): Promise<SdkStorage> {
  if (typeof indexedDB === 'undefined') return new MemoryStorage();
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('IndexedDB open timed out')), timeoutMs);
      const req = indexedDB.open(name, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const store of ['outbox', 'captures', 'envelopes']) {
          if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = () => {
        clearTimeout(timer);
        resolve(req.result);
      };
      req.onerror = () => {
        clearTimeout(timer);
        reject(req.error ?? new Error('IndexedDB open failed'));
      };
      req.onblocked = () => {
        clearTimeout(timer);
        reject(new Error('IndexedDB open blocked by another tab'));
      };
    });
    return new IdbStorage(db);
  } catch {
    return new MemoryStorage();
  }
}
