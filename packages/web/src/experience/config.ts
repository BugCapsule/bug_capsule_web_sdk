/**
 * The `experience` block of `/v1/sdk/config` (contract §9.2 with D19:
 * `recording` instead of `replay`) and the app's options. The backend can
 * only narrow what the app allows: every switch is `app && remote`, every
 * rate `min(app cap, remote)`. A missing or malformed block means off.
 */

export interface RecordingRule {
  id: string;
  action: 'record' | 'skip';
  sampleRate: number;
  when: {
    screenKey?: string;
    urlContains?: string;
    urlExact?: string;
    event?: string;
    outcome?: { name: string; status?: string };
    error?: boolean;
    freeze?: boolean;
    release?: string;
    platform?: string;
  };
}

export interface RemoteExperience {
  enabled: boolean;
  version: number;
  analytics: {
    sampleRate: number;
    sessionTimeoutSeconds: number;
    autocapture: { taps: boolean; gestures: boolean; scroll: boolean; navigation: boolean; errors: boolean; freezes: boolean; inputs: boolean };
    maxEventsPerSession: number;
    flushIntervalSeconds: number;
  };
  capture: { elementText: boolean };
  /**
   * Dead-click thresholds (`friction.deadClick`, overridden per field by
   * `friction.platforms.web.deadClick`). The SDK watches each tap for
   * a response up to `slowMs` and reports the real delay; the server
   * classifies slow responses and dead clicks. Defaults are the backend's.
   */
  friction: { responseMs: number; slowMs: number };
  /** `userId` from `identify()` is sent only when the project turned identity on (default off). */
  identity: { enabled: boolean };
  propertyAllowlist: string[];
  attributionAllowlist: string[];
  budgets: { maxUploadBytesPerDevicePerDay: number; offlineQueueBytes: number };
  recording: {
    enabled: boolean;
    sampleRate: number;
    maskAllText: boolean;
    /** Mask selectors plus the project's block selectors (both become boxes on the web). */
    maskSelectors: string[];
    maxDurationMinutes: number;
    rules: RecordingRule[];
    bufferSeconds: number;
    maxSessionsPerDevicePerDay: number;
    maxBytesPerSession: number;
    uploadOn: 'any' | 'unmetered';
  };
}

const DEFAULT_ATTRIBUTION = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'referrer_host'];
/** Attribution keys the SDK can ever send, whatever the server lists. */
const ATTRIBUTION_KEYS = new Set(DEFAULT_ATTRIBUTION);

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
const num = (v: unknown, d: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
const strs = (v: unknown, max: number, len: number) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= len).slice(0, max) : null;
const str = (v: unknown, len: number) => (typeof v === 'string' && v.length <= len ? v : undefined);

const RULE_KEYS = new Set(['screenKey', 'urlContains', 'urlExact', 'event', 'release', 'platform', 'error', 'freeze', 'outcome']);

function parseRule(v: unknown): RecordingRule | null {
  const r = obj(v);
  const id = str(r.id, 64);
  if (!id || (r.action !== 'record' && r.action !== 'skip')) return null;
  const w = obj(r.when);
  // A condition this SDK cannot evaluate (e.g. `friction`) must never widen the rule to every session.
  const keys = Object.keys(w);
  if (keys.length === 0 || keys.some((k) => !RULE_KEYS.has(k))) return null;
  const when: RecordingRule['when'] = {};
  const set = <K extends keyof RecordingRule['when']>(k: K, val: RecordingRule['when'][K] | undefined) => {
    if (val !== undefined) when[k] = val;
  };
  set('screenKey', str(w.screenKey, 200));
  set('urlContains', str(w.urlContains, 200));
  set('urlExact', str(w.urlExact, 500));
  set('event', str(w.event, 100));
  set('release', str(w.release, 200));
  set('platform', str(w.platform, 20));
  if (typeof w.error === 'boolean') when.error = w.error;
  if (typeof w.freeze === 'boolean') when.freeze = w.freeze;
  const o = obj(w.outcome);
  const oname = str(o.name, 100);
  if (oname) when.outcome = { name: oname, ...(str(o.status, 20) ? { status: o.status as string } : {}) };
  if (Object.keys(when).length !== keys.length) return null; // a condition had an invalid value
  return { id, action: r.action, sampleRate: num(r.sampleRate, 1, 0, 1), when };
}

