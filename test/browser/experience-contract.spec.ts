import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { parseRemoteExperience } from '../../packages/web/src/experience/config.js';
import { cleanProps, isSecretSegment, normalizeElementKey, normalizeScreenKey, normalizeScreenName, safeLabel, screenKeyOf, scrubFreeText } from '../../packages/web/src/experience/normalize.js';
import type { RouteMode } from '../../packages/web/src/experience/protocol.js';
import { sanitizeCss } from '../../packages/web/src/experience-recording/serialize.js';
import { BACKEND, CANARIES, INGEST, ORIGIN, events, flush, newBackend, routes, waitActive, wireScan, type Backend } from './experience-harness.js';

// Contract test (EA-11 ↔ EA-10): every batch and recording chunk the web SDK
// sends in a broad synthetic session must pass the backend's own ingest
// validators, and the config block the SDK runs on is the backend's own
// projection. The backend checkout is imported read-only from
// BUGCAPSULE_BACKEND_DIR (default: the sibling `bug_capsule_backend`);
// without it the test is skipped, never faked.

const here = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DIR = process.env.BUGCAPSULE_BACKEND_DIR ?? path.resolve(here, '../../../bug_capsule_backend');
const files = {
  validate: path.join(BACKEND_DIR, 'src/experience/validate.ts'),
  recording: path.join(BACKEND_DIR, 'src/experience/recording.ts'),
  settings: path.join(BACKEND_DIR, 'src/experience/settings.ts'),
  privacy: path.join(BACKEND_DIR, 'src/experience/privacy.ts'),
  vectors: path.join(BACKEND_DIR, 'test/fixtures/experience/privacy-vectors.json'),
  config: path.join(BACKEND_DIR, 'src/config.ts'),
};
const available = Object.values(files).every((f) => existsSync(f));

type Validators = {
  parseBatch: (body: unknown, settings: unknown, c: { redacted: number }) => { session: Record<string, unknown>; dropped: number; events: unknown[] };
  parseEvent: (raw: unknown, i: number, settings: unknown, c: { redacted: number }, batchRouteMode?: RouteMode | null) => Record<string, unknown>;
  parseChunk: (body: unknown) => { sha256: string; data: unknown; kind: string };
  sanitizeDomData: (data: unknown, c: { redacted: number; nodes: number }) => Record<string, unknown>;
  projectSettings: (p: typeof PROJECT) => unknown;
  sdkExperienceConfig: (server: unknown, p: typeof PROJECT) => Record<string, unknown> | undefined;
  experienceServerConfig: (env: Record<string, string>) => unknown;
  normalizeScreenKey: (raw: string, c?: { redacted: number }, routeMode?: RouteMode) => string;
  normalizeElementKey: (raw: string) => string;
  scrubText: (raw: string, c?: { redacted: number }, max?: number) => string;
  scrubNumber?: (n: number) => number | string;
  safeLabel?: (label: string) => string | null;
  isSecretSegment: (seg: string) => boolean;
};

async function loadBackend(): Promise<Validators> {
  const imp = (f: string) => import(pathToFileURL(f).href) as Promise<Record<string, unknown>>;
  const [v, r, s, c, p] = await Promise.all([imp(files.validate), imp(files.recording), imp(files.settings), imp(files.config), imp(files.privacy)]);
  return { ...v, ...r, ...s, ...c, ...p } as unknown as Validators;
}

/** Experience settings with analytics, recording and identity on (backend settings shape). */
const SETTINGS = {
  enabled: true,
  analytics: { enabled: true, sampleRate: 1, autocapture: { inputs: true } },
  recording: { enabled: true, sampleRate: 1, maskSelectors: ['.mask-me'], maxSessionsPerDevicePerDay: 50 },
  identity: { enabled: true },
  propertyAllowlist: ['plan'],
  // Project thresholds with a mobile-only override the web SDK must ignore.
  friction: { deadClick: { responseMs: 800, slowMs: 2500 }, platforms: { android: { deadTap: { responseMs: 400, slowMs: 1200 } } } },
};
/** The project row; both backend revisions: settings in `experienceSettings` (current) or `config.experience` (earlier). */
const PROJECT = { config: { enabled: true, experience: SETTINGS }, experienceSettings: SETTINGS };

