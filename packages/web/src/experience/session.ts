import { uuid4 } from '../monitoring/ids.js';
import type { RecordingState } from './protocol.js';

/**
 * The Experience Analytics session (contract §6.1, D23): one session per
 * browser profile and origin while there is activity, shared by tabs and
 * page loads within the inactivity timeout (default 30 min), so an
 * external payment redirect that returns in time continues it. It ends on
 * timeout, `reset()`, identity switch, consent withdrawal and the kill
 * switch. State lives in localStorage (shared) when the queue database is
 * shared, else in sessionStorage (per tab: sequence numbers could not be
 * coordinated across tabs).
 */
export interface SessionState {
  id: string;
  startedAt: number;
  lastActivity: number;
  anonymousId: string;
  /** Local hash of the identified user (account switch detection); the raw id is never stored. */
  who?: string;
  analytics: { rate: number; sampled: boolean };
  recording: { state: RecordingState; rate: number; reason?: string } | null;
  attributionSent: boolean;
  continuationOf?: string;
  /** Last screen key, for navigation across page loads. */
  lastScreen?: string;
  events: number;
  dropped: number;
}

export interface KeyValue {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

export class MemoryKeyValue implements KeyValue {
  readonly m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

function safeStorage(kind: 'localStorage' | 'sessionStorage'): KeyValue | null {
  try {
    const s = (globalThis as unknown as Record<string, Storage | undefined>)[kind];
    if (!s) return null;
    const probe = '__bc_ea_probe__';
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return null;
  }
}

/** localStorage (shared) and sessionStorage (per tab), each falling back to memory. */
export function browserKeyValues(): { local: KeyValue; session: KeyValue; persistent: boolean } {
  const local = safeStorage('localStorage');
  const session = safeStorage('sessionStorage');
  return { local: local ?? new MemoryKeyValue(), session: session ?? new MemoryKeyValue(), persistent: local !== null };
}

/** FNV-1a 64 of the user id salted with the device id: detects account switches locally, never sent. */
export function identityHash(userId: string, salt: string): string {
  let h = 0xcbf29ce484222325n;
  for (const ch of `${salt}|${userId}`) {
    h ^= BigInt(ch.codePointAt(0)!);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16);
}

export class SessionStore {
  private state: SessionState | null = null;
  private lastWrite = 0;

  constructor(
    private readonly kv: KeyValue,
    private readonly anonKv: KeyValue,
    private readonly prefix: string,
    private readonly now: () => number,
  ) {}

  get key(): string {
    return `${this.prefix}ea.session`;
  }
  private get anonKey(): string {
    return `${this.prefix}ea.anon`;
  }

  anonymousId(): string {
    let id = this.anonKv.getItem(this.anonKey);
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) {
      id = uuid4();
      this.anonKv.setItem(this.anonKey, id);
    }
    return id;
  }

  rotateAnonymousId(): string {
    const id = uuid4();
    this.anonKv.setItem(this.anonKey, id);
    return id;
  }

  /** The stored session (any age), re-read from storage. */
  read(): SessionState | null {
    try {
      const raw = this.kv.getItem(this.key);
      if (!raw) return null;
      const s = JSON.parse(raw) as SessionState;
      if (typeof s?.id !== 'string' || typeof s.startedAt !== 'number' || typeof s.lastActivity !== 'number') return null;
      s.events ??= 0;
      s.dropped ??= 0;
      return s;
    } catch {
      return null;
    }
  }

  get current(): SessionState | null {
    return this.state;
  }

  /** The stored session when still within `timeoutMs` of its last activity. */
  live(timeoutMs: number): SessionState | null {
    const s = this.read();
    return s && this.now() - s.lastActivity <= timeoutMs ? s : null;
  }

  adopt(s: SessionState): SessionState {
    this.state = s;
    return s;
  }

  create(init: Pick<SessionState, 'analytics'> & { continuationOf?: string; startedAt?: number }): SessionState {
    const now = this.now();
    const s: SessionState = {
      id: uuid4(),
      startedAt: init.startedAt ?? now,
      lastActivity: now,
      anonymousId: this.anonymousId(),
      analytics: init.analytics,
      recording: null,
      attributionSent: false,
      events: 0,
      dropped: 0,
      ...(init.continuationOf ? { continuationOf: init.continuationOf } : {}),
    };
    this.state = s;
    this.write(true);
    return s;
  }

  /** Persists the state (activity writes are throttled to one per 5 s). */
  write(force = false): void {
    const s = this.state;
    if (!s) return;
    const now = this.now();
    if (!force && now - this.lastWrite < 5000) return;
    this.lastWrite = now;
    try {
      // Another tab may have moved on (reset, timeout): never overwrite a different session.
      const stored = this.read();
      if (stored && stored.id !== s.id && stored.startedAt > s.startedAt) return;
      if (stored && stored.id === s.id) {
        s.lastActivity = Math.max(s.lastActivity, stored.lastActivity);
        s.events = Math.max(s.events, stored.events);
        if (stored.attributionSent) s.attributionSent = true;
        if (!s.recording && stored.recording) s.recording = stored.recording;
      }
      this.kv.setItem(this.key, JSON.stringify(s));
    } catch {
      // storage full or blocked: the session lasts for this page
    }
  }

  touch(): void {
    const s = this.state;
    if (!s) return;
    s.lastActivity = this.now();
    this.write();
  }

  /** Forgets the session (reset, consent withdrawal, kill, stop). */
  end(): void {
    this.state = null;
    try {
      this.kv.removeItem(this.key);
    } catch {
      // blocked storage
    }
  }

  forgetAnonymousId(): void {
    try {
      this.anonKv.removeItem(this.anonKey);
    } catch {
      // blocked storage
    }
  }
}
