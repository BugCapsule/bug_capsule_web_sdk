import { describeElement, interactiveTarget, positionOf } from './element.js';
import type { ExperienceEngine } from './engine.js';
import { GestureClassifier, type Gesture } from './gestures.js';
import type { EaEvent } from './protocol.js';

/**
 * Default response watch (contract §4 `ui.response`): the backend's default
 * `friction.deadClick.slowMs`. The project value from remote config wins
 * (1-30 s); a response is reported with its real `afterMs` up to this window,
 * so the server can tell slow responses from dead clicks.
 */
export const RESPONSE_WINDOW_MS = 3000;
/** A node that changed this shortly before the click is timer churn (clocks, carousels, live counters), not a response. */
export const CHURN_MS = 2000;
const SCROLL_SETTLE_MS = 500;
/** Ancestors of the clicked element whose own changes count (aria-expanded on a wrapper, a class toggle). */
const ANCESTOR_DEPTH = 3;
/** The region: the subtree of this ancestor (never body/html) — a card, a form row, the button's container. */
const REGION_DEPTH = 2;
const DIALOG = 'dialog,[role=dialog],[role=alertdialog],[aria-modal=true]';
const MAX_RECORDS = 500;

type ResponseKind = 'dom' | 'navigation' | 'network' | 'focus' | 'dialog' | 'none';

interface Watch {
  tap: EaEvent;
  target: Element;
  ancestors: Element[];
  region: Element | null;
  controlled: Element[];
  /** Nodes found changing on their own around the click: ignored for the rest of this watch. */
  churn: WeakSet<Element>;
  t0: number;
  timer: ReturnType<typeof setTimeout>;
  url: string;
}

/**
 * DOM autocapture: screen visits from the History API / popstate /
 * hashchange, logical taps and gestures from pointer events, keyboard
 * clicks, scroll depth, focus-only input events (opt-in, never values),
 * errors, long tasks, visibility, page hide and cross-tab session changes.
 * Every listener is passive and wrapped so it can never throw into the app.
 */