const DEEP = `${'<div>'.repeat(260)}deep${'</div>'.repeat(260)}`;

async function boot(page: Page, url: string | null) {
  if (url) await page.goto(url);
  await page.evaluate(
    async ({ BACKEND, INGEST }) => {
      await window.BC.BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', release: 'shop@1.0.0', backend: { url: BACKEND, ingestKey: INGEST }, consoleBreadcrumbs: false });
      window.EA.experience.setConsent({ analytics: true, recording: true });
      await window.EA.experience.start({ recording: { enabled: true }, analytics: { autocapture: { inputs: true } } });
    },
    { BACKEND, INGEST },
  );
}

test.skip(!available, `backend checkout not found at ${BACKEND_DIR} (set BUGCAPSULE_BACKEND_DIR)`);

test('every batch and chunk of a broad session passes the backend ingest validators', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'one engine is enough for the wire contract; long tasks are Chromium only');
  test.setTimeout(90_000);
  const be = await loadBackend();
  const server = be.experienceServerConfig({ EXPERIENCE_ANALYTICS_ENABLED: 'true', EXPERIENCE_RECORDING_ENABLED: 'true' });
  const block = be.sdkExperienceConfig(server, PROJECT);
  expect(block, 'the backend serves an experience block for this project').toBeTruthy();
  const settings = be.projectSettings(PROJECT);

  // The web SDK reads the project's web dead-click thresholds from the projection (mobile overrides ignored).
  expect(parseRemoteExperience(block)!.friction).toEqual({ responseMs: 800, slowMs: 2500 });

  const backend: Backend = newBackend();
  backend.config = { enabled: true, sampleRate: 1, configTtlSeconds: 300, experience: block };
  await routes(context, backend);

  await boot(page, `${ORIGIN}/shop/checkout?utm_source=newsletter&token=CANARY-SECRET-7f3a`);
  await waitActive(page);
  await page.reload(); // nav.reload, same session
  await boot(page, null);
  await waitActive(page);

  // Recording edge cases: a custom element name the server would refuse, deep nesting, a scrollable box.
  await page.evaluate((deep) => {
    const main = document.querySelector('main')!;
    const odd = document.createElement('x-very-long-custom-element-name-over-thirty');
    odd.textContent = 'custom';
    main.appendChild(odd);
    const holder = document.createElement('div');
    holder.innerHTML = deep;
    main.appendChild(holder);
    const box = document.createElement('div');
    box.id = 'box';
    box.style.cssText = 'height:50px;overflow:auto';
    box.innerHTML = '<div style="height:400px">scroll me</div>';
    main.appendChild(box);
  }, DEEP);

  await page.click('#pay'); // tap (mouse) + ui.response dom
  await page.dblclick('#counter'); // repeatable, double tap
  const dead = (await page.locator('#dead').boundingBox())!;
  await page.mouse.move(dead.x + 5, dead.y + 5);
  await page.mouse.down();
  await page.waitForTimeout(650);
  await page.mouse.up(); // long press
  await page.focus('#pay');
  await page.keyboard.press('Enter'); // keyboard tap
  // Touch swipe and touch tap (synthetic pointer events).
  await page.evaluate(() => {
    const t = document.querySelector('main')!;
    const fire = (type: string, x: number, y: number) => t.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: 'touch', clientX: x, clientY: y, isPrimary: true }));
    fire('pointerdown', 200, 300);
    fire('pointermove', 150, 300);
    fire('pointermove', 60, 300);
    fire('pointerup', 40, 300);
  });
  await page.fill('#email', 'CANARY-TYPED-55'); // ui.input focus/change (no value)
  await page.locator('#box').evaluate((b) => (b.scrollTop = 200)); // element scroll
  await page.evaluate(() => window.scrollTo(0, 900)); // page scroll → ui.scroll
  await page.setViewportSize({ width: 900, height: 700 }); // viewport mutation
  await page.waitForTimeout(700);
  await page.evaluate(() => {
    const s = document.getElementById('status')!;
    s.textContent = 'CANARY-SECRET-7f3a';
    (document.getElementById('secret-text')!.firstChild as Text).data = 'changed CANARY-SECRET-7f3a';
    document.getElementById('dead')!.setAttribute('class', 'big');
    document.getElementById('lnk')!.remove();
  });
  // A long task → freeze. Run from a page timer: work driven over CDP is not reported as a long task.
  await page.evaluate(
    () =>
      new Promise<void>((done) =>
        setTimeout(() => {
          const end = performance.now() + 1100;
          while (performance.now() < end) {
            // busy
          }
          setTimeout(done, 200);
        }, 0),
      ),
  );
  await page.evaluate(() => setTimeout(() => { throw new Error('boom'); }, 0)); // error
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const x = window.EA.experience;
    x.track('checkout_started', { plan: 'pro', note: 'dropped' });
    x.outcome('payment', 'success', { value: 42, currency: 'EUR' });
    x.identify('user-A');
    history.pushState({}, '', '/orders/8f3a91c2-4b1e-4c5d-9a77-0123456789ab');
    history.pushState({}, '', '/pay/4111-1111-1111-1111/otp-482913');
    x.setScreenName('checkout/payment');
    x.reset(); // identity.reset + session.end + new session
  });
  await page.waitForTimeout(1700);
  await flush(page);
  await expect.poll(() => backend.chunks.length, { timeout: 15_000 }).toBeGreaterThan(1);
  await flush(page);

  // --------------------------------------------------------------- batches
  const types = new Set<string>();
  const rejections: string[] = [];
  for (const b of backend.batches) {
    const counter = { redacted: 0 };
    const parsed = be.parseBatch(b.body, settings, counter);
    expect(parsed.session.consent).toMatchObject({ analytics: 'granted', recording: 'granted' });
    b.body.events.forEach((e: Record<string, unknown>, i: number) => {
      types.add(String(e.type));
      try {
        be.parseEvent(e, i, settings, counter);
      } catch (err) {
        rejections.push(`${String(e.type)}: ${(err as Error).message}`);
      }
    });
  }
  expect(rejections, 'no event is rejected by the backend').toEqual([]);
  for (const t of ['session.start', 'session.end', 'screen.view', 'screen.leave', 'ui.tap', 'ui.double_tap', 'ui.long_press', 'ui.swipe', 'ui.scroll', 'ui.input', 'ui.response', 'nav.change', 'nav.reload', 'error', 'freeze', 'custom', 'outcome', 'identity.identify', 'identity.reset']) {
    expect(types, `covers ${t}`).toContain(t);
  }
  const taps = backend.batches.flatMap((b) => b.body.events).filter((e: Record<string, any>) => e.type === 'ui.tap');
  expect(taps.some((t: Record<string, any>) => t.props?.keyboard === true)).toBe(true);
  expect(taps.some((t: Record<string, any>) => t.element?.repeatable === true)).toBe(true);
  expect(taps.every((t: Record<string, any>) => typeof t.element.interactive === 'boolean' && t.props.pointers === 1)).toBe(true);
  expect(backend.batches.some((b) => b.body.session.userId === 'user-A')).toBe(true);

  // ---------------------------------------------------------------- chunks
  const sanitized: string[] = [];
  for (const c of backend.chunks) {
    const h = be.parseChunk(c.body);
    expect(createHash('sha256').update(JSON.stringify(h.data)).digest('hex'), 'sha256 = SHA-256(JSON.stringify(data)) as the server computes it').toBe(h.sha256);
    const out = be.sanitizeDomData(h.data, { redacted: 0, nodes: 0 });
    sanitized.push(JSON.stringify(out));
    for (const m of (out.mutations ?? []) as Record<string, unknown>[]) {
      if (m.op === 'add') expect(typeof m.parent, 'add keeps its parent after sanitizing').toBe('number');
      if (m.op === 'text') expect(typeof m.text).toBe('string');
    }
  }
  const muts = backend.chunks.flatMap((c) => c.body.data.mutations as Record<string, unknown>[]);
  for (const op of ['add', 'remove', 'attr', 'text', 'scroll', 'viewport']) expect(muts.map((m) => m.op), `chunk ops include ${op}`).toContain(op);
  expect(muts.some((m) => m.op === 'scroll' && m.id !== 0), 'element scroll').toBe(true);
  const all = [...backend.attempts, ...backend.chunks.map((c) => c.raw), ...sanitized].join('\n');
  for (const canary of CANARIES) expect(all, `canary ${canary}`).not.toContain(canary);
});