/** Parses the block; null (off) when absent or not an object. Bad fields fall back to safe defaults. */
export function parseRemoteExperience(block: Record<string, unknown> | null | undefined): RemoteExperience | null {
  if (!block) return null;
  const a = obj(block.analytics);
  const ac = obj(a.autocapture);
  const r = obj(block.recording);
  return {
    enabled: block.enabled === true,
    version: Math.floor(num(block.version, 0, 0, 2 ** 31 - 1)),
    analytics: {
      sampleRate: num(a.sampleRate, 1, 0, 1),
      sessionTimeoutSeconds: Math.floor(num(a.sessionTimeoutSeconds, 1800, 60, 7200)),
      autocapture: {
        taps: bool(ac.taps, true),
        gestures: bool(ac.gestures, true),
        scroll: bool(ac.scroll, true),
        navigation: bool(ac.navigation, true),
        errors: bool(ac.errors, true),
        freezes: bool(ac.freezes, true),
        inputs: bool(ac.inputs, false),
      },
      maxEventsPerSession: Math.floor(num(a.maxEventsPerSession, 5000, 0, 100_000)),
      flushIntervalSeconds: num(a.flushIntervalSeconds, 10, 1, 300),
    },
    capture: { elementText: bool(obj(block.capture).elementText, false) },
    identity: { enabled: bool(obj(block.identity).enabled, false) },
    friction: (() => {
      // Shared `friction.deadClick`; `friction.platforms.web.deadClick` (if sent) overrides it per field.
      // Other platforms' overrides (android, ios, flutter) are for their tap rules and never read here.
      const f = obj(block.friction);
      const d = { ...obj(f.deadClick), ...obj(obj(obj(f.platforms).web).deadClick) };
      const responseMs = Math.floor(num(d.responseMs, 1000, 100, 10_000));
      return { responseMs, slowMs: Math.max(responseMs + 100, Math.floor(num(d.slowMs, 3000, 1000, 30_000))) };
    })(),
    budgets: {
      maxUploadBytesPerDevicePerDay: Math.floor(num(obj(block.budgets).maxUploadBytesPerDevicePerDay, 20 * 1024 * 1024, 0, 1024 * 1024 * 1024)),
      offlineQueueBytes: Math.floor(num(obj(block.budgets).offlineQueueMb, 5, 0, 100) * 1024 * 1024),
    },
    propertyAllowlist: strs(block.propertyAllowlist, 200, 64) ?? [],
    attributionAllowlist: (strs(block.attributionAllowlist, 20, 64) ?? DEFAULT_ATTRIBUTION).filter((k) => ATTRIBUTION_KEYS.has(k)),
    recording: {
      enabled: r.enabled === true,
      sampleRate: num(r.sampleRate, 0, 0, 1),
      maskAllText: bool(r.maskAllText, true),
      maskSelectors: [...(strs(r.maskSelectors, 100, 200) ?? []), ...(strs(r.blockSelectors, 100, 200) ?? [])],
      maxDurationMinutes: num(r.maxDurationMinutes, 60, 1, 24 * 60),
      rules: (Array.isArray(r.rules) ? r.rules.slice(0, 50) : []).map(parseRule).filter((x): x is RecordingRule => x !== null),
      bufferSeconds: num(r.bufferSeconds, 30, 5, 120),
      maxSessionsPerDevicePerDay: Math.floor(num(r.maxSessionsPerDevicePerDay, 5, 0, 1000)),
      maxBytesPerSession: Math.floor(num(r.maxBytesPerSession, 10 * 1024 * 1024, 0, 100 * 1024 * 1024)),
      uploadOn: r.uploadOn === 'unmetered' ? 'unmetered' : 'any',
    },
  };
}

/** What the app allows (options of `experience.start`). Everything defaults to the strictest value. */
export interface ExperienceOptions {
  analytics?: {
    /** Upper bound for the analytics sample rate (default 1). */
    sampleRate?: number;
    /** Autocapture switches; each defaults to on, and the backend can turn it off. */
    autocapture?: Partial<RemoteExperience['analytics']['autocapture']>;
  };
  /** Visual recording (off unless `enabled: true` here AND in the project settings AND recording consent). */
  recording?: {
    enabled?: boolean;
    /** Upper bound for the recording sample rate (default 1: the project rate applies). */
    sampleRate?: number;
    /** Extra CSS selectors whose subtrees are masked as boxes. */
    maskSelectors?: string[];
    /**
     * Loads the recording entry. Default: `import('@bugcapsule/web/experience-recording')`
     * resolved by your bundler as a separate chunk.
     */
    load?: () => Promise<{ createRecorder: unknown }>;
  };
  /**
   * Custom event / outcome property keys the app is willing to send. Keys
   * also have to be on the project's allowlist. Omit to use the project list.
   */
  propertyAllowlist?: string[];
  /**
   * Visible element text (≤ 40 chars, scrubbed) as `element.label`. Off by
   * default; needs the project setting `capture.elementText` too. Never for
   * inputs or sensitive elements.
   */
  captureElementText?: boolean;
  /** Maps a path to a screen name (a pattern, never an id); null/undefined falls back to the normalized path. */
  screenName?: (path: string) => string | null | undefined;
  /** Layout version used in `layoutRev` (also read from `data-bugcapsule-layout` on `<html>`). */
  layoutVersion?: string;
  /** Persisted queue bounds (defaults 200 batches / 5 MiB / 3 days). */
  queue?: { maxBatches?: number; maxBytes?: number; maxAgeMs?: number };
  /** Freeze threshold for long tasks (ms, default 1000, minimum 200). */
  freezeThresholdMs?: number;
}

export interface EffectiveConfig {
  remote: RemoteExperience;
  analyticsRate: number;
  recordingAllowed: boolean;
  recordingRate: number;
  autocapture: RemoteExperience['analytics']['autocapture'];
  propertyAllowlist: Set<string>;
  elementText: boolean;
  maskSelectors: string[];
}

const unit = (v: number | undefined, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : d);

/** `app ∧ remote` for switches, `min` for rates (the existing narrowing rule). */
export function effectiveConfig(remote: RemoteExperience, app: ExperienceOptions): EffectiveConfig {
  const appAuto = app.analytics?.autocapture ?? {};
  const auto = { ...remote.analytics.autocapture };
  for (const k of Object.keys(auto) as (keyof typeof auto)[]) auto[k] = auto[k] && appAuto[k] !== false;
  const appKeys = app.propertyAllowlist ? new Set(app.propertyAllowlist) : null;
  return {
    remote,
    analyticsRate: Math.min(unit(app.analytics?.sampleRate, 1), remote.analytics.sampleRate),
    recordingAllowed: remote.recording.enabled && app.recording?.enabled === true,
    recordingRate: Math.min(unit(app.recording?.sampleRate, 1), remote.recording.sampleRate),
    autocapture: auto,
    propertyAllowlist: new Set(remote.propertyAllowlist.filter((k) => !appKeys || appKeys.has(k))),
    elementText: remote.capture.elementText && app.captureElementText === true,
    maskSelectors: [...remote.recording.maskSelectors, ...(app.recording?.maskSelectors ?? [])],
  };
}
