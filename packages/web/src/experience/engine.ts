import { uuid4 } from '../monitoring/ids.js';
import type { RuntimeListener, RuntimeSignal } from '../runtime.js';
import { effectiveConfig, parseRemoteExperience, type EffectiveConfig, type ExperienceOptions, type RecordingRule } from './config.js';
import { layoutRevOf, attributionOf, cleanProps, deviceOf, isEventName, isOutcomeName, looksSensitive, normalizeElementKey, normalizeScreenName, routeModeOf, safeLabel, screenKeyOf, scrubFreeText } from './normalize.js';
import { EA_SCHEMA, LIMITS, type EaEvent, type EaEventType, type ConsentValue, type EaSessionBlock, type EaView, type Props, type RecordingState, type RouteMode } from './protocol.js';
import { identityHash, SessionStore, type KeyValue, type SessionState } from './session.js';
import { padTime, type EaStore, type QueueKind, type QueueLimits, type QueueRecord } from './store.js';
import type { EaSendResult, EaTransport } from './transport.js';
import { EaUploader } from './uploader.js';

/** What the engine needs from the SDK runtime (tests pass a fake). */
export interface ExperienceHost {
  readonly storageName: string;
  readonly release?: string;
  readonly environment: string;
  readonly appVersion?: string;
  readonly appBuild?: string;
  readonly sensitiveSelector: string;
  readonly sdk: { name: string; version: string };
  readonly redactor: { scrubText(s: string): string; isSensitiveKey(k: string): boolean; readonly extraKeys?: readonly string[] };
  /** False when consent (`setCollectionEnabled`) is off or `enabled: false`. */
  collecting(): boolean;
  /** Null without a backend. `enabled` is the global capture switch; `rejected` the credential was refused. */
  remote(): { fetchedThisSession: boolean; fresh: boolean; enabled: boolean; rejected: boolean; block: Record<string, unknown> | null } | null;
  refreshRemote(): void;
  monitoringSid(): string | null;
  traceId(): string | null;
  captureDecision(): string;
  subscribe(listener: RuntimeListener): () => void;
}

export type ExperienceState =
  /** `start` not called, or `stop` called. */
  | 'off'
  /** Analytics consent was not given (`setConsent({ analytics: true })`). */
  | 'consent_required'
  /** Waiting for the project config (nothing leaves the browser until it arrives). */
  | 'pending'
  | 'active'
  /** This session was not selected by the analytics sample rate. */
  | 'sampled_out'
  /** The project (or the server) has Experience Analytics off, or the kill switch fired. */
  | 'disabled'
  /** `setCollectionEnabled(false)` or `enabled: false`. */
  | 'collection_disabled'
  /** No backend configured. */
  | 'not_configured'
  /** The backend does not support Experience Analytics (404): off for this page. */
  | 'unsupported';

/** The recording entry's factory signature (see `@bugcapsule/web/experience-recording`). */
export interface RecorderHost {
  readonly maskAllText: boolean;
  readonly maskSelectors: readonly string[];
  readonly scrub: (s: string) => string;
  readonly maxBytesPerSession: number;
  readonly bufferMs: number;
  sessionId(): string;
  /** Session clock (same as event `t`). */
  t(): number;
  screenVisitId(): string | null;
  /** The next chunk index of this session (atomic across tabs). */
  nextChunkIndex(): Promise<number>;
  /** Queues an encoded (gzip JSON, contract §8) chunk; resolves false when recording must stop (budget, consent, session over). */
  store(gzipped: Uint8Array, chunkIndex: number): Promise<boolean>;
  /** Recording may still produce chunks for this session. */
  active(): boolean;
  log(message: string): void;
}

export interface Recorder {
  /** `live` uploads; `buffer` keeps the last `bufferMs` in memory until `promote`. */
  start(mode: 'live' | 'buffer'): void;
  promote(): void;
  newVisit(): void;
  /** Closes the current chunk now (flush); resolves when it is queued. */
  checkpoint(): Promise<unknown>;
  stop(): void;
  readonly unsupportedRegions: number;
}

export type RecorderFactory = (host: RecorderHost) => Recorder | null;

export interface EngineDeps {
  host: ExperienceHost;
  options: ExperienceOptions;
  store: EaStore;
  transport: EaTransport | null;
  local: KeyValue;
  tab: KeyValue;
  /** Consent of the two purposes (persisted by the facade). */
  consent: () => { analytics: boolean; recording: boolean };
  /** Whether the recording purpose was answered (`unknown` until `setConsent({ recording })`). */
  recordingConsent?: () => ConsentValue;
  now?: () => number;
  mono?: () => number;
  random?: () => number;
  loadRecorder?: () => Promise<RecorderFactory | null>;
  log?: (m: string) => void;
}

interface Item {
  e: EaEvent;
  size: number;
  forRef?: EaEvent;
  /** `identity.identify` called while the config was pending: applied at this position on activation (D39). */
  identify?: string;
}

interface Screen {
  key: string;
  visitId: string;
  source: 'initial' | 'navigation' | 'override';
  enteredMono: number;
  activeMs: number;
  lastMark: number;
  visible: boolean;
  override: boolean;
  /** D46: how the key was produced, sent as `routeMode` with every event of the visit. */
  mode: RouteMode;
}

const BATCH_LIMITS: QueueLimits = { maxCount: 200, maxBytes: 5 * 1024 * 1024, maxAgeMs: 3 * 86_400_000 };
const CHUNK_LIMITS: QueueLimits = { maxCount: 20, maxBytes: 10 * 1024 * 1024, maxAgeMs: 86_400_000 };
const MAX_PENDING = 200;
const SEAL_AT = 50;
/** Idle gaps longer than this do not count as active dwell (product spec §5.4). */
const IDLE_MS = 30_000;
const STASH_MAX_CHARS = 32 * 1024;

const encoder = new TextEncoder();

/**
 * The Experience Analytics engine: session, event pipeline, sampling,
 * consent, kill switch, batching and recording orchestration. DOM listeners
 * live in `autocapture.ts`; the visual recorder in the lazy recording entry.
 */
export class ExperienceEngine {
  state: ExperienceState = 'off';
  readonly sessions: SessionStore;
  private eff: EffectiveConfig | null = null;
  private readonly uploader: EaUploader | null;
  private pending: Item[] = [];
  private buffer: Item[] = [];
  private screen: Screen | null = null;
  private userId: string | null = null;
  private layoutVersion: string;
  private sealing: Promise<void> = Promise.resolve();
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  private recorder: Recorder | null = null;
  private recorderLoading = false;
  /** Sessions the server was told are recording (a batch stating it was accepted): their chunks may upload. */
  private readonly ackedSessions = new Set<string>();
  private chunkBytes = 0;
  private recStartedAt = 0;
  private chunksSent = 0;
  private readonly seqOf = new Map<string, number>();
  /** Monotonic wall time (ms) at which each event happened, until `t` is computed. */
  private readonly monoOf = new WeakMap<EaEvent, number>();
  private readonly warned = new Set<string>();
  /** A failure signal arrived in this task (the runtime's error listener ran before ours). */
  failureSignalled = false;
  private configVersion = 0;
  /** Listeners installed by autocapture (set by the facade). */
  autocapture: { uninstall(): void; currentLocation(): string } | null = null;
  installAutocapture: (() => void) | null = null;
  /** Counters for status and tests. */
  readonly stats = { recorded: 0, sealed: 0, dropped: 0, sent: 0, rejected: 0, purged: 0 };