test('route secrets and residual CSS: the SDK agrees with the backend rules (D40, QA N3)', async ({ browserName }) => {
  test.skip(browserName !== 'chromium', 'pure functions; one engine is enough');
  const be = await loadBackend();
  const segments = [
    '4111-1111-1111-1111', '4111 1111 1111 1111', '4111111111111111', '378282246310005', 'otp-482913', 'pin=1234', 'code_993311',
    'hunter2-Pa55word!', 'p@ssw0rd', 'jane@example.com', '+44 20 7946 0958', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc',
    'sk_live_abcdef123456', 'ghp_abcdefgh12345678', 'AKIAABCDEFGH1234', 'CANARY-SECRET-7f3a', 'hunter2!x',
    'checkout', 'payment', 'step-2', 'orders', '42', '4111111111111112', 'shoes',
  ];
  for (const seg of segments) expect(isSecretSegment(seg), seg).toBe(be.isSecretSegment(seg));
  for (const seg of segments) {
    const route = `/a/${encodeURIComponent(seg)}/b`;
    const sdk = screenKeyOf(route);
    // What the SDK sends is a fixed point of the backend normalizer, and secrets never survive either.
    expect(be.normalizeScreenKey(sdk), route).toBe(sdk);
    // The SDK sends exactly what the backend stores for the raw route (D51: `pin=1234` → `pin=:redacted`).
    expect(sdk, route).toBe(be.normalizeScreenKey(route));
    if (be.isSecretSegment(seg)) {
      expect(sdk, route).toMatch(/^\/a\/(?:[A-Za-z0-9_.-]+=)?:redacted\/b$/);
      expect(normalizeScreenName(`a/${seg}/b`), seg).toBe(sdk.slice(1));
    }
  }
  // N3: residual CSS forms (css-probe2) never carry the URL in the SDK output, and the backend keeps it clean.
  const css = [
    '.a{background:url(https://evil.example/j.png',
    '.a{background:url("https://evil.example/j2.png',
    '.a{background:src("https://evil.example/k.png")}',
    '.a{background:ur/**/l(https://evil.example/c.png)}',
    '.a{background:u\\0rl(https://evil.example/n.png)}',
    '@namespace svg url(https://evil.example/ns);',
  ];
  for (const c of css) {
    const out = sanitizeCss(c);
    expect(out, c).not.toMatch(/evil/i);
    const d = be.sanitizeDomData({ snapshot: { id: 1, tag: 'style', text: out } }, { redacted: 0, nodes: 0 }) as { snapshot: { text?: string } };
    expect(JSON.stringify(d), c).not.toMatch(/evil/i);
  }
});

