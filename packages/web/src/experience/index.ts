/**
 * `@bugcapsule/web/experience`: Experience Analytics for the web (opt-in,
 * off by default). A separate entry so the core SDK bundle does not grow;
 * the visual recorder is a further lazily loaded entry
 * (`@bugcapsule/web/experience-recording`).
 *
 * ```ts
 * import { BugCapsule } from '@bugcapsule/web';
 * import { experience } from '@bugcapsule/web/experience';
 *
 * await BugCapsule.init({ token: 'bcsdk.v1.…' });
 * experience.setConsent({ analytics: userAgreed, recording: userAgreedToRecording });
 * await experience.start({ recording: { enabled: true } });
 * experience.track('checkout_started', { step: 1 });
 * ```
 *
 * Nothing is captured until all of these hold: `start()` was called, the
 * user granted the `analytics` purpose, BugCapsule collection is on, and the
 * project config (`/v1/sdk/config`) enables Experience Analytics. Visual
 * recording additionally needs the `recording` purpose, `recording.enabled`
 * here and in the project, and the session to be sampled.
 */
import { activeRuntime } from '../bugcapsule.js';
import type { Runtime } from '../runtime.js';
import { installAutocapture } from './autocapture.js';
import type { ExperienceOptions } from './config.js';
import { ExperienceEngine, type ExperienceHost, type ExperienceState, type RecorderFactory } from './engine.js';
import type { RecordingState } from './protocol.js';
import { browserKeyValues, type KeyValue } from './session.js';
import { purgeEaLocal } from '../storage/idb.js';
import { openEaStore, type EaStore } from './store.js';
import { FetchEaTransport, type EaTransport } from './transport.js';
import { SDK_NAME, SDK_VERSION } from '../version.js';

export type { ExperienceOptions } from './config.js';
export type { ExperienceState, ExperienceHost, Recorder, RecorderFactory, RecorderHost } from './engine.js';
export type { EaBatch, EaEvent, EaEventType, EaSessionBlock, RecordingState, Props, PropValue } from './protocol.js';
export type { EaTransport, EaSendResult } from './transport.js';
export type { EaStore } from './store.js';
export { MemoryEaStore } from './store.js';
export { screenKeyOf } from './normalize.js';

export interface ExperienceStatus {
  state: ExperienceState;
  /** Current session id (null when not capturing). */
  sessionId: string | null;
  /** Why this session has (no) recording. Null before a decision. */
  recording: RecordingState | null;
  consent: { analytics: boolean; recording: boolean };
  /** Events recorded / sealed into batches / dropped on the device; batches sent / rejected. */
  stats: { recorded: number; sealed: number; dropped: number; sent: number; rejected: number };
}

export type OutcomeStatus = 'success' | 'failure' | 'abandoned';

interface TestOverrides {
  store?: EaStore;
  transport?: EaTransport;
  local?: KeyValue;
  tab?: KeyValue;
  now?: () => number;
  mono?: () => number;
  random?: () => number;
  loadRecorder?: () => Promise<RecorderFactory | null>;
}

let engine: ExperienceEngine | null = null;
/** EA-51b N1, L-1: a `stop()` clears it, so the `start()` still opening its store does not start, and a later `start()` does. */
let starting: Promise<ExperienceStatus> | null = null;
let overrides: TestOverrides = {};

const consentKey = (storageName: string, purpose: 'analytics' | 'recording') => `bugcapsule:${storageName}:ea.consent.${purpose}`;

function keyValues(): { local: KeyValue; tab: KeyValue } {
  const kv = browserKeyValues();
  return { local: overrides.local ?? kv.local, tab: overrides.tab ?? kv.session };
}

function readConsent(storageName: string): { analytics: boolean; recording: boolean } {
  const { local } = keyValues();
  try {
    const analytics = local.getItem(consentKey(storageName, 'analytics')) === '1';
    return { analytics, recording: analytics && local.getItem(consentKey(storageName, 'recording')) === '1' };
  } catch {
    return { analytics: false, recording: false };
  }
}

/**
 * Queued data, unload stash and session, whether or not an engine runs on this page (the device id stays, as with an
 * engine), and the signal to engines in other tabs.
 */
function purgeLocal(storageName: string): void {
  const { local, tab } = keyValues();
  void purgeEaLocal(storageName, false, [local, tab]);
  void overrides.store?.purge();
}

function storageNameOf(rt: Runtime | null, explicit?: string): string {
  return explicit ?? rt?.config.storageName ?? 'bugcapsule';
}