  constructor(private readonly d: EngineDeps) {
    this.sessions = new SessionStore(d.store.shared ? d.local : d.tab, d.local, `bugcapsule:${d.host.storageName}:`, this.now);
    this.layoutVersion = d.options.layoutVersion ?? '';
    this.uploader = d.transport
      ? new EaUploader({
          store: d.store,
          transport: d.transport,
          now: this.now,
          ...(d.random ? { random: d.random } : {}),
          allowed: (kind) => this.uploadAllowed(kind),
          recordAllowed: (kind, rec) => this.fresh(kind, rec.createdAt) && (kind === 'batch' || this.ackedSessions.has(rec.sessionId)),
          onResult: (kind, rec, result) => this.onUploadResult(kind, rec, result),
          lockName: `bugcapsule:${d.host.storageName}:ea`,
        })
      : null;
  }

  readonly now = (): number => (this.d.now ?? Date.now)();
  private readonly mono = (): number =>
    this.d.mono ? this.d.mono() : typeof performance !== 'undefined' && performance.timeOrigin ? performance.timeOrigin + performance.now() : Date.now();
  private random(): number {
    return (this.d.random ?? Math.random)();
  }

  get config(): EffectiveConfig | null {
    return this.eff;
  }
  get session(): SessionState | null {
    return this.sessions.current;
  }
  get currentScreen(): Screen | null {
    return this.screen;
  }
  get recording(): Recorder | null {
    return this.recorder;
  }
  get capturing(): boolean {
    return this.state === 'active' || this.state === 'pending';
  }

  /** Scrubs credentials out of free text (element labels, attribution). */
  redact(text: string): string {
    return scrubFreeText(text, this.d.host.redactor);
  }

  /** An element key with the device and app rules (D54: app `extraKeys` pairs in attribute values). */
  elementKey(raw: string): string {
    return normalizeElementKey(raw, this.d.host.redactor);
  }

  /** An element label as the backend stores it (D56 d): null when it carries a secret. */
  label(text: string): string | null {
    return safeLabel(text, this.d.host.redactor);
  }

  log(m: string): void {
    if (this.warned.has(m)) return;
    this.warned.add(m);
    (this.d.log ?? ((x: string) => console.debug(`[bugcapsule] experience: ${x}`)))(m);
  }

  // ------------------------------------------------------------ lifecycle

  start(): void {
    if (this.unsubscribe) return;
    // EA-51b N2: records over their age limit are deleted when Experience Analytics starts on a page, not only at the
    // next write; `fresh` keeps the uploader from sending one in the meantime. Only expired records go, so this runs
    // beside the sealing chain (not on it: seals and the first upload keep their order and timing).
    for (const kind of ['batch', 'chunk'] as const)
      void this.d.store
        .list(kind)
        .then((rs) => this.d.store.remove(rs.filter((r) => !this.fresh(kind, r.createdAt)).map((r) => r.id)))
        .catch(() => {});
    this.unsubscribe = this.d.host.subscribe((signal, data) => this.onSignal(signal, data));
    this.evaluate();
  }

  /** Re-checks consent, collection, remote config and the kill switch. */
  evaluate(): void {
    if (!this.unsubscribe) return;
    const consent = this.d.consent();
    if (!consent.analytics) return this.halt('consent_required', true);
    if (this.collectionWithdrawn || !this.d.host.collecting()) return this.halt('collection_disabled', true);
    const r = this.d.host.remote();
    if (!r) return this.halt('not_configured', false);
    // A refusal by the Experience Analytics endpoints (403/404) holds for this page session.
    if (this.state === 'unsupported' || this.serverRefused) return;
    if (r.rejected || !r.enabled) return this.halt('disabled', true);
    // Fail closed: a config fetched this page session, or a cached one still within its TTL.
    if (!r.fetchedThisSession && !r.fresh) return this.toPending();
    const remote = parseRemoteExperience(r.block);
    if (!remote || !remote.enabled) return this.halt('disabled', true);
    this.eff = effectiveConfig(remote, this.d.options);
    if (remote.version > this.configVersion) this.configVersion = remote.version;
    if (this.state === 'active') {
      this.applyRecordingDecision();
      return;
    }
    if (this.state === 'sampled_out') return;
    this.activate();
  }

  private toPending(): void {
    if (this.state === 'active' || this.state === 'pending') return;
    this.state = 'pending';
    this.installAutocapture?.();
  }

  private activate(): void {
    const eff = this.eff!;
    const timeoutMs = eff.remote.analytics.sessionTimeoutSeconds * 1000;
    const prior = this.sessions.read();
    let s = this.sessions.live(timeoutMs);
    let fresh = false;
    if (s) {
      this.sessions.adopt(s);
    } else {
      fresh = true;
      // Events captured while waiting for the config belong to the new session from their own time.
      const first = this.pending.length > 0 ? Math.min(...this.pending.map((i) => this.monoOf.get(i.e) ?? this.mono())) : this.mono();
      s = this.sessions.create({
        analytics: { rate: eff.analyticsRate, sampled: this.random() < eff.analyticsRate },
        startedAt: Math.min(this.now(), Math.floor(first)),
        ...(prior ? { continuationOf: prior.id } : {}),
      });
    }
    if (!s.analytics.sampled) {
      this.state = 'sampled_out';
      this.pending = [];
      this.autocapture?.uninstall();
      this.autocapture = null;
      return;
    }
    this.state = 'active';
    const queued = this.pending;
    this.pending = [];
    if (fresh) this.push({ e: this.base('session.start', { view: this.view(), ts: s.startedAt }, s.startedAt), size: 200 });
    // An identify() from before capture started precedes every waiting event.
    const early = this.userId;
    this.userId = null;
    if (early) this.applyIdentify(early);
    // D39: identify() calls made while the config was pending apply at their own position.
    for (const item of queued) {
      if (item.identify !== undefined) this.applyIdentify(item.identify, item.e);
      else this.push(item);
    }
    // O1: autocapture (installed here when it was not waiting for the config) emits the first
    // screen.view, which must follow session.start and the waiting events in seq order.
    this.installAutocapture?.();
    this.applyRecordingDecision();
    const every = eff.remote.analytics.flushIntervalSeconds * 1000;
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = setInterval(() => void this.flush(), every);
    void this.sealStash().then(() => this.flush());
  }

  /** Stops capture. `purge`: also deletes queued batches/chunks, the unload stash and the session. */
  halt(state: ExperienceState, purge: boolean): void {
    if (this.state === state && !purge) return;
    if (this.state === state && this.haltedPurged) return;
    this.haltedPurged = purge;
    this.state = state;
    this.autocapture?.uninstall();
    this.autocapture = null;
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = null;
    this.stopRecorder();
    this.pending = [];
    this.buffer = [];
    this.screen = null;
    if (purge) {
      this.purgeLocal();
      this.sessions.end();
      this.userId = null;
    }
  }

  private haltedPurged = false;
  private collectionWithdrawn = false;
  private serverRefused = false;

  /** Deletes queued uploads (memory and IndexedDB), the unload stash; aborts in-flight requests. */
  purgeLocal(): void {
    this.stats.purged++;
    this.uploader?.abort();
    this.ackedSessions.clear();
    this.finishing = null;
    this.pending = [];
    this.buffer = [];
    try {
      this.d.local.removeItem(this.stashKey);
    } catch {
      // blocked storage
    }
    const sealing = this.sealing;
    // Seals already running finish first, then everything goes.
    this.sealing = sealing.then(() => this.d.store.purge()).catch(() => {});
  }