test('shared privacy vectors: the SDK and the backend normalizer agree on every vector (D44, D45, D46)', async ({ browserName }) => {
  test.skip(browserName !== 'chromium', 'pure functions; one engine is enough');
  const be = await loadBackend();
  type V = { input: string; expected: string; routeMode?: RouteMode };
  const v = JSON.parse(readFileSync(files.vectors, 'utf8')) as Record<string, V[]>;
  const modes: (RouteMode | undefined)[] = [undefined, 'path', 'hash', 'native'];
  let n = 0;
  for (const x of [...v.secretNames!, ...v.secretRoutes!, ...v.keptNames!, ...v.routes!]) {
    const sdk = normalizeScreenKey(x.input, x.routeMode);
    expect(sdk, JSON.stringify(x.input)).toBe(be.normalizeScreenKey(x.input, undefined, x.routeMode));
    // What the SDK sends is stored unchanged whatever routeMode the event carries.
    for (const m of modes) expect(be.normalizeScreenKey(sdk, undefined, m), `${JSON.stringify(x.input)} ${m ?? ''}`).toBe(sdk);
    n++;
  }
  for (const x of v.elementKeys!) expect(normalizeElementKey(x.input), x.input).toBe(be.normalizeElementKey(x.input));
  // Property values: redacted whole, then cut at 256 without splitting a marker (D49, D53 c), on both sides.
  for (const x of v.propertyValues!) expect(scrubFreeText(x.input, undefined, 256), x.input).toBe(be.scrubText(x.input));
  const nums = (v as unknown as { numericPropertyValues?: { input: number }[] }).numericPropertyValues ?? [];
  if (be.scrubNumber) for (const x of nums) expect(cleanProps({ value: x.input }, new Set(), { scrubText: (t) => t, isSensitiveKey: () => false }).props.value, String(x.input)).toBe(be.scrubNumber(x.input));
  // D51 pairs and already-redacted markers: the same output on both sides.
  const counts = (v as unknown as { redactionCounts?: { surface: string; input: string }[] }).redactionCounts ?? [];
  for (const x of counts) {
    const [sdk, ref] = x.surface === 'elementKey' ? [normalizeElementKey(x.input), be.normalizeElementKey(x.input)] : x.surface === 'screenKey' ? [normalizeScreenKey(x.input), be.normalizeScreenKey(x.input)] : [scrubFreeText(x.input, undefined, 256), be.scrubText(x.input)];
    expect(sdk, `${x.surface} ${x.input}`).toBe(ref);
  }
  // D53 c (v5): the SDK gives each idempotence row's `expected`; the backend stores it unchanged and counts 0.
  const idem = (v as unknown as { idempotence?: { surface: string; input: string; expected: string }[] }).idempotence ?? [];
  for (const x of idem) {
    const sdk = x.surface === 'elementKey' ? normalizeElementKey(x.input) : x.surface === 'screenKey' ? normalizeScreenKey(x.input) : scrubFreeText(x.input, undefined, 256);
    expect(sdk, `${x.surface} ${x.input}`).toBe(x.expected);
    const c = { redacted: 0 };
    const again = x.surface === 'elementKey' ? be.normalizeElementKey(sdk) : x.surface === 'screenKey' ? be.normalizeScreenKey(sdk, c) : be.scrubText(sdk, c, 256);
    expect([again, c.redacted], `backend again ${x.surface} ${sdk}`).toEqual([sdk, 0]);
  }
  // D56 d (v6): labels as the backend stores them (null = dropped).
  for (const x of (v as unknown as { labels?: { input: string }[] }).labels ?? []) expect(safeLabel(x.input), x.input).toBe(be.safeLabel!(x.input));
  expect(n).toBeGreaterThan(100);
});