export function installAutocapture(engine: ExperienceEngine, sensitiveSelector: string, freezeThresholdMs: number): { uninstall(): void; currentLocation(): string } {
  const undo: (() => void)[] = [];
  const gestures = new GestureClassifier();
  const downTargets = new Map<number, Element | null>();
  const watches: Watch[] = [];
  let mo: MutationObserver | null = null;
  /** Last time each element changed (any record), for the churn test. */
  let changed = new WeakMap<Node, number>();
  let scrollTimer: ReturnType<typeof setTimeout> | null = null;
  let maxDepth = 0;
  let depthVisit: string | null = null;
  const auto = () => engine.config?.autocapture;
  const guard =
    <A extends unknown[]>(fn: (...a: A) => void) =>
    (...a: A) => {
      try {
        fn(...a);
      } catch (e) {
        engine.log(`autocapture error ignored: ${String(e)}`);
      }
    };
  const on = <K extends string>(target: EventTarget, type: K, fn: (e: Event) => void, opts: AddEventListenerOptions = { capture: true, passive: true }) => {
    const h = guard(fn);
    target.addEventListener(type, h, opts);
    undo.push(() => target.removeEventListener(type, h, opts));
  };
  const href = () => (typeof location !== 'undefined' ? location.href : '/');
  const vw = () => window.innerWidth || 1;
  const vh = () => window.innerHeight || 1;
  const docH = () => document.documentElement.scrollHeight || 0;
  const sensitiveSelectors = [sensitiveSelector, ...(engine.config?.maskSelectors ?? [])];
  // Element keys and labels with the device and app rules (D54, D56 d).
  const describe = (el: Element, withText = engine.config?.elementText === true) =>
    describeElement(el, { withText, sensitiveSelectors, label: (s) => engine.label(s), key: (s) => engine.elementKey(s), vw: vw(), vh: vh() });

  // ------------------------------------------------------------ screens

  const nav = (typeof performance !== 'undefined' ? performance.getEntriesByType?.('navigation')?.[0] : undefined) as PerformanceNavigationTiming | undefined;
  if (nav?.type === 'reload') engine.add(engine.base('nav.reload'));
  engine.newVisit(engine.screenKeyFor(href()), 'initial', nav?.type === 'back_forward' ? 'pop' : nav?.type === 'navigate' ? 'link' : undefined);

  const onNavigate = (kind: 'push' | 'replace' | 'pop' | 'link') => {
    if (auto()?.navigation === false) return;
    engine.navigated(href(), kind);
    for (const w of watches) if (w.url !== href()) respond(w, 'navigation');
  };
  if (typeof history !== 'undefined') {
    for (const method of ['pushState', 'replaceState'] as const) {
      const original = history[method];
      const wrapped = function (this: History, ...args: Parameters<History['pushState']>) {
        const r = original.apply(this, args);
        guard(() => onNavigate(method === 'pushState' ? 'push' : 'replace'))();
        return r;
      };
      history[method] = wrapped;
      undo.push(() => {
        if (history[method] === wrapped) history[method] = original;
      });
    }
  }
  on(window, 'popstate', () => onNavigate('pop'), { passive: true });
  on(window, 'hashchange', () => onNavigate('link'), { passive: true });

  // ------------------------------------------------------- dead clicks

  const windowMs = () => {
    const v = engine.config?.remote.friction.slowMs;
    return typeof v === 'number' && Number.isFinite(v) ? Math.min(30_000, Math.max(1000, v)) : RESPONSE_WINDOW_MS;
  };
  const elementOf = (n: Node): Element | null => (n.nodeType === 1 ? (n as Element) : n.parentElement);
  const isRoot = (el: Element) => el === document.body || el === document.documentElement;

  const respond = (w: Watch, kind: ResponseKind) => {
    const i = watches.indexOf(w);
    if (i < 0) return;
    watches.splice(i, 1);
    clearTimeout(w.timer);
    const max = windowMs();
    engine.add(engine.base('ui.response', { screenKey: w.tap.screenKey!, screenVisitId: w.tap.screenVisitId!, props: { kind, afterMs: Math.min(max, Math.round(performance.now() - w.t0)) } }), w.tap);
  };

  /** Whether a change to `el` (at least one record, `prev` = its previous change time) answers the click of `w`. */
  const answers = (w: Watch, el: Element, prev: number | undefined): boolean => {
    // Timer churn: the node was already changing on its own just before the click (and stays churn).
    if (w.churn.has(el)) return false;
    if (prev !== undefined && prev < w.t0 && prev >= w.t0 - CHURN_MS) {
      w.churn.add(el);
      return false;
    }
    if (w.target.contains(el)) return true;
    if (w.ancestors.includes(el)) return true;
    if (w.region?.contains(el)) return true;
    return w.controlled.some((c) => c.contains(el));
  };

  const opensDialog = (r: MutationRecord): boolean => {
    if (r.type === 'attributes' && r.attributeName === 'open') return (r.target as Element).hasAttribute?.('open') === true;
    for (const n of Array.from(r.addedNodes)) if (n.nodeType === 1 && ((n as Element).matches(DIALOG) || (n as Element).querySelector(DIALOG))) return true;
    return false;
  };

  /** Always on while taps are captured: stamps changes (churn baseline) and settles open watches. */
  const observe = (records: MutationRecord[]) => {
    const now = performance.now();
    const n = Math.min(records.length, MAX_RECORDS);
    for (let i = 0; i < n; i++) {
      const r = records[i]!;
      const el = elementOf(r.target);
      if (!el) continue;
      const prev = changed.get(el);
      changed.set(el, now);
      if (watches.length === 0) continue;
      // A dialog opening anywhere answers the latest click only (portals mount dialogs under <body>).
      if (opensDialog(r)) respond(watches[watches.length - 1]!, 'dialog');
      for (const w of [...watches]) if (answers(w, el, prev)) respond(w, 'dom');
    }
  };
  if (typeof MutationObserver !== 'undefined' && auto()?.taps !== false) {
    mo = new MutationObserver(guard(observe));
    mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    undo.push(() => {
      mo?.disconnect();
      mo = null;
      changed = new WeakMap();
    });
  }

  const watch = (tap: EaEvent, target: Element) => {
    if (!mo) return;
    if (watches.length >= 10) respond(watches[0]!, 'none');
    const ancestors: Element[] = [];
    let region: Element | null = null;
    for (let p = target.parentElement, d = 1; p && !isRoot(p) && d <= ANCESTOR_DEPTH; p = p.parentElement, d++) {
      ancestors.push(p);
      if (d <= REGION_DEPTH) region = p;
    }
    const controlled: Element[] = [];
    for (const id of (target.getAttribute('aria-controls') ?? '').split(/\s+/).filter(Boolean).slice(0, 5)) {
      const c = document.getElementById(id);
      if (c) controlled.push(c);
    }
    const w: Watch = { tap, target, ancestors, region, controlled, churn: new WeakSet(), t0: performance.now(), url: href(), timer: setTimeout(() => respond(w, w.url !== href() ? 'navigation' : 'none'), windowMs()) };
    watches.push(w);
  };
  const networkStarted = () => {
    for (const w of [...watches]) respond(w, 'network');
  };
  const origFetch = globalThis.fetch;
  if (typeof origFetch === 'function') {
    const wrapped = function (this: unknown, ...args: Parameters<typeof fetch>) {
      if (watches.length > 0) guard(networkStarted)();
      return origFetch.apply(this, args);
    } as typeof fetch;
    globalThis.fetch = wrapped;
    undo.push(() => {
      if (globalThis.fetch === wrapped) globalThis.fetch = origFetch;
    });
  }
  if (typeof XMLHttpRequest !== 'undefined') {
    const send = XMLHttpRequest.prototype.send;
    const wrapped = function (this: XMLHttpRequest, ...args: Parameters<XMLHttpRequest['send']>) {
      if (watches.length > 0) guard(networkStarted)();
      return send.apply(this, args);
    };
    XMLHttpRequest.prototype.send = wrapped;
    undo.push(() => {
      if (XMLHttpRequest.prototype.send === wrapped) XMLHttpRequest.prototype.send = send;
    });
  }
  on(document, 'focusin', () => {
    for (const w of [...watches]) if (!(document.activeElement && w.target.contains(document.activeElement))) respond(w, 'focus');
  });

  // ------------------------------------------------------------ pointers

  const uiEvent = (g: Gesture, target: Element | null): EaEvent | null => {
    const a = auto();
    if (!a) return null;
    if (g.type === 'tap' ? !a.taps : !a.gestures) return null;
    const type = g.type === 'tap' ? 'ui.tap' : g.type === 'double_tap' ? 'ui.double_tap' : g.type === 'long_press' ? 'ui.long_press' : 'ui.swipe';
    const fields: Partial<EaEvent> = { pos: positionOf(g.x, g.y, target, vw(), vh(), window.scrollY || 0, docH()), view: engine.view() };
    if (target) fields.element = describe(target);
    const props: Record<string, string | number | boolean> = {};
    // Contract props: `gesture` (tap for touch/pen, click for a mouse) and `pointers` on taps.
    if (g.type === 'tap') {
      props.gesture = g.kind && g.kind !== 'mouse' ? 'tap' : 'click';
      props.pointers = 1;
    }
    if (g.type === 'long_press') props.durationMs = g.durationMs;
    if (g.type === 'swipe') {
      props.direction = g.direction;
      props.distance = Math.round(Math.min(1, Math.hypot(g.dx, g.dy) / Math.max(vw(), vh())) * 10_000) / 10_000;
    }
    if (Object.keys(props).length > 0) fields.props = props;
    return engine.add(engine.base(type, fields));
  };

  const sample = (e: PointerEvent) => ({ id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), kind: e.pointerType || 'mouse' });
  on(window, 'pointerdown', (ev) => {
    const e = ev as PointerEvent;
    if (e.button > 0) return; // secondary buttons are not taps
    downTargets.set(e.pointerId, interactiveTarget(e.target instanceof Element ? e.target : null));
    gestures.down(sample(e));
  });
  on(window, 'pointermove', (ev) => {
    const e = ev as PointerEvent;
    if (downTargets.has(e.pointerId)) gestures.move(sample(e));
  });
  on(window, 'pointercancel', (ev) => {
    const e = ev as PointerEvent;
    downTargets.delete(e.pointerId);
    gestures.cancel(e.pointerId);
  });
  on(window, 'pointerup', (ev) => {
    const e = ev as PointerEvent;
    if (!downTargets.has(e.pointerId)) return;
    const target = downTargets.get(e.pointerId) ?? null;
    downTargets.delete(e.pointerId);
    engine.activity();
    for (const g of gestures.up(sample(e))) {
      const out = uiEvent(g, target);
      if (out && g.type === 'tap' && target && target !== document.body && target !== document.documentElement) watch(out, target);
    }
  });
  // Keyboard-activated clicks (Enter/Space on a button): trusted clicks without a pointer.
  on(window, 'click', (ev) => {
    const e = ev as MouseEvent;
    if (!e.isTrusted || e.detail !== 0 || auto()?.taps === false) return;
    const target = interactiveTarget(e.target instanceof Element ? e.target : null);
    if (!target) return;
    const r = target.getBoundingClientRect();
    const tap = engine.add(
      engine.base('ui.tap', {
        element: describe(target),
        pos: positionOf(r.left + r.width / 2, r.top + r.height / 2, target, vw(), vh(), window.scrollY || 0, docH()),
        view: engine.view(),
        props: { gesture: 'click', keyboard: true, pointers: 1 },
      }),
    );
    engine.activity();
    if (tap) watch(tap, target);
  });

  // -------------------------------------------------------------- scroll

  on(
    window,
    'scroll',
    () => {
      if (auto()?.scroll === false) return;
      const visit = engine.currentScreen?.visitId ?? null;
      if (visit !== depthVisit) {
        depthVisit = visit;
        maxDepth = 0;
      }
      const h = docH();
      if (h > 0) maxDepth = Math.max(maxDepth, Math.min(1, ((window.scrollY || 0) + vh()) / h));
      for (const w of [...watches]) respond(w, 'dom');
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(
        guard(() => {
          scrollTimer = null;
          engine.activity();
          engine.add(engine.base('ui.scroll', { view: engine.view(), props: { maxDepth: Math.round(maxDepth * 10_000) / 10_000 } }));
        }),
        SCROLL_SETTLE_MS,
      );
    },
    { passive: true },
  );
  undo.push(() => scrollTimer && clearTimeout(scrollTimer));

  // --------------------------------------------------------------- inputs

  const inputEvent = (kind: 'focus' | 'change' | 'submit') => (ev: Event) => {
    if (auto()?.inputs !== true) return;
    const el = ev.target instanceof Element ? ev.target : null;
    if (!el || (kind !== 'submit' && !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !(el as HTMLElement).isContentEditable)) return;
    engine.activity();
    // Never values or labels: the element key and whether it is a masked (sensitive) field.
    const element = describe(el, false);
    engine.add(engine.base('ui.input', { element, props: { kind } }));
  };
  on(document, 'focusin', inputEvent('focus'));
  on(document, 'change', inputEvent('change'));
  on(document, 'submit', inputEvent('submit'));
  on(document, 'keydown', () => engine.activity());

  // --------------------------------------------------------------- errors

  on(
    window,
    'error',
    (ev) => {
      if (!(ev instanceof ErrorEvent) || auto()?.errors === false) return;
      engine.ownError(ev.error, 'onerror');
    },
    { passive: true },
  );
  on(
    window,
    'unhandledrejection',
    (ev) => {
      if (auto()?.errors === false) return;
      engine.ownError((ev as PromiseRejectionEvent).reason, 'unhandledrejection');
    },
    { passive: true },
  );

  // --------------------------------------------------------------- freezes

  if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
    try {
      const po = new PerformanceObserver(
        guard((list: PerformanceObserverEntryList) => {
          if (auto()?.freezes === false) return;
          for (const entry of list.getEntries()) {
            if (entry.duration < freezeThresholdMs) continue;
            engine.add(engine.base('freeze', { props: { durationMs: Math.round(entry.duration), kind: 'long_task' } }, (performance.timeOrigin || 0) + entry.startTime));
            engine.freezeTrigger();
          }
        }),
      );
      po.observe({ type: 'longtask', buffered: false });
      undo.push(() => po.disconnect());
    } catch {
      // long tasks unsupported
    }
  }

  // ------------------------------------------------------------ lifecycle

  on(
    document,
    'visibilitychange',
    () => {
      const visible = document.visibilityState === 'visible';
      engine.setVisible(visible);
      engine.add(engine.base('app.lifecycle', { props: { state: visible ? 'foreground' : 'hidden' } }));
      // Hidden is the last reliable moment on mobile: seal and send now (small batches with keepalive).
      void engine.flush(visible ? {} : { keepalive: true });
    },
    { passive: true },
  );
  on(
    window,
    'pagehide',
    () => engine.pageHide(),
    { passive: true },
  );
  on(
    window,
    'pageshow',
    (ev) => {
      if (!(ev as PageTransitionEvent).persisted) return;
      // Restored from the back/forward cache: the visit ended at pagehide, a new one starts.
      engine.pageShown();
      void engine.sealStash();
      engine.newVisit(engine.screenKeyFor(href()), 'initial');
    },
    { passive: true },
  );
  on(
    window,
    'storage',
    (ev) => {
      if ((ev as StorageEvent).key === engine.sessions.key) engine.syncFromStorage();
    },
    { passive: true },
  );
  on(window, 'online', () => void engine.flush(), { passive: true });

  return {
    uninstall() {
      for (const w of [...watches]) clearTimeout(w.timer);
      watches.length = 0;
      mo?.disconnect();
      mo = null;
      gestures.reset();
      for (const u of undo.reverse()) {
        try {
          u();
        } catch {
          // ignore
        }
      }
      undo.length = 0;
    },
    currentLocation: href,
  };
}