  /** `stop()`: capture ends, queued data is deleted (contract: stop purges). */
  stop(): void {
    this.halt('off', true);
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** SDK shutdown (`BugCapsule.close`): sealed data stays queued for the next page. */
  async dispose(): Promise<void> {
    await this.seal().catch(() => {});
    this.state = 'off';
    this.autocapture?.uninstall();
    this.autocapture = null;
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = null;
    this.stopRecorder();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.uploader?.dispose();
  }

  private onSignal(signal: RuntimeSignal, data?: Record<string, unknown>): void {
    switch (signal) {
      case 'remote':
        // The runtime applies the new config after this signal; evaluate once it is current.
        queueMicrotask(() => this.evaluate());
        break;
      case 'collection':
        if (data?.['enabled'] === true) {
          queueMicrotask(() => this.evaluate());
          break;
        }
        // Withdrawn: off for the rest of this page session; re-enabling applies from the next load.
        this.collectionWithdrawn = true;
        this.halt('collection_disabled', true);
        break;
      case 'clear': {
        // clearLocalData: queued data, counters, session and device id go; capture (if on) restarts fresh.
        const was = this.capturing;
        this.haltedPurged = false;
        this.halt('off', true);
        this.sessions.forgetAnonymousId();
        this.sealing = this.sealing.then(() => this.d.store.clear()).catch(() => {});
        if (was && this.unsubscribe) queueMicrotask(() => this.evaluate());
        break;
      }
      case 'purge':
        // Another tab deleted Experience Analytics data (D77 a): unsent data here goes too; capture goes on.
        this.purgeLocal();
        this.evaluate();
        break;
      case 'dispose':
        void this.dispose();
        break;
      case 'failure':
        this.onFailure(data ?? {});
        break;
      case 'route':
        if (typeof data?.routeName === 'string' && data.routeName) this.refineScreenKey(data.routeName);
        break;
    }
  }

  /**
   * The app's router reported the route pattern (`BugCapsule.route(…,
   * routeName)`, e.g. React Router) right after the History API change that
   * started this visit: the visit's buffered events take the pattern as
   * their screen key. Sealed events are never rewritten.
   */
  private refineScreenKey(routeName: string): void {
    const sc = this.screen;
    const key = sc && normalizeScreenName(routeName, sc.mode, this.d.host.redactor);
    if (!sc || !key || sc.override || sc.key === key || this.mono() - sc.enteredMono > 2000) return;
    const items = [...this.pending, ...this.buffer];
    if (!items.some((i) => i.e.type === 'screen.view' && i.e.screenVisitId === sc.visitId)) return;
    for (const { e } of items) {
      if (e.screenVisitId === sc.visitId) e.screenKey = key;
      if (e.type === 'nav.change' && e.props?.to === sc.key) e.props = { ...e.props, to: key };
    }
    sc.key = key;
    const s = this.session;
    if (s) s.lastScreen = key;
  }

  private onFailure(data: Record<string, unknown>): void {
    if (!this.capturing || this.eff?.autocapture.errors === false) return;
    this.failureSignalled = true;
    setTimeout(() => (this.failureSignalled = false), 0);
    const ev = this.base('error', { props: { handled: data.handled === true, kind: String(data.kind ?? 'manual').substring(0, 30) } });
    if (typeof data.eventId === 'string' && data.eventId) ev.errorEventId = data.eventId;
    if (typeof data.capsuleId === 'string' && data.capsuleId) ev.capsuleId = data.capsuleId;
    this.add(ev);
    this.recordingTrigger({ error: true });
  }

  /** Our own error listener: skip what the runtime already reported in this task. */
  ownError(_error: unknown, kind: string): void {
    if (this.failureSignalled) return;
    this.add(this.base('error', { props: { handled: false, kind } }));
    this.recordingTrigger({ error: true });
  }

  // ------------------------------------------------------------- events

  /** Session clock: ms since `session.startedAt` (same clock as recording chunks). */
  t(at = this.mono()): number {
    const s = this.session;
    return s ? Math.max(0, Math.round(at - s.startedAt)) : 0;
  }

  base(type: EaEventType, fields: Partial<EaEvent> = {}, at?: number): EaEvent {
    const e = { eventId: uuid4(), seq: -1, type, t: 0, ts: this.now(), ...fields } as EaEvent;
    this.monoOf.set(e, at ?? this.mono());
    return e;
  }

  /** Adds an event from autocapture or the API. Returns it (null when not capturing). */
  add(e: EaEvent, forRef?: EaEvent): EaEvent | null {
    if (!this.capturing) return null;
    const screen = this.screen;
    if (screen && e.screenKey === undefined && e.type !== 'session.start' && e.type !== 'session.end') {
      e.screenKey = screen.key;
      e.screenVisitId = screen.visitId;
      e.routeMode = screen.mode;
    }
    if (e.type.startsWith('ui.') || e.type === 'screen.view') e.layoutRev ??= this.layoutRev();
    if (!e.traceId && /^(error|screen\.view|ui\.tap|custom|outcome|freeze)$/.test(e.type)) {
      const trace = this.d.host.traceId();
      if (trace) e.traceId = trace;
    }
    let json = JSON.stringify(e);
    if (json.length > LIMITS.maxEventBytes - 200) {
      delete e.props;
      if (e.element) delete e.element.label;
      json = JSON.stringify(e);
      if (json.length > LIMITS.maxEventBytes - 200) {
        this.stats.dropped++;
        return null;
      }
    }
    const item: Item = { e, size: json.length + 20, ...(forRef ? { forRef } : {}) };
    if (this.state === 'pending') {
      if (this.pending.length < MAX_PENDING) this.pending.push(item);
      else this.stats.dropped++;
      return e;
    }
    this.push(item);
    return e;
  }

  private push(item: Item): void {
    const s = this.session;
    if (!s || this.state !== 'active') return;
    const timeoutMs = (this.eff?.remote.analytics.sessionTimeoutSeconds ?? 1800) * 1000;
    const e = item.e;
    if (e.type !== 'session.start' && this.now() - s.lastActivity > timeoutMs) {
      // Inactivity here; another tab may have kept the session alive or moved it on.
      const stored = this.sessions.read();
      if (stored && stored.id !== s.id && stored.startedAt > s.startedAt) this.switchSession(stored);
      else if (stored?.id === s.id && this.now() - stored.lastActivity <= timeoutMs) s.lastActivity = stored.lastActivity;
      else this.rollover('timeout');
    }
    const cur = this.session!;
    const max = this.eff?.remote.analytics.maxEventsPerSession ?? 5000;
    if (cur.events >= max && !/^(session\.|identity\.)/.test(e.type)) {
      cur.dropped++;
      this.stats.dropped++;
      return;
    }
    cur.events++;
    e.t = Math.max(0, Math.round((this.monoOf.get(e) ?? this.mono()) - cur.startedAt));
    if (!/^(app\.lifecycle|session\.end|freeze|error)$/.test(e.type)) this.sessions.touch();
    this.buffer.push(item);
    this.stats.recorded++;
    if (this.buffer.length >= SEAL_AT) queueMicrotask(() => void this.flush());
  }

  /** Session block of the next batch (a snapshot: later identity changes never alter it). */
  private block(s: SessionState): EaSessionBlock {
    const h = this.d.host;
    const nav = globalThis.navigator as Parameters<typeof deviceOf>[0] | undefined;
    const sw = typeof screen !== 'undefined' ? screen.width : 0;
    const rec = s.recording;
    const b: EaSessionBlock = {
      id: s.id,
      startedAt: s.startedAt,
      anonymousId: s.anonymousId,
      sampling: {
        analytics: { rate: s.analytics.rate, reason: 'sampled_in' },
        recording: rec ? { state: this.wireRecordingState(rec.state), rate: rec.rate, ...(rec.reason ? { reason: rec.reason } : {}) } : { state: 'disabled', rate: 0 },
        capsule: { decision: h.captureDecision() },
      },
      consent: { analytics: 'granted', recording: this.d.consent().recording ? 'granted' : (this.d.recordingConsent?.() ?? 'unknown') },
      device: deviceOf(nav, sw, h.appVersion, h.appBuild, this.direction()),
    };
    // Linked to a person only when the project turned identity on (backend default off).
    if (this.userId && this.eff?.remote.identity.enabled) b.userId = this.userId;
    const sid = h.monitoringSid();
    if (sid) b.monitoringSid = sid;
    if (this.configVersion) b.configVersion = this.configVersion;
    if (s.continuationOf) b.continuationOf = s.continuationOf;
    if (!s.attributionSent && typeof location !== 'undefined') {
      const a = attributionOf(location.href, typeof document !== 'undefined' ? document.referrer : '', this.eff?.remote.attributionAllowlist ?? [], (x) => this.redact(x));
      if (a) b.attribution = a;
    }
    if (s.dropped > 0) {
      // A delta: taken by this batch (and counted again if this batch is evicted in turn).
      b.dropped = s.dropped;
      s.dropped = 0;
      this.sessions.write(true);
    }
    return b;
  }

  /**
   * Recording state as the device may report it (contract §2.1.1). The server
   * alone sets `budget_exceeded`: a device budget (sessions per day, bytes per
   * session) or a server `stop` is reported as `not_sampled` before any chunk
   * and `partial` after.
   */
  private wireRecordingState(state: RecordingState): RecordingState {
    if (state !== 'budget_exceeded') return state;
    return this.chunksSent > 0 ? 'partial' : 'not_sampled';
  }

  private batchJson(block: EaSessionBlock, events: EaEvent[]): string {
    const h = this.d.host;
    const { dropped, ...session } = block;
    const head = { schema: EA_SCHEMA, sentAt: 0, sdk: h.sdk, platform: 'web', ...(h.release ? { release: h.release } : {}), environment: h.environment, ...(dropped ? { dropped } : {}), session };
    const json = JSON.stringify(head);
    return `${json.substring(0, json.length - 1)},"events":[${events.map((e) => JSON.stringify(e)).join(',')}]}`;
  }

  /**
   * Seals buffered events into persisted batches. The session block (identity
   * included) is taken now, synchronously, so a later identify/reset never
   * changes who earlier events belong to; seq is allocated atomically with
   * the write.
   */
  seal(): Promise<void> {
    const s = this.session;
    if (s && this.buffer.length > 0) this.sealItems(s, this.buffer.splice(0));
    else this.buffer = s ? this.buffer : [];
    return this.sealing;
  }

  private sealItems(s: SessionState, all: Item[]): void {
    while (all.length > 0) {
      let bytes = 0;
      let n = 0;
      while (n < all.length && n < LIMITS.maxEventsPerBatch && bytes + all[n]!.size < 1024 * 1024) bytes += all[n++]!.size;
      const items = all.splice(0, Math.max(1, n));
      const block = this.block(s);
      if (block.attribution || !s.attributionSent) {
        s.attributionSent = true;
        this.sessions.write(true);
      }
      this.sealing = this.sealing.then(() => this.writeBatch(s.id, block, items)).catch((e) => this.log(`could not queue events: ${String(e)}`));
    }
  }

  private async writeBatch(sessionId: string, block: EaSessionBlock, items: Item[]): Promise<void> {
    const now = this.now();
    const { kept, evictedEvents, evictedCarried } = await this.d.store.sealWithSeq(
      `seq:${sessionId}`,
      items.length,
      (first) => {
        items.forEach((it, i) => {
          it.e.seq = first + i;
          if (/^ui\.(tap|double_tap|long_press)$/.test(it.e.type)) {
            this.seqOf.set(it.e.eventId, it.e.seq);
            if (this.seqOf.size > 100) this.seqOf.delete(this.seqOf.keys().next().value!);
          }
        });
        for (const it of items) {
          if (!it.forRef) continue;
          const seq = it.forRef.seq >= 0 ? it.forRef.seq : this.seqOf.get(it.forRef.eventId);
          if (seq !== undefined && seq >= 0) it.e.props = { ...it.e.props, forSeq: seq };
        }
        const body = encoder.encode(this.batchJson(block, items.map((i) => i.e)));
        // Same-millisecond batches upload in seq order.
        return { id: `${padTime(now)}_batch_${String(first).padStart(10, '0')}_${uuid4()}`, kind: 'batch', createdAt: now, sessionId, size: body.length, body, events: items.length, ...(block.dropped ? { carried: block.dropped } : {}) };
      },
      { ...BATCH_LIMITS, ...this.queueLimits() },
      now,
    );
    if (kept) this.stats.sealed += items.length;
    // Queue bounds hit (offline too long): the oldest go first; the count travels in the next batch (`session.dropped`).
    const lost = evictedEvents + (kept ? 0 : items.length);
    const carried = evictedCarried + (kept ? 0 : (block.dropped ?? 0));
    if (lost + carried > 0) {
      this.stats.dropped += lost;
      const cur = this.session;
      if (cur) {
        cur.dropped += lost + carried;
        this.sessions.write(true);
      }
    }
  }

  /** Within its kind's age limit (records over it are never sent). */
  private fresh(kind: QueueKind, createdAt: number): boolean {
    return this.now() - createdAt <= (kind === 'batch' ? this.d.options.queue?.maxAgeMs || BATCH_LIMITS.maxAgeMs : CHUNK_LIMITS.maxAgeMs);
  }

  private queueLimits(): Partial<QueueLimits> {
    const q = this.d.options.queue ?? {};
    const remoteBytes = this.eff?.remote.budgets.offlineQueueBytes;
    const maxBytes = q.maxBytes && remoteBytes ? Math.min(q.maxBytes, remoteBytes) : (q.maxBytes ?? remoteBytes);
    return {
      ...(q.maxBatches ? { maxCount: q.maxBatches } : {}),
      ...(maxBytes ? { maxBytes } : {}),
      ...(q.maxAgeMs ? { maxAgeMs: q.maxAgeMs } : {}),
    };
  }

  /** Seals and uploads (both queues). */
  async flush(opts: { keepalive?: boolean } = {}): Promise<void> {
    if (this.state !== 'active') return;
    await this.recorder?.checkpoint().catch(() => {});
    await this.seal();
    if (this.state !== 'active') return;
    await this.uploader?.flush('batch', opts);
    if (this.ackedSessions.size > 0) await this.uploader?.flush('chunk');
  }

  private uploadAllowed(kind: QueueKind): boolean {
    if (this.state !== 'active') return false;
    if (!this.d.consent().analytics || !this.d.host.collecting()) return false;
    const r = this.d.host.remote();
    if (!r || r.rejected || !r.enabled) return false;
    const nav = globalThis.navigator as (Navigator & { connection?: { type?: string; saveData?: boolean } }) | undefined;
    if (nav?.onLine === false) return false;
    if (kind === 'chunk') {
      if (this.ackedSessions.size === 0 || !this.d.consent().recording) return false;
      // Device upload budget (budgets.maxUploadBytesPerDevicePerDay) applies to recording; analytics stay complete.
      if (this.uploadedToday() >= (this.eff?.remote.budgets.maxUploadBytesPerDevicePerDay ?? Infinity)) return false;
      if (this.eff?.remote.recording.uploadOn === 'unmetered') {
        const c = nav?.connection;
        if (c && (c.saveData || c.type === 'cellular')) return false;
      }
    }
    return true;
  }

  private onUploadResult(kind: QueueKind, rec: QueueRecord, result: EaSendResult): void {
    if (kind === 'chunk' && (result.status === 'disabled' || result.status === 'unsupported')) {
      // Recording refused (project recording off, session not recording): analytics continue.
      this.endRecording(result.status === 'unsupported' ? 'unsupported_platform' : this.chunksSent > 0 ? 'partial' : 'disabled');
      this.purgeChunks();
      return;
    }
    if (result.status === 'disabled') {
      // 403 capture_disabled: the kill switch for this project.
      this.log(`refused (${result.code}): stopped, queue deleted`);
      this.serverRefused = true;
      this.halt('disabled', true);
      this.d.host.refreshRemote();
      return;
    }
    if (result.status === 'unsupported') {
      this.log('not on this backend (404): off for this page, queue kept');
      this.halt('unsupported', false);
      return;
    }
    if (result.status === 'rejected') {
      this.stats.rejected++;
      if (kind === 'chunk' && result.code === 'quota_exceeded') {
        this.endRecording('budget_exceeded');
        this.purgeChunks();
      }
      return;
    }
    if (result.status !== 'ok') return;
    if (kind === 'chunk') {
      this.chunksSent++;
      this.addUploaded(rec.size);
      const cs = (result.json?.session ?? null) as Record<string, unknown> | null;
      if (cs?.recording === 'stop' && this.session?.recording?.state === 'recording') {
        this.endRecording('budget_exceeded');
        this.purgeChunks();
      }
      return;
    }
    this.stats.sent++;
    const j = result.json ?? {};
    const sess = (j.session && typeof j.session === 'object' ? j.session : {}) as Record<string, unknown>;
    // The server accepts chunks once a batch told it this session is recording (contract §2.2).
    if (sess.recording !== 'stop' && new TextDecoder().decode(rec.body).includes('"recording":{"state":"recording"')) {
      this.ackedSessions.add(rec.sessionId);
      if (this.ackedSessions.size > 20) this.ackedSessions.delete(this.ackedSessions.values().next().value!);
    }
    if (sess.recording === 'stop' && this.session?.recording?.state === 'recording') {
      // Server directive (e.g. project recording budget used up): stop and drop unsent chunks.
      this.endRecording(this.chunksSent > 0 ? 'partial' : 'budget_exceeded');
      this.purgeChunks();
    }
    if (typeof j.configVersion === 'number' && j.configVersion > this.configVersion) {
      this.configVersion = j.configVersion;
      this.d.host.refreshRemote();
    }
    if (this.ackedSessions.size > 0) void this.uploader?.flush('chunk');
  }

  // ------------------------------------------------------------- screens

  view(): EaView {
    if (typeof window === 'undefined') return { w: 1, h: 1 };
    const w = Math.max(1, Math.min(20000, Math.round(window.innerWidth || 1)));
    const h = Math.max(1, Math.min(20000, Math.round(window.innerHeight || 1)));
    const doc = typeof document !== 'undefined' ? document.documentElement : null;
    return {
      w,
      h,
      dpr: Math.min(8, Math.max(0.5, Math.round((window.devicePixelRatio || 1) * 100) / 100)),
      orientation: h >= w ? 'portrait' : 'landscape',
      scrollX: Math.max(0, Math.round(window.scrollX || 0)),
      scrollY: Math.max(0, Math.round(window.scrollY || 0)),
      ...(doc ? { docH: Math.max(0, Math.round(doc.scrollHeight)) } : {}),
    };
  }

  direction(): 'ltr' | 'rtl' {
    if (typeof document === 'undefined') return 'ltr';
    const d = document.documentElement.dir || document.body?.dir || '';
    if (d === 'rtl' || d === 'ltr') return d;
    try {
      return getComputedStyle(document.documentElement).direction === 'rtl' ? 'rtl' : 'ltr';
    } catch {
      return 'ltr';
    }
  }

  layoutRev(): string {
    const v = this.layoutVersion || (typeof document !== 'undefined' ? (document.documentElement.getAttribute('data-bugcapsule-layout') ?? '') : '');
    const view = typeof window !== 'undefined' ? [window.innerWidth || 0, window.innerHeight || 0] : [0, 0];
    return layoutRevOf(v.replace(/[^A-Za-z0-9._-]/g, '').substring(0, 40), this.direction(), view[0]!, view[1]!);
  }

  setLayoutVersion(v: string): void {
    this.layoutVersion = String(v).replace(/[^A-Za-z0-9._-]/g, '').substring(0, 40);
  }

  /** Screen key of a location: app mapping (pattern) > router pattern > normalized path. */
  screenKeyFor(location: string): string {
    const path = (() => {
      try {
        const u = new URL(location, 'http://x');
        return `${u.pathname}${/^#!?\//.test(u.hash) ? u.hash.split('?')[0] : ''}`;
      } catch {
        return location;
      }
    })();
    return this.safeMapping(path, routeModeOf(location)) ?? screenKeyOf(location, this.d.host.redactor);
  }

  /** D46 route mode of the current page: `hash` for hash routers (`#/…`, `#!/…`), else `path`. */
  pageMode(): RouteMode {
    return routeModeOf(typeof location !== 'undefined' ? location.href : '/');
  }

  private safeMapping(path: string, mode: RouteMode): string | null {
    const fn = this.d.options.screenName;
    if (!fn) return null;
    try {
      const v = fn(path);
      return typeof v === 'string' ? normalizeScreenName(v, mode, this.d.host.redactor) : null;
    } catch {
      return null;
    }
  }

  private accrue(at: number): void {
    const sc = this.screen;
    if (!sc) return;
    if (sc.visible) sc.activeMs += Math.min(IDLE_MS, Math.max(0, at - sc.lastMark));
    sc.lastMark = at;
  }

  /** Marks user activity for active dwell. */
  activity(): void {
    this.accrue(this.mono());
  }

  setVisible(visible: boolean): void {
    const sc = this.screen;
    if (!sc) return;
    this.accrue(this.mono());
    sc.visible = visible;
  }

  /** Ends the current visit (screen.leave) and starts a new one (screen.view). */
  newVisit(key: string, source: Screen['source'], navKind?: string, override = false, mode = this.pageMode()): void {
    if (!this.capturing) return;
    const prev = this.screen;
    if (prev) {
      // nav.change belongs to the visit it leaves.
      if (navKind) this.add(this.base('nav.change', { props: { from: prev.key, to: key, kind: navKind } }));
      this.leave(prev, false);
    } else if (source === 'initial' && navKind) {
      const last = (this.session ?? this.sessions.live((this.eff?.remote.analytics.sessionTimeoutSeconds ?? 1800) * 1000))?.lastScreen;
      if (last) this.add(this.base('nav.change', { props: { from: last, to: key, kind: navKind } }));
    }
    const m = this.mono();
    this.screen = { key, visitId: uuid4(), source, enteredMono: m, activeMs: 0, lastMark: m, visible: typeof document === 'undefined' || document.visibilityState !== 'hidden', override, mode };
    this.add(this.base('screen.view', { view: this.view(), props: { source } }));
    const s = this.session;
    if (s) {
      s.lastScreen = key;
      this.sessions.write(true);
    }
    this.recorder?.newVisit();
    this.recordingTrigger({ screenKey: key });
  }

  /** Page hide: the visit ends here; unsealed events go to the unload stash. */
  /** Restored from the back/forward cache. */
  pageShown(): void {
    this.uploader?.resumeLeases();
  }

  pageHide(): void {
    const sc = this.screen;
    if (sc) this.leave(sc, false);
    this.screen = null;
    this.stash();
    // Another page of this origin may take over uploads at once (duplicates are deduplicated by the server).
    this.uploader?.releaseLeases();
  }

  leave(sc: Screen, exit: boolean): void {
    this.accrue(this.mono());
    this.add(this.base('screen.leave', { screenKey: sc.key, routeMode: sc.mode, screenVisitId: sc.visitId, props: { activeMs: Math.round(sc.activeMs), exit } }));
  }

  /** Navigation from autocapture (History API, popstate, hashchange, router). */
  navigated(location: string, kind: 'push' | 'replace' | 'pop' | 'link'): void {
    const key = this.screenKeyFor(location);
    const cur = this.screen;
    if (cur && cur.key === key) return;
    this.newVisit(key, 'navigation', kind, false, routeModeOf(location));
  }

  setScreenName(name: string): void {
    const key = normalizeScreenName(String(name ?? ''), this.pageMode(), this.d.host.redactor);
    if (!key) return this.log('setScreenName ignored: empty name');
    if (this.screen?.key === key) return;
    this.newVisit(key, 'override', this.screen ? 'push' : undefined, true);
  }

  // ------------------------------------------------------------- identity

  identify(userId: string): void {
    if (typeof userId !== 'string' || userId.length === 0 || userId.length > 200) return this.log('identify ignored: userId must be 1-200 characters');
    if (this.state === 'pending') {
      // D39: kept at its position among the waiting events; earlier events are never linked.
      const e = this.add(this.base('identity.identify'));
      const last = this.pending.at(-1);
      if (e && last?.e === e) last.identify = userId;
      return;
    }
    if (!this.session || !this.capturing) {
      // Not capturing yet: applied (with its identity.identify event) when capture starts.
      this.userId = userId;
      return;
    }
    this.applyIdentify(userId);
  }

  private applyIdentify(userId: string, event?: EaEvent): void {
    const s = this.session!;
    if (s.who === identityHash(userId, this.sessions.anonymousId())) {
      this.userId = userId;
      return;
    }
    if (s.who) {
      // Account switch: the previous user's session ends; nothing carries over.
      this.rollover('reset', true);
    } else {
      // Linked forward only (D6): events before this call are sealed now, without the user id.
      void this.seal();
    }
    this.userId = userId;
    const cur = this.session!;
    cur.who = identityHash(userId, cur.anonymousId);
    this.sessions.write(true);
    if (event && cur === s) this.push({ e: event, size: 200 });
    else this.add(this.base('identity.identify'));
  }

  reset(): void {
    if (this.state === 'pending') {
      // Logout before the config arrived: what the previous identity did is not carried to the next one.
      this.stats.dropped += this.pending.length;
      this.pending = [];
    }
    if (!this.capturing || !this.session || this.state === 'pending') {
      this.userId = null;
      this.sessions.end();
      this.sessions.rotateAnonymousId();
      return;
    }
    this.add(this.base('identity.reset'));
    this.rollover('reset', true);
  }

  /** Ends the current session (screen.leave + session.end), seals it, starts a new one. */
  private rollover(reason: 'timeout' | 'reset', newIdentity = false): void {
    const old = this.session;
    if (!old || !this.eff) return;
    const sc = this.screen;
    if (sc && reason !== 'timeout') this.leave(sc, true);
    if (reason === 'timeout' && sc) {
      // The visit ended with the inactivity: its leave belongs to the old session, at the last activity.
      this.accrue(this.mono());
      const leave = this.base('screen.leave', { screenKey: sc.key, routeMode: sc.mode, screenVisitId: sc.visitId, props: { activeMs: Math.round(sc.activeMs), exit: true } });
      this.bufferDirect(leave, old.lastActivity);
    }
    const end = this.base('session.end', { props: { reason } });
    this.bufferDirect(end, reason === 'timeout' ? old.lastActivity : undefined);
    // Seal the old session with its identity snapshot before anything changes.
    const items = this.buffer;
    this.buffer = [];
    const block = this.block(old);
    this.sealing = this.sealing.then(() => this.writeBatch(old.id, block, items)).catch((e) => this.log(`could not queue events: ${String(e)}`));
    if (newIdentity) {
      this.userId = null;
      this.sessions.rotateAnonymousId();
    }
    this.finishRecording();
    this.chunkBytes = 0;
    this.chunksSent = 0;
    this.sessions.end();
    const eff = this.eff;
    this.sessions.create({ analytics: { rate: eff.analyticsRate, sampled: this.random() < eff.analyticsRate }, ...(reason === 'timeout' ? { continuationOf: old.id } : {}) });
    if (!this.session!.analytics.sampled) {
      this.state = 'sampled_out';
      this.autocapture?.uninstall();
      this.autocapture = null;
      this.screen = null;
      return;
    }
    this.bufferDirect(this.base('session.start', { view: this.view(), ts: this.session!.startedAt }, this.session!.startedAt));
    this.session!.events = 1;
    const key = sc?.key;
    this.screen = null;
    if (key) this.newVisit(key, 'initial', undefined, false, sc!.mode);
    this.applyRecordingDecision();
  }

  /** Adds an event to the buffer of the current (old) session without rollover checks; `at` = wall time. */
  private bufferDirect(e: EaEvent, at?: number): void {
    const s = this.session!;
    const m = this.monoOf.get(e) ?? this.mono();
    if (at !== undefined) {
      e.ts = at;
      e.t = Math.max(0, Math.round(at - s.startedAt));
    } else {
      e.t = Math.max(0, Math.round(m - s.startedAt));
    }
    e.screenKey ??= this.screen?.key;
    if (e.screenKey && !e.screenVisitId && this.screen) e.screenVisitId = this.screen.visitId;
    if (e.screenKey && e.screenKey === this.screen?.key) e.routeMode ??= this.screen.mode;
    if (e.type === 'session.end') {
      delete e.screenKey;
      delete e.routeMode;
      delete e.screenVisitId;
    }
    this.buffer.push({ e, size: JSON.stringify(e).length + 20 });
  }

  /** Another tab started a new session (reset or timeout there): continue in it. */
  private switchSession(next: SessionState): void {
    const old = this.session;
    if (old && this.buffer.length > 0) {
      const items = this.buffer;
      this.buffer = [];
      const block = this.block(old);
      this.sealing = this.sealing.then(() => this.writeBatch(old.id, block, items)).catch(() => {});
    }
    if (old?.who && next.who !== old.who) this.userId = null;
    this.finishRecording();
    this.sessions.adopt(next);
    const key = this.screen?.key;
    const mode = this.screen?.mode ?? this.pageMode();
    this.screen = null;
    if (key) {
      const m = this.mono();
      this.screen = { key, visitId: uuid4(), source: 'initial', enteredMono: m, activeMs: 0, lastMark: m, visible: true, override: false, mode };
      this.bufferDirect(this.base('screen.view', { screenKey: key, screenVisitId: this.screen.visitId, view: this.view(), layoutRev: this.layoutRev(), props: { source: 'initial' } }));
    }
    this.applyRecordingDecision();
  }

  /** Re-reads the shared session (storage event from another tab). */
  syncFromStorage(): void {
    if (this.state !== 'active') return;
    const s = this.session;
    const stored = this.sessions.read();
    if (s && stored && stored.id !== s.id && stored.startedAt > s.startedAt) this.switchSession(stored);
  }

  // --------------------------------------------------------- custom API

  track(name: string, props?: Record<string, unknown>): void {
    if (!isEventName(name)) return this.log(`track ignored: invalid event name "${String(name).substring(0, 40)}"`);
    if (this.secretName('track', name)) return;
    if (!this.capturing) return;
    this.add(this.base('custom', { props: { ...this.clean(props, `track(${name})`), name } }));
    this.recordingTrigger({ event: name });
  }

  outcome(name: string, status: string, props?: Record<string, unknown>): void {
    if (!isOutcomeName(name)) return this.log(`outcome ignored: invalid name "${String(name).substring(0, 40)}"`);
    if (this.secretName('outcome', name)) return;
    if (status !== 'success' && status !== 'failure' && status !== 'abandoned') return this.log(`outcome ignored: status must be success, failure or abandoned`);
    if (!this.capturing) return;
    // Client outcomes are never trusted: only the server API (`POST /v1/experience/outcomes`) records trusted ones.
    this.add(this.base('outcome', { props: { ...this.clean(props, `outcome(${name})`), name, status, trusted: false } }));
    this.recordingTrigger({ outcome: { name, status } });
  }

  /** Custom and outcome names that carry a secret are never sent (the backend rejects them). */
  private secretName(what: string, name: string): boolean {
    const bad = looksSensitive(name, this.d.host.redactor);
    if (bad) this.log(`${what} ignored: the name looks like it carries a secret`);
    return bad;
  }

  private clean(props: Record<string, unknown> | undefined, where: string): Props {
    const { props: out, dropped } = cleanProps(props, this.eff?.propertyAllowlist ?? new Set(), this.d.host.redactor);
    if (dropped.length > 0) this.log(`${where}: dropped properties not on the allowlist or invalid: ${dropped.slice(0, 10).join(', ')}`);
    delete out.name;
    delete out.status;
    delete out.trusted;
    return out;
  }

  // ------------------------------------------------------------- unload

  private get stashKey(): string {
    return `bugcapsule:${this.d.host.storageName}:ea.stash`;
  }

  /**
   * Page hide: events that could not be sealed (sealing is asynchronous) are
   * kept in localStorage and sealed by the next page load of this origin.
   */
  stash(): void {
    const s = this.session;
    if (!s || this.state !== 'active' || this.buffer.length === 0) return;
    try {
      const prior = this.d.local.getItem(this.stashKey);
      const list = prior ? (JSON.parse(prior) as { block: EaSessionBlock; events: EaEvent[] }[]) : [];
      list.push({ block: this.block(s), events: this.buffer.map((i) => i.e) });
      const json = JSON.stringify(list);
      if (json.length <= STASH_MAX_CHARS) {
        this.d.local.setItem(this.stashKey, json);
        this.buffer = [];
      }
    } catch {
      // storage full: these events are lost
    }
  }

  async sealStash(): Promise<void> {
    let list: { block: EaSessionBlock; events: EaEvent[] }[] = [];
    try {
      const raw = this.d.local.getItem(this.stashKey);
      this.d.local.removeItem(this.stashKey);
      if (raw) list = JSON.parse(raw) as typeof list;
    } catch {
      return;
    }
    for (const entry of Array.isArray(list) ? list : []) {
      // The queue's age rule (D77): an event over the batch age limit is never sent, also from a stash (L-2).
      // F-1: a stash is page storage, so anything can be in it. An event that is not an object with a finite number `ts`
      // (null, a string, a numeric-string `ts`) is dropped; nothing here can throw, so one bad event never loses the rest.
      const items = (entry?.block?.id && Array.isArray(entry.events) ? entry.events : [])
        .filter((e) => Number.isFinite(e?.ts) && this.fresh('batch', e.ts))
        .slice(0, LIMITS.maxEventsPerBatch)
        .map((e) => ({ e, size: 0 }));
      if (items.length) await this.writeBatch(entry.block.id, entry.block, items).catch(() => {});
    }
  }

  // ---------------------------------------------------------- recording

  private recordingRules: RecordingRule[] = [];

  /** Decides (once per session) whether this session is recorded, then starts/stops the recorder. */
  applyRecordingDecision(): void {
    const s = this.session;
    const eff = this.eff;
    if (!s || !eff || this.state !== 'active') return;
    const set = (state: RecordingState, rate: number, reason?: string) => {
      s.recording = { state, rate, ...(reason ? { reason } : {}) };
      this.sessions.write(true);
    };
    if (!eff.recordingAllowed) {
      this.stopRecorder();
      return set('disabled', eff.recordingRate);
    }
    if (!this.d.consent().recording) {
      if (s.recording?.state === 'recording') this.purgeChunks();
      this.stopRecorder();
      return set('consent_denied', eff.recordingRate);
    }
    if (!recordingSupported()) return set('unsupported_platform', eff.recordingRate);
    this.recordingRules = eff.remote.recording.rules;
    const prev = s.recording;
    if (prev && prev.state !== 'disabled' && prev.state !== 'consent_denied' && prev.state !== 'unsupported_platform') {
      if (prev.state === 'recording') this.startRecorder('live');
      else if (prev.state === 'not_sampled' && this.triggerRules().length > 0) this.startRecorder('buffer');
      return;
    }
    const rule = this.matchStaticRule();
    if (rule?.action === 'skip') return set('rule_skipped', 0, `rule:${rule.id}`);
    const rate = rule ? rule.sampleRate : eff.recordingRate;
    const sampled = this.random() < rate;
    if (sampled && !this.takeDailySlot(eff.remote.recording.maxSessionsPerDevicePerDay)) return set('budget_exceeded', rate, rule ? `rule:${rule.id}` : 'random');
    set(sampled ? 'recording' : 'not_sampled', rate, rule ? `rule:${rule.id}` : 'random');
    if (sampled) this.startRecorder('live');
    else if (this.triggerRules().length > 0) this.startRecorder('buffer');
  }

  private triggerRules(): RecordingRule[] {
    return this.recordingRules.filter((r) => r.action === 'record' && (r.when.event || r.when.outcome || r.when.error || r.when.freeze));
  }

  private matchStaticRule(): RecordingRule | null {
    const h = this.d.host;
    const path = typeof location !== 'undefined' ? h.redactor.scrubText(`${location.pathname}${location.search}`) : '';
    for (const r of this.recordingRules) {
      const w = r.when;
      if (w.event || w.outcome || w.error || w.freeze) continue;
      if (w.platform && w.platform !== 'web') continue;
      if (w.release && w.release !== h.release) continue;
      if (w.screenKey && w.screenKey !== this.screen?.key) continue;
      if (w.urlContains && !path.includes(w.urlContains)) continue;
      if (w.urlExact && path !== w.urlExact) continue;
      return r;
    }
    return null;
  }

  /** A later event may promote a buffered (not sampled) session to recorded (rules with triggers). */
  private recordingTrigger(what: { event?: string; outcome?: { name: string; status: string }; error?: boolean; freeze?: boolean; screenKey?: string }): void {
    const s = this.session;
    if (!s || s.recording?.state !== 'not_sampled' || !this.recorder) return;
    for (const r of this.triggerRules()) {
      const w = r.when;
      const hit =
        (w.event !== undefined && w.event === what.event) ||
        (w.outcome !== undefined && what.outcome !== undefined && w.outcome.name === what.outcome.name && (!w.outcome.status || w.outcome.status === what.outcome.status)) ||
        (w.error === true && what.error === true) ||
        (w.freeze === true && what.freeze === true);
      if (!hit) continue;
      if (this.random() >= r.sampleRate) continue;
      if (!this.takeDailySlot(this.eff!.remote.recording.maxSessionsPerDevicePerDay)) return;
      s.recording = { state: 'recording', rate: r.sampleRate, reason: w.error ? 'error_trigger' : `rule:${r.id}` };
      this.sessions.write(true);
      this.recorder.promote();
      void this.flush();
      return;
    }
  }

  /** One recorded session per slot, `max` per device and day (localStorage). */
  private uploadedToday(): number {
    const day = new Date(this.now()).toISOString().substring(0, 10);
    try {
      const raw = JSON.parse(this.d.local.getItem(`bugcapsule:${this.d.host.storageName}:ea.upDay`) ?? 'null') as { day: string; bytes: number } | null;
      return raw?.day === day ? raw.bytes : 0;
    } catch {
      return 0;
    }
  }

  private addUploaded(bytes: number): void {
    const day = new Date(this.now()).toISOString().substring(0, 10);
    try {
      this.d.local.setItem(`bugcapsule:${this.d.host.storageName}:ea.upDay`, JSON.stringify({ day, bytes: this.uploadedToday() + bytes }));
    } catch {
      // storage full: the server budget still applies
    }
  }

  private takeDailySlot(max: number): boolean {
    const key = `bugcapsule:${this.d.host.storageName}:ea.recDay`;
    const day = new Date(this.now()).toISOString().substring(0, 10);
    try {
      const raw = JSON.parse(this.d.local.getItem(key) ?? 'null') as { day: string; n: number } | null;
      const n = raw?.day === day ? raw.n : 0;
      if (n >= max) return false;
      this.d.local.setItem(key, JSON.stringify({ day, n: n + 1 }));
      return true;
    } catch {
      return max > 0;
    }
  }

  freezeTrigger(): void {
    this.recordingTrigger({ freeze: true });
  }

  private startRecorder(mode: 'live' | 'buffer'): void {
    if (this.recorder || this.recorderLoading) return;
    const load = this.d.loadRecorder;
    if (!load) return;
    this.recorderLoading = true;
    this.recStartedAt = this.now();
    const sessionId = this.session?.id;
    load()
      .then((factory) => {
        this.recorderLoading = false;
        if (!factory || this.state !== 'active' || this.session?.id !== sessionId || !this.d.consent().recording) return;
        const rec = factory(this.recorderHost());
        if (!rec) {
          if (this.session?.recording) this.session.recording = { state: 'unsupported_platform', rate: this.session.recording.rate };
          return;
        }
        this.recorder = rec;
        rec.start(mode);
      })
      .catch((e) => {
        this.recorderLoading = false;
        this.log(`recording could not load: ${String(e)}`);
        if (this.session?.recording?.state === 'recording') this.session.recording = { ...this.session.recording, state: 'unsupported_platform' };
      });
  }

  private recorderHost(): RecorderHost {
    const eff = this.eff!;
    const engine = this;
    const sessionId = this.session!.id;
    return {
      // R1: text is always masked on the web, whatever the project setting says (D3; unmasking is not offered yet).
      maskAllText: true,
      maskSelectors: [this.d.host.sensitiveSelector, ...eff.maskSelectors],
      // D62 f″: replay attributes are exempt from the 1,024 free-text cap and keep the backend's 200,000 bound.
      scrub: (s) => scrubFreeText(s, this.d.host.redactor, 1e5, 200_000),
      maxBytesPerSession: eff.remote.recording.maxBytesPerSession,
      bufferMs: eff.remote.recording.bufferSeconds * 1000,
      sessionId: () => sessionId,
      t: () => engine.t(),
      screenVisitId: () => engine.screen?.visitId ?? null,
      nextChunkIndex: () => this.d.store.next(`chunk:${sessionId}`, this.now()),
      store: (bytes, index) => this.storeChunk(sessionId, bytes, index),
      active: () => this.recordingOpen(sessionId),
      log: (m) => this.log(m),
    };
  }

  /** Chunks of this session may be stored: it is recording, or its recorder is closing at a rollover. */
  private recordingOpen(sessionId: string): boolean {
    const live = this.session?.id === sessionId && this.session.recording?.state === 'recording';
    const ending = this.finishing?.id === sessionId && this.now() < this.finishing.until;
    return this.state === 'active' && (live || ending) && this.d.consent().recording;
  }

  private async storeChunk(sessionId: string, body: Uint8Array, index: number): Promise<boolean> {
    if (!this.recordingOpen(sessionId)) return false;
    if (body.length > LIMITS.maxChunkWireBytes) {
      this.log('recording chunk over 1 MiB compressed: dropped');
      return true;
    }
    this.chunkBytes += body.length;
    const maxMs = (this.eff?.remote.recording.maxDurationMinutes ?? 60) * 60_000;
    if (this.chunkBytes > (this.eff?.remote.recording.maxBytesPerSession ?? 0) || this.now() - this.recStartedAt > maxMs) {
      this.endRecording('budget_exceeded');
      return false;
    }
    const now = this.now();
    await this.d.store.put({ id: `${padTime(now)}_chunk_${String(index).padStart(7, '0')}_${uuid4()}`, kind: 'chunk', createdAt: now, sessionId, size: body.length, body }, CHUNK_LIMITS, now);
    if (this.ackedSessions.size > 0) void this.uploader?.flush('chunk');
    return true;
  }

  /** Stops the recorder and records why the session has no (more) media. */
  endRecording(state: RecordingState): void {
    this.stopRecorder();
    const s = this.session;
    if (s?.recording) {
      s.recording = { ...s.recording, state };
      this.sessions.write(true);
    }
  }

  /** The session whose recorder just stopped at a rollover: its final chunk may still be stored. */
  private finishing: { id: string; until: number } | null = null;

  /** Session rollover: the recorder closes its open chunk, which still belongs to the ending session. */
  private finishRecording(): void {
    const s = this.session;
    if (this.recorder && s?.recording?.state === 'recording') this.finishing = { id: s.id, until: this.now() + 10_000 };
    this.stopRecorder();
  }

  private stopRecorder(): void {
    try {
      this.recorder?.stop();
    } catch {
      // never break the app
    }
    this.recorder = null;
  }

  /** Recording consent withdrawn: queued chunks are deleted, in-flight chunk uploads cancelled. */
  purgeChunks(): void {
    this.stopRecorder();
    this.sealing = this.sealing.then(() => this.d.store.purge('chunk')).catch(() => {});
  }

  // ------------------------------------------------------------- status

  async queued(): Promise<{ batches: number; chunks: number; buffered: number }> {
    await this.sealing;
    const [b, c] = await Promise.all([this.d.store.list('batch').catch(() => []), this.d.store.list('chunk').catch(() => [])]);
    return { batches: b.length, chunks: c.length, buffered: this.buffer.length + this.pending.length };
  }

  backoffMs(kind: QueueKind): number {
    return this.uploader?.backoffMs(kind) ?? 0;
  }
}

export function recordingSupported(): boolean {
  return typeof MutationObserver !== 'undefined' && typeof CompressionStream !== 'undefined' && typeof document !== 'undefined';
}