test('hash router: screen keys and routeMode on the wire pass the backend and store as sent (D46, F2/F5/F6)', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'one engine is enough for the wire contract');
  const be = await loadBackend();
  const server = be.experienceServerConfig({ EXPERIENCE_ANALYTICS_ENABLED: 'true', EXPERIENCE_RECORDING_ENABLED: 'true' });
  const settings = be.projectSettings(PROJECT);
  const backend: Backend = newBackend();
  backend.config = { enabled: true, sampleRate: 1, configTtlSeconds: 300, experience: be.sdkExperienceConfig(server, PROJECT) };
  await routes(context, backend);
  await boot(page, `${ORIGIN}/app#/orders/42?tab=1`);
  await waitActive(page);
  // Two elements without a semantic id: structural fallback keys `button:<8 hex>`, kept whole by the backend (EA-10h).
  await page.evaluate(() => {
    const main = document.querySelector('main')!;
    for (const t of ['A', 'B']) {
      const b = document.createElement('button');
      b.className = `fb${t}`;
      b.textContent = t;
      main.prepend(b);
    }
  });
  await page.click('.fbA');
  await page.click('.fbB');
  await page.evaluate(async () => {
    const step = () => new Promise((r) => setTimeout(r, 120));
    location.hash = '#/cart';
    await step();
    location.hash = '#!/checkout/payment';
    await step();
    location.hash = '#/pay/4111-1111-1111-1111';
    await step();
    location.hash = '#/ar/%D8%B5%D9%81%D8%AD%D8%A9%20%D8%A7%D9%84%D8%AF%D9%81%D8%B9';
    await step();
    location.hash = '#section-2'; // not a route: stays on the visit of the plain path
    await step();
    const x = window.EA.experience;
    x.setScreenName('Order #A12 Summary');
    x.setScreenName('Sign in with Google');
    x.setScreenName('Card 4111 1111 1111 1111');
  });
  await page.waitForTimeout(300);
  await flush(page);

  const rejections: string[] = [];
  const stored: { sent: string; mode: string; kept: string }[] = [];
  for (const b of backend.batches) {
    const counter = { redacted: 0 };
    be.parseBatch(b.body, settings, counter);
    b.body.events.forEach((e: Record<string, any>, i: number) => {
      try {
        const row = be.parseEvent(e, i, settings, counter, b.body.routeMode ?? null);
        if (e.screenKey) stored.push({ sent: e.screenKey, mode: e.routeMode, kept: String(row.screenKey) });
        if (e.element?.key) stored.push({ sent: e.element.key, mode: 'element', kept: String(row.elementKey) });
        if (e.type === 'nav.change') expect([row.props as Record<string, unknown>]).toEqual([expect.objectContaining({ from: e.props.from, to: e.props.to })]);
      } catch (err) {
        rejections.push(`${String(e.type)}: ${(err as Error).message}`);
      }
    });
  }
  expect(rejections).toEqual([]);
  expect(stored.filter((s) => s.sent !== s.kept), 'the backend stores every key as the SDK sent it').toEqual([]);
  const fallbacks = new Set(events(backend).filter((e) => e.type === 'ui.tap' && /^button:[0-9a-f]{8}$/.test(e.element.key)).map((e) => e.element.key));
  expect(fallbacks.size, 'two distinct fallback keys, stored as sent').toBe(2);
  const views = events(backend).filter((e) => e.type === 'screen.view');
  expect(views.map((e) => [e.screenKey, e.routeMode])).toEqual([
    ['/orders/:id', 'hash'],
    ['/cart', 'hash'],
    ['/checkout/payment', 'hash'],
    ['/pay/:redacted', 'hash'],
    ['/ar/صفحة الدفع', 'hash'],
    ['/app', 'path'],
    ['Order #A12 Summary', 'path'],
    ['Sign in with Google', 'path'],
    [':redacted', 'path'],
  ]);
  // Long canaries on the raw wire; short ones without the random ids, which can contain `4111` by chance (QA EA-25 P3-1).
  const raw = backend.attempts.join('\n');
  for (const canary of CANARIES) expect(raw, canary).not.toContain(canary);
  const wire = wireScan(backend.attempts);
  for (const canary of ['4111', 'Sign-in', '%D8%B5']) expect(wire.text, canary).not.toContain(canary);
  expect(wire.cards).toEqual([]);
});