function hostFor(rt: Runtime): ExperienceHost {
  const cfg = rt.config;
  return {
    storageName: cfg.storageName ?? 'bugcapsule',
    ...(cfg.release ? { release: cfg.release.substring(0, 200) } : {}),
    environment: (cfg.environment || (rt.mode === 'qa' ? 'qa' : rt.mode === 'debug' ? 'development' : 'production')).substring(0, 64),
    ...(cfg.appVersion ? { appVersion: cfg.appVersion } : {}),
    ...(cfg.appBuild ? { appBuild: cfg.appBuild } : {}),
    sensitiveSelector: cfg.sensitiveSelector ?? '[data-bugcapsule-sensitive]',
    sdk: { name: SDK_NAME, version: SDK_VERSION },
    get redactor() {
      return rt.redactor;
    },
    // Like capsule capture: switched off in this page session, it stays off until the next load (as on Android/iOS).
    collecting: () => rt.collectionEnabled && !rt.collectionWithdrawn && cfg.enabled !== false,
    remote: () => {
      const r = rt.remote;
      if (!r) return overrides.transport ? { fetchedThisSession: false, fresh: false, enabled: true, rejected: false, block: null } : null;
      const cur = r.current;
      return { fetchedThisSession: r.fetchedThisSession !== null, fresh: r.isFresh, enabled: cur?.enabled ?? true, rejected: r.rejected, block: cur?.experience ?? null };
    },
    refreshRemote: () => void rt.remote?.refresh(),
    monitoringSid: () => rt.monitorClient?.sessions.sid ?? null,
    traceId: () => rt.monitorClient?.activeSpan()?.traceId ?? null,
    captureDecision: () => rt.captureDecision,
    subscribe: (l) => {
      rt.listeners.add(l);
      return () => rt.listeners.delete(l);
    },
  };
}

const defaultLoader = (): Promise<RecorderFactory | null> =>
  import('../experience-recording/index.js').then((m) => m.createRecorder as RecorderFactory);

function statusOf(e: ExperienceEngine | null, storageName: string): ExperienceStatus {
  const { recorded, sealed, dropped, sent, rejected } = e?.stats ?? { recorded: 0, sealed: 0, dropped: 0, sent: 0, rejected: 0 };
  return {
    state: e?.state ?? 'off',
    sessionId: e && (e.state === 'active' || e.state === 'sampled_out') ? (e.session?.id ?? null) : null,
    recording: e?.state === 'active' ? (e.session?.recording?.state ?? null) : null,
    consent: readConsent(storageName),
    stats: { recorded, sealed, dropped, sent, rejected },
  };
}

