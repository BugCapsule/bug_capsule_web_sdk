/**
 * Experience Analytics wire types (contract v1 with the run decisions D19-D25:
 * visual media is "recording", never "replay"). Everything here is additive:
 * nothing in the capsule or monitoring protocols changes.
 */

export const EA_SCHEMA = 1;

/** Event types of the v1 catalog (contract §4). Friction is derived server-side. */
export type EaEventType =
  | 'session.start'
  | 'session.end'
  | 'app.lifecycle'
  | 'screen.view'
  | 'screen.leave'
  | 'ui.tap'
  | 'ui.double_tap'
  | 'ui.long_press'
  | 'ui.swipe'
  | 'ui.scroll'
  | 'ui.input'
  | 'ui.response'
  | 'nav.change'
  | 'nav.reload'
  | 'error'
  | 'freeze'
  | 'custom'
  | 'outcome'
  | 'identity.identify'
  | 'identity.reset';

/** How a screen key was produced (D46): a path router or a hash router (`#/…`, `#!/…`); `native` is mobile only. */
export type RouteMode = 'path' | 'hash' | 'native';

export type PropValue = string | number | boolean | null;
export type Props = Record<string, PropValue>;

export interface EaElement {
  key: string;
  tag?: string;
  role?: string;
  label?: string;
  box?: { x: number; y: number; w: number; h: number };
  /** Steppers, carousels (`data-bugcapsule-repeatable`): repeated taps are never rage clicks. */
  repeatable?: boolean;
  /** The element is a control (link, button, input, role, tabindex…), not plain content. */
  interactive?: boolean;
}

export interface EaPos {
  x: number;
  y: number;
  relX?: number;
  relY?: number;
  docY?: number;
}

export interface EaView {
  w: number;
  h: number;
  dpr?: number;
  orientation?: 'portrait' | 'landscape';
  scrollX?: number;
  scrollY?: number;
  docH?: number;
}

/** One event (contract §3.1). `seq` is assigned when the event is sealed into a batch. */
export interface EaEvent {
  eventId: string;
  seq: number;
  type: EaEventType;
  t: number;
  ts: number;
  screenKey?: string;
  /** D46: how `screenKey` (and nav.change from/to) was produced; the backend normalizes accordingly. */
  routeMode?: RouteMode;
  screenVisitId?: string;
  element?: EaElement;
  layoutRev?: string;
  pos?: EaPos;
  view?: EaView;
  errorEventId?: string;
  traceId?: string;
  capsuleId?: string;
  props?: Props;
}

export type RecordingState =
  | 'recording'
  | 'recorded'
  | 'partial'
  | 'not_sampled'
  | 'rule_skipped'
  | 'disabled'
  | 'consent_denied'
  | 'unsupported_platform'
  | 'budget_exceeded'
  | 'upload_failed';

export interface EaSampling {
  analytics: { rate: number; reason: 'sampled_in' | 'forced_qa' };
  recording: { state: RecordingState; rate: number; reason?: string; missingReason?: RecordingState };
  capsule: { decision: string };
}

export interface EaDevice {
  os: string;
  osVersion: string;
  browser: string;
  browserVersion: string;
  deviceClass: 'mobile' | 'tablet' | 'desktop' | 'tv' | 'unknown';
  locale?: string;
  timezone?: string;
  appVersion?: string;
  appBuild?: string;
  direction?: 'ltr' | 'rtl';
}

export type ConsentValue = 'granted' | 'denied' | 'unknown';

/** The `session` block of a batch (contract §2.1.1). */
export interface EaSessionBlock {
  consent: { analytics: ConsentValue; recording: ConsentValue };
  /** Not sent inside `session`: events lost to queue bounds since the last batch, sent as top-level `dropped`. */
  dropped?: number;
  id: string;
  startedAt: number;
  anonymousId: string;
  userId?: string;
  monitoringSid?: string;
  sampling: EaSampling;
  device: EaDevice;
  attribution?: Record<string, string>;
  configVersion?: number;
  continuationOf?: string;
}

export interface EaBatch {
  schema: 1;
  sentAt: number;
  sdk: { name: string; version: string };
  platform: 'web';
  release?: string;
  environment?: string;
  session: EaSessionBlock;
  /** Events the device dropped (queue bounds) since its previous batch. */
  dropped?: number;
  events: EaEvent[];
}

/** Contract §2.1 limits. */
export const LIMITS = {
  maxEventsPerBatch: 500,
  maxEventBytes: 8 * 1024,
  maxBatchWireBytes: 256 * 1024,
  maxBatchRawBytes: 2 * 1024 * 1024,
  maxChunkWireBytes: 1024 * 1024,
  maxChunkRawBytes: 8 * 1024 * 1024,
  maxPropKeys: 50,
  maxPropString: 256,
  maxScreenKey: 200,
} as const;