test('D53 element keys on the wire: secret colon pairs and custom-element fallbacks pass the backend and store as sent (QA EA-25 P2-1)', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'one engine is enough for the wire contract');
  const be = await loadBackend();
  const server = be.experienceServerConfig({ EXPERIENCE_ANALYTICS_ENABLED: 'true', EXPERIENCE_RECORDING_ENABLED: 'true' });
  const settings = be.projectSettings(PROJECT);
  const backend: Backend = newBackend();
  backend.config = { enabled: true, sampleRate: 1, configTtlSeconds: 300, experience: be.sdkExperienceConfig(server, PROJECT) };
  await routes(context, backend);
  await boot(page, `${ORIGIN}/shop/checkout`);
  await waitActive(page);
  await page.evaluate(() => {
    const main = document.querySelector('main')!;
    main.insertAdjacentHTML(
      'afterbegin',
      `<button data-testid="password:hunter2x">c1</button><button data-testid="api_key:live123zz">c2</button><button id="token:Zq9secretQ">c3</button>
       <button data-testid="user[password]=Zq9secretQ">c4</button><button data-testid="checkout:pay">c5</button><x-pay-widget role="button">c6</x-pay-widget>`,
    );
  });
  for (const n of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']) await page.getByText(n, { exact: true }).click();
  await page.waitForTimeout(300);
  await flush(page);
  const taps: Record<string, any>[] = [];
  const stored: string[] = [];
  for (const b of backend.batches) {
    const counter = { redacted: 0 };
    be.parseBatch(b.body, settings, counter);
    b.body.events.forEach((e: Record<string, any>, i: number) => {
      if (e.type !== 'ui.tap') return;
      taps.push(e);
      stored.push(String(be.parseEvent(e, i, settings, counter, b.body.routeMode ?? null).elementKey));
    });
  }
  const keys = taps.map((t) => t.element.key);
  // `[` and `=` are not allowed in attribute keys (element.ts SAFE_VALUE): the bracket spelling falls back to the structural key.
  expect(keys.slice(0, 5)).toEqual(['testid:password::redacted', 'testid:api_key::redacted', '#token::redacted', expect.stringMatching(/^button:[0-9a-f]{8}$/), 'testid:checkout:pay']);
  // D53 b: a custom element is keyed with an allow-listed tag; element.tag keeps the real one.
  expect(keys[5]).toMatch(/^div\[button\]:[0-9a-f]{8}$/);
  expect(taps[5]!.element.tag).toBe('x-pay-widget');
  expect(stored, 'the backend stores every element key as sent').toEqual(keys);
  const raw = backend.attempts.join('\n');
  for (const secret of ['hunter2x', 'live123zz', 'Zq9secretQ']) expect(raw, secret).not.toContain(secret);
});