export const experience = {
  /**
   * Starts Experience Analytics after `BugCapsule.init`. Safe to call before
   * consent: nothing is captured until `setConsent({ analytics: true })`.
   * Calling it again while started returns the status.
   */
  async start(options: ExperienceOptions = {}): Promise<ExperienceStatus> {
    if (engine) return statusOf(engine, storageNameOf(activeRuntime()));
    if (starting) return starting;
    // Read in the body only after its first await, so assigned by then.
    let p!: Promise<ExperienceStatus>;
    p = starting = (async () => {
      const rt = activeRuntime();
      if (!rt) {
        console.warn('[bugcapsule] experience.start() needs BugCapsule.init() first; Experience Analytics is off');
        return statusOf(null, 'bugcapsule');
      }
      if (rt.isReplaying) return statusOf(null, storageNameOf(rt));
      const storageName = storageNameOf(rt);
      const c0 = rt.eaClears;
      let store = await (overrides.store ?? openEaStore(storageName));
      // clearLocalData ran while the store opened: its deletion waits for this connection, so reopen after it.
      if (c0 !== rt.eaClears && !overrides.store) {
        store.close();
        store = await openEaStore(storageName);
      }
      // A stop() during either open: this start() does not start.
      if (starting !== p) {
        store.close();
        return statusOf(null, storageName);
      }
      const backend = rt.config.backend;
      const transport = overrides.transport ?? (backend ? new FetchEaTransport(backend.url, backend.ingestKey, rt.nativeFetch) : null);
      const { local, tab } = keyValues();
      const host = hostFor(rt);
      const e = new ExperienceEngine({
        host,
        options,
        store,
        transport,
        local,
        tab,
        consent: () => readConsent(storageName),
        recordingConsent: () => {
          try {
            const v = keyValues().local.getItem(consentKey(storageName, 'recording'));
            return v === '1' ? 'granted' : v === '0' ? 'denied' : 'unknown';
          } catch {
            return 'unknown';
          }
        },
        ...(overrides.now ? { now: overrides.now } : {}),
        ...(overrides.mono ? { mono: overrides.mono } : {}),
        ...(overrides.random ? { random: overrides.random } : {}),
        loadRecorder: options.recording?.load
          ? () => options.recording!.load!().then((m) => m.createRecorder as RecorderFactory)
          : (overrides.loadRecorder ?? defaultLoader),
      });
      const threshold = Math.max(200, options.freezeThresholdMs ?? 1000);
      e.installAutocapture = () => {
        if (e.autocapture || typeof window === 'undefined' || typeof document === 'undefined') return;
        e.autocapture = installAutocapture(e, host.sensitiveSelector, threshold);
      };
      engine = e;
      rt.eaEngine = true;
      e.start();
      return statusOf(e, storageName);
    })().finally(() => {
      // A stop() cleared it; a start() after that stop() may own it now (L-1).
      if (starting === p) starting = null;
    });
    return p;
  },

  /**
   * Stops capture and deletes queued (unsent) Experience Analytics data on this device, also on a page where
   * `start()` did not run or has not finished (a pending `start()` then does not start; a `start()` called after
   * this `stop()` starts).
   */
  stop(): void {
    // Cancels a pending start(); a start() after this one must start, not join the cancelled one (L-1).
    starting = null;
    const rt = activeRuntime();
    if (rt) rt.eaEngine = false;
    engine?.stop();
    // Also with an engine (stopped: it writes nothing more): engines in other tabs are told (D77 a).
    purgeLocal(storageNameOf(rt));
    engine = null;
  },

  /**
   * The user's choice for each purpose, persisted in localStorage. Both are
   * off until granted; `recording` needs `analytics`. Withdrawing a purpose
   * stops it at once and deletes what it had queued. Can be called before
   * `BugCapsule.init` (pass the same `storageName` as the config, if any).
   */
  setConsent(consent: { analytics?: boolean; recording?: boolean }, options: { storageName?: string } = {}): void {
    const storageName = storageNameOf(activeRuntime(), options.storageName);
    const { local } = keyValues();
    try {
      if (consent.analytics !== undefined) local.setItem(consentKey(storageName, 'analytics'), consent.analytics ? '1' : '0');
      if (consent.recording !== undefined) local.setItem(consentKey(storageName, 'recording'), consent.recording ? '1' : '0');
      if (consent.analytics === false) local.setItem(consentKey(storageName, 'recording'), '0');
    } catch {
      // blocked storage: the choice applies to this page only through the engine below
    }
    const withdrawn = consent.analytics === false;
    if (engine) {
      if (withdrawn) engine.halt('consent_required', true);
      else if (consent.recording === false) {
        engine.purgeChunks();
        engine.applyRecordingDecision();
      }
      engine.evaluate();
    }
    // Also after the engine halted: engines in other tabs drop their unsent data, then see the withdrawal (D77 a).
    if (withdrawn) purgeLocal(storageName);
  },

  consent(options: { storageName?: string } = {}): { analytics: boolean; recording: boolean } {
    return readConsent(storageNameOf(activeRuntime(), options.storageName));
  },

  /**
   * Links this session (from now on) to a user id; a different id than the current one starts a new session. Sent
   * only when the project turned identity on. The raw id is in each batch's session block, so it stays on the device
   * in queued batches and the unload stash until they are sent or deleted; the server stores only a keyed hash
   * (HMAC-SHA-256 with a per-project salt).
   */
  identify(userId: string): void {
    engine?.identify(userId);
  },

  /** Logout / account switch: ends the session and rotates the device id; nothing carries over. */
  reset(): void {
    engine?.reset();
  },

  /** Names the current screen (a pattern like `checkout/payment`, never an id); starts a new screen visit. */
  setScreenName(name: string): void {
    engine?.setScreenName(name);
  },

  /** A custom event. Properties must be on the project allowlist (and `propertyAllowlist`, if set). */
  track(name: string, props?: Record<string, string | number | boolean | null>): void {
    engine?.track(name, props);
  },

  /**
   * A business outcome seen by the client (`checkout`, `success`). Always
   * stored as untrusted: send trusted outcomes from your server.
   */
  outcome(name: string, status: OutcomeStatus, props?: Record<string, string | number | boolean | null>): void {
    engine?.outcome(name, status, props);
  },

  /** Layout version for heatmap compatibility (`layoutRev`); also read from `<html data-bugcapsule-layout>`. */
  setLayoutVersion(version: string): void {
    engine?.setLayoutVersion(version);
  },

  /** Seals buffered events and uploads queued batches and chunks now. */
  async flush(): Promise<void> {
    await engine?.flush();
  },

  status(): ExperienceStatus {
    return statusOf(engine, storageNameOf(activeRuntime()));
  },

  /** Queued (unsent) batches and recording chunks on this device. */
  async pending(): Promise<{ batches: number; chunks: number; buffered: number }> {
    return engine ? engine.queued() : { batches: 0, chunks: 0, buffered: 0 };
  },

  /** Tests only. */
  setTestOverrides(o: TestOverrides | undefined): void {
    overrides = o ?? {};
  },

  /** Tests only. */
  async resetForTest(): Promise<void> {
    await engine?.dispose();
    engine = null;
    starting = null;
    const rt = activeRuntime();
    if (rt) rt.eaEngine = false;
  },

  /** @internal Tests and diagnostics. */
  get engine(): ExperienceEngine | null {
    return engine;
  },
};