test('D54 / QA EA-29 P3-A: app redactKeys reach element keys on the wire; the backend stores them as sent', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'one engine is enough for the wire contract');
  const be = await loadBackend();
  const server = be.experienceServerConfig({ EXPERIENCE_ANALYTICS_ENABLED: 'true', EXPERIENCE_RECORDING_ENABLED: 'true' });
  const settings = be.projectSettings(PROJECT);
  const backend: Backend = newBackend();
  backend.config = { enabled: true, sampleRate: 1, configTtlSeconds: 300, experience: be.sdkExperienceConfig(server, PROJECT) };
  await routes(context, backend);
  await page.goto(`${ORIGIN}/shop/checkout`);
  await page.evaluate(
    async ({ BACKEND, INGEST }) => {
      await window.BC.BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', release: 'shop@1.0.0', backend: { url: BACKEND, ingestKey: INGEST }, consoleBreadcrumbs: false, redactKeys: ['favcolor'] });
      window.EA.experience.setConsent({ analytics: true, recording: true });
      await window.EA.experience.start({ recording: { enabled: true } });
    },
    { BACKEND, INGEST },
  );
  await waitActive(page);
  await page.evaluate(() => {
    document.querySelector('main')!.insertAdjacentHTML(
      'afterbegin',
      `<button data-testid="favcolor:Qzkblue">f1</button><button data-testid="favcolor::Qzkcyan">f2</button><button data-testid="FAV_COLOR:-Qzkteal">f3</button>
       <button data-testid="favcolor:/Qzkpink">f4</button><button id="user.favcolor:Qzkgold">f5</button><button data-testid="color:blue">f6</button>`,
    );
  });
  for (const n of ['f1', 'f2', 'f3', 'f4', 'f5', 'f6']) await page.getByText(n, { exact: true }).click();
  await page.waitForTimeout(300);
  await flush(page);
  const keys: string[] = [];
  const stored: string[] = [];
  for (const b of backend.batches) {
    const counter = { redacted: 0 };
    be.parseBatch(b.body, settings, counter);
    b.body.events.forEach((e: Record<string, any>, i: number) => {
      if (e.type !== 'ui.tap') return;
      keys.push(e.element.key);
      stored.push(String(be.parseEvent(e, i, settings, counter, b.body.routeMode ?? null).elementKey));
    });
  }
  expect(keys).toEqual(['testid:favcolor::redacted', 'testid:favcolor:::redacted', 'testid:FAV_COLOR::redacted', 'testid:favcolor:/:redacted', '#user.favcolor::redacted', 'testid:color:blue']);
  expect(stored, 'the backend stores every element key as sent').toEqual(keys);
  const raw = backend.attempts.join('\n');
  for (const secret of ['Qzkblue', 'Qzkcyan', 'Qzkteal', 'Qzkpink', 'Qzkgold']) expect(raw, secret).not.toContain(secret);
});
