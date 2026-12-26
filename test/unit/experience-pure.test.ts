import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Redactor } from '../../packages/web/src/core/redaction.js';
import { effectiveConfig, parseRemoteExperience } from '../../packages/web/src/experience/config.js';
import { GestureClassifier } from '../../packages/web/src/experience/gestures.js';
import { attributionOf, cleanProps, layoutRevOf, normalizeScreenName, screenKeyOf } from '../../packages/web/src/experience/normalize.js';
import { evictions, MemoryEaStore, type QueueRecord } from '../../packages/web/src/experience/store.js';
import { classify, type EaSendResult, type EaTransport } from '../../packages/web/src/experience/transport.js';
import { EaUploader, withSentAt } from '../../packages/web/src/experience/uploader.js';
import { sha256Js } from '../../packages/web/src/experience-recording/sha256.js';
import { decodeCssEscapes, maskText, sanitizeCss } from '../../packages/web/src/experience-recording/serialize.js';
import { parseRemoteConfig } from '../../packages/web/src/remote-config.js';
import { createHash } from 'node:crypto';

const CANARY = 'CANARY-SECRET-7f3a';

describe('experience: route normalization (R1-CAP-03)', () => {
  it('drops query and fragment and replaces dynamic ids', () => {
    assert.equal(screenKeyOf('/orders/8f3a91c2-4b1e-4c5d-9a77-0123456789ab/items/42?token=abc#x'), '/orders/:id/items/:id');
    assert.equal(screenKeyOf('https://shop.example/product/1234567?utm_source=x'), '/product/:id');
    assert.equal(screenKeyOf('/u/jane.doe@example.com/settings'), '/u/:redacted/settings', 'emails are secrets, not ids (D40)');
    assert.equal(screenKeyOf('/orders/ord_8f3a91/receipt'), '/orders/ord_8f3a91/receipt', 'short mixed names are not ids (backend isIdLike, D46 vectors)');
    assert.equal(screenKeyOf('/session/eyJhbGciOiJIUzI1NiJ9abcdefghijklmnop'), '/session/eyJhbGciOiJIUzI1NiJ9abcdefghijklmnop', 'fewer than 3 digits: not opaque, same as the backend');
    assert.equal(screenKeyOf('/session/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123'), '/session/:redacted', 'a JWT is a secret');
    assert.equal(screenKeyOf(`/checkout/payment?token=${CANARY}`), '/checkout/payment');
    assert.equal(screenKeyOf('/'), '/');
    assert.equal(screenKeyOf('/category/shoes'), '/category/shoes', 'words stay');
  });

  it('route and screen secrets become :redacted, as on the backend (D40)', () => {
    const secret = [
      '4111-1111-1111-1111',
      '4111 1111 1111 1111',
      '4111111111111111',
      '378282246310005',
      'otp-482913',
      'pin=1234',
      'hunter2-Pa55word!',
      'my-password-reset',
      'jane@example.com',
      '+44 20 7946 0958',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc',
      'sk_live_abcdef123456',
      'ghp_abcdefgh12345678',
      'CANARY-SECRET-7f3a',
      'hunter2!x',
    ];
    for (const seg of secret) {
      // D51: a secret `name=value` keeps its name and loses its value.
      const want = seg === 'pin=1234' ? 'pin=:redacted' : ':redacted';
      assert.equal(screenKeyOf(`/a/${encodeURIComponent(seg)}/b`), `/a/${want}/b`, seg);
      assert.equal(normalizeScreenName(`a/${seg}/b`), `a/${want}/b`, seg);
    }
    // Ids and words keep their meaning: a long number failing Luhn is an id, words stay.
    assert.equal(screenKeyOf('/orders/4111111111111112'), '/orders/:id');
    assert.equal(screenKeyOf('/help/step-2/sign-in'), '/help/step-2/sign-in');
    assert.equal(screenKeyOf('/app/#/pay/4111-1111-1111-1111'), '/pay/:redacted');
  });

  it('hash-router routes: the fragment route is the key (D46); plain fragments go', () => {
    assert.equal(screenKeyOf('/app/#/orders/98765?x=1'), '/orders/:id');
    assert.equal(screenKeyOf('/app/#!/cart'), '/cart');
    assert.equal(screenKeyOf('/docs#section-2'), '/docs');
  });

  it('app screen names go through the same id normalizer and stay ≤ 200 chars', () => {
    assert.equal(normalizeScreenName('checkout/payment'), 'checkout/payment');
    assert.equal(normalizeScreenName('order/12345/review'), 'order/:id/review');
    assert.equal(normalizeScreenName('  '), null);
    assert.equal(normalizeScreenName('checkout/'.repeat(60))!.length, 200);
    assert.equal(normalizeScreenName('x'.repeat(500)), 'x'.repeat(200), 'a long word without digits is not an id (backend isIdLike); cut at 200');
    assert.equal(normalizeScreenName('Xk9fQ2LpZ7wR4tY1'), ':id', 'an opaque token is an id');
  });
});

describe('experience: typed properties (R1-CAP-01, contract §3.5)', () => {
  const r = new Redactor();
  it('keeps allowlisted typed values, drops the rest and never throws', () => {
    const { props, dropped } = cleanProps(
      { plan: 'pro', step: 2, value: 19.99, currency: 'EUR', ok: true, nothing: null, nested: { a: 1 } as never, arr: [1] as never, nan: Number.NaN, note: CANARY, 'bad key': 1, password: 'hunter2' },
      new Set(['plan', 'ok', 'nothing', 'nested', 'arr', 'nan', 'bad key', 'password']),
      r,
    );
    assert.deepEqual(props, { plan: 'pro', step: 2, value: 19.99, currency: 'EUR', ok: true, nothing: null });
    assert.deepEqual(dropped.sort(), ['arr', 'bad key', 'nan', 'nested', 'note', 'password'].sort());
    assert.ok(!JSON.stringify(props).includes(CANARY));
  });

  it('cuts strings to 256, scrubs card numbers and credentials, ≤ 50 keys', () => {
    const allow = new Set(Array.from({ length: 60 }, (_, i) => `k${i}`).concat(['card', 'long', 'q']));
    const input: Record<string, unknown> = { card: 'paid with 4111 1111 1111 1111', long: 'x'.repeat(1000), q: 'https://x.test/?token=abc123secretvalue' };
    for (let i = 0; i < 60; i++) input[`k${i}`] = i;
    const { props } = cleanProps(input, allow, r);
    assert.equal(Object.keys(props).length, 50);
    assert.ok(!String(props.card).includes('4111 1111 1111 1111'), String(props.card));
    assert.equal(String(props.long).length, 256);
    assert.ok(!String(props.q).includes('abc123secretvalue'), String(props.q));
  });

  it('allowlisted values go through the backend free-text rules on the device (QA P3-3)', () => {
    const { props } = cleanProps({ plan: `pro ${CANARY}`, note: 'mail jane@example.com', code: 'your OTP is 482913', key: 'api_token_abc123', ok: 'summer-sale-2026' }, new Set(['plan', 'note', 'code', 'key', 'ok']), r);
    const all = JSON.stringify(props);
    for (const c of [CANARY, 'jane@example.com', '482913', 'api_token_abc123']) assert.ok(!all.includes(c), `${c} in ${all}`);
    assert.equal(props.ok, 'summer-sale-2026', 'ordinary values are kept');
    assert.equal(props.plan, 'pro [REDACTED]');
  });

  it('non-objects are rejected as a whole', () => {
    assert.deepEqual(cleanProps('x', new Set(), r).props, {});
    assert.deepEqual(cleanProps(undefined, new Set(), r), { props: {}, dropped: [] });
  });
});

describe('experience: attribution and layout', () => {
  it('only allowlisted utm keys and the referrer host', () => {
    const a = attributionOf(`https://shop.test/?utm_source=news&utm_medium=mail&gclid=abc&token=${CANARY}`, 'https://ref.example/path?q=1', ['utm_source', 'utm_medium', 'referrer_host'], (s) => s);
    assert.deepEqual(a, { utm_source: 'news', utm_medium: 'mail', referrer_host: 'ref.example' });
    assert.equal(attributionOf('https://shop.test/', 'https://shop.test/a', ['referrer_host'], (s) => s), undefined, 'same-site referrer is not attribution');
  });
  it('layoutRev buckets width and records direction and orientation', () => {
    assert.equal(layoutRevOf('v2', 'rtl', 390, 844), 'v2:rtl:portrait:<480');
    assert.equal(layoutRevOf('', 'ltr', 1440, 900), ':ltr:landscape:>=1440');
  });
});

describe('experience: logical gestures (contract §4)', () => {
  const p = (id: number, x: number, y: number, t: number, kind = 'mouse') => ({ id, x, y, t, kind });
  it('a click is a tap; a mouse drag is nothing', () => {
    const g = new GestureClassifier();
    g.down(p(1, 100, 100, 0));
    assert.deepEqual(g.up(p(1, 103, 101, 120)).map((x) => x.type), ['tap']);
    g.down(p(1, 100, 100, 1000));
    g.move(p(1, 160, 100, 1100));
    assert.deepEqual(g.up(p(1, 160, 100, 1200)), [], 'drag (text selection, slider) is not a tap');
    g.down(p(1, 100, 100, 2000));
    g.move(p(1, 140, 100, 2050));
    assert.deepEqual(g.up(p(1, 100, 100, 2100)), [], 'moving away and back is still a drag');
  });
  it('double tap is emitted in addition to the second tap; a third tap starts over', () => {
    const g = new GestureClassifier();
    g.down(p(1, 50, 50, 0));
    assert.deepEqual(g.up(p(1, 50, 50, 60)).map((x) => x.type), ['tap']);
    g.down(p(1, 52, 51, 200));
    assert.deepEqual(g.up(p(1, 52, 51, 250)).map((x) => x.type), ['tap', 'double_tap']);
    g.down(p(1, 52, 51, 380));
    assert.deepEqual(g.up(p(1, 52, 51, 420)).map((x) => x.type), ['tap']);
  });
  it('rage burst: four fast clicks are four taps with their own times', () => {
    const g = new GestureClassifier();
    const taps = [0, 150, 300, 450].flatMap((t) => {
      g.down(p(1, 10, 10, t));
      return g.up(p(1, 10, 10, t + 40)).filter((x) => x.type === 'tap');
    });
    assert.equal(taps.length, 4);
    assert.deepEqual(taps.map((x) => x.t), [40, 190, 340, 490]);
  });
  it('long press, touch swipe, cancel and multi-touch', () => {
    const g = new GestureClassifier();
    g.down(p(1, 10, 10, 0, 'touch'));
    const lp = g.up(p(1, 12, 10, 700, 'touch'));
    assert.equal(lp[0]!.type, 'long_press');
    assert.equal((lp[0] as { durationMs: number }).durationMs, 700);
    g.down(p(2, 300, 200, 1000, 'touch'));
    g.move(p(2, 200, 205, 1100, 'touch'));
    const sw = g.up(p(2, 100, 210, 1200, 'touch'));
    assert.equal(sw[0]!.type, 'swipe');
    assert.equal((sw[0] as { direction: string }).direction, 'left');
    g.down(p(3, 10, 10, 2000, 'touch'));
    g.cancel(3);
    assert.deepEqual(g.up(p(3, 10, 10, 2050, 'touch')), []);
    g.down(p(4, 10, 10, 3000, 'touch'));
    g.down(p(5, 200, 200, 3010, 'touch'));
    assert.deepEqual([...g.up(p(4, 10, 10, 3050, 'touch')), ...g.up(p(5, 200, 200, 3060, 'touch'))], [], 'pinch is not a tap');
  });
});

describe('experience: remote config narrowing (contract §9)', () => {
  it('missing, non-object or disabled block means off; older SDK config is untouched', () => {
    assert.equal(parseRemoteExperience(null), null);
    assert.equal('experience' in parseRemoteConfig({ enabled: true }), false, 'configs without the block parse exactly as before');
    assert.equal(parseRemoteConfig({ experience: 'yes' }).experience, undefined, 'a malformed block never breaks the core config');
    assert.deepEqual(parseRemoteConfig({ experience: { enabled: true } }).experience, { enabled: true });
    assert.equal(parseRemoteExperience({})!.enabled, false);
  });
  it('defaults are strict and bad values fall back', () => {
    const r = parseRemoteExperience({ enabled: true, analytics: { sampleRate: 7, sessionTimeoutSeconds: 5 }, recording: { enabled: true, sampleRate: -1, rules: [{ id: 'r1', action: 'record', when: { error: true } }, { bad: 1 }] }, attributionAllowlist: ['utm_source', 'gclid'] })!;
    assert.equal(r.analytics.sampleRate, 1);
    assert.equal(r.analytics.sessionTimeoutSeconds, 60);
    assert.equal(r.recording.sampleRate, 0);
    assert.equal(r.recording.maskAllText, true);
    assert.equal(r.capture.elementText, false);
    assert.equal(r.analytics.autocapture.inputs, false);
    assert.deepEqual(r.recording.rules.map((x) => x.id), ['r1']);
    assert.deepEqual(r.attributionAllowlist, ['utm_source'], 'the SDK never sends attribution keys outside its own allowlist');
  });
  it('rules with conditions the SDK cannot evaluate, or none, are dropped (never widened to every session)', () => {
    const r = parseRemoteExperience({
      enabled: true,
      recording: {
        enabled: true,
        rules: [
          { id: 'f', action: 'record', sampleRate: 1, when: { friction: 'rage_click' } },
          { id: 'mix', action: 'record', when: { screenKey: '/checkout', friction: 'dead_click' } },
          { id: 'empty', action: 'record', when: {} },
          { id: 'badval', action: 'record', when: { error: 'yes' } },
          { id: 'ok', action: 'record', sampleRate: 0.5, when: { screenKey: '/checkout' } },
        ],
      },
    })!;
    assert.deepEqual(r.recording.rules.map((x) => x.id), ['ok']);
  });
  it('dead-click thresholds: backend defaults, project values, clamped (QA P2-2)', () => {
    assert.deepEqual(parseRemoteExperience({ enabled: true })!.friction, { responseMs: 1000, slowMs: 3000 });
    assert.deepEqual(parseRemoteExperience({ enabled: true, friction: { deadClick: { responseMs: 1500, slowMs: 6000 } } })!.friction, { responseMs: 1500, slowMs: 6000 });
    assert.deepEqual(parseRemoteExperience({ enabled: true, friction: { deadClick: { responseMs: 5, slowMs: 99_999 } } })!.friction, { responseMs: 100, slowMs: 30_000 });
    assert.equal(parseRemoteExperience({ enabled: true, friction: { deadClick: { responseMs: 2000, slowMs: 1000 } } })!.friction.slowMs, 2100, 'slow stays above response');
    // Per-platform thresholds: web overrides apply per field; mobile overrides (tap rules) are ignored.
    const platforms = {
      enabled: true,
      friction: {
        deadClick: { responseMs: 1200, slowMs: 4000 },
        deadTap: { responseMs: 700, slowMs: 2000 },
        platforms: { android: { deadTap: { responseMs: 300, slowMs: 900 } }, ios: { freeze: { minMs: 400 } }, web: { deadClick: { slowMs: 5000 } } },
      },
    };
    assert.deepEqual(parseRemoteExperience(platforms)!.friction, { responseMs: 1200, slowMs: 5000 });
    assert.deepEqual(parseRemoteExperience({ ...platforms, friction: { ...platforms.friction, platforms: { android: { deadTap: { slowMs: 900 } } } } })!.friction, { responseMs: 1200, slowMs: 4000 });
    assert.deepEqual(parseRemoteExperience({ enabled: true, friction: { platforms: { web: 'x' } } })!.friction, { responseMs: 1000, slowMs: 3000 }, 'malformed override ignored');
  });
  it('backend projection fields: identity off by default, block selectors mask, budgets and max duration', () => {
    const d = parseRemoteExperience({ enabled: true })!;
    assert.equal(d.identity.enabled, false);
    assert.equal(d.budgets.offlineQueueBytes, 5 * 1024 * 1024);
    assert.equal(d.recording.maxDurationMinutes, 60);
    const r = parseRemoteExperience({ enabled: true, identity: { enabled: true }, budgets: { offlineQueueMb: 2, maxUploadBytesPerDevicePerDay: 1000 }, recording: { maskSelectors: ['.a'], blockSelectors: ['.b'], maxDurationMinutes: 5 } })!;
    assert.equal(r.identity.enabled, true);
    assert.deepEqual(r.recording.maskSelectors, ['.a', '.b']);
    assert.equal(r.budgets.offlineQueueBytes, 2 * 1024 * 1024);
    assert.equal(r.budgets.maxUploadBytesPerDevicePerDay, 1000);
    assert.equal(r.recording.maxDurationMinutes, 5);
  });
  it('the app can only narrow: switches AND, rates min, allowlist intersection', () => {
    const remote = parseRemoteExperience({ enabled: true, analytics: { sampleRate: 0.5 }, recording: { enabled: true, sampleRate: 0.2 }, propertyAllowlist: ['plan', 'step'], capture: { elementText: true } })!;
    const none = effectiveConfig(remote, {});
    assert.equal(none.recordingAllowed, false, 'recording needs the app opt-in');
    assert.equal(none.elementText, false, 'element text needs the app opt-in');
    const app = effectiveConfig(remote, { analytics: { sampleRate: 1, autocapture: { scroll: false } }, recording: { enabled: true, sampleRate: 0.1 }, propertyAllowlist: ['plan', 'extra'], captureElementText: true });
    assert.equal(app.analyticsRate, 0.5);
    assert.equal(app.recordingRate, 0.1);
    assert.equal(app.autocapture.scroll, false);
    assert.deepEqual([...app.propertyAllowlist], ['plan']);
    assert.equal(app.elementText, true);
  });
});

describe('experience: queue bounds and uploader (offline, retry, backoff)', () => {
  const rec = (n: number, at: number, size = 10): QueueRecord => ({ id: `${String(at).padStart(15, '0')}_batch_${n}`, kind: 'batch', createdAt: at, sessionId: 's', size, body: new TextEncoder().encode(`{"schema":1,"sentAt":0,"n":${n}}`) });

  it('evicts expired records first, then the oldest beyond count/bytes', () => {
    const limits = { maxCount: 2, maxBytes: 25, maxAgeMs: 1000 };
    assert.deepEqual(evictions([rec(1, 0), rec(2, 1500), rec(3, 1600), rec(4, 1700)], limits, 1800), [rec(1, 0).id, rec(2, 1500).id]);
    assert.deepEqual(evictions([rec(1, 100, 20), rec(2, 200, 20)], limits, 300), [rec(1, 100).id]);
  });

  it('upload lease (insecure origins): one owner at a time, expires, only the owner releases', async () => {
    const st = new MemoryEaStore();
    assert.equal(await st.tryLease('q', 'A', 10_000, 1000), true);
    assert.equal(await st.tryLease('q', 'B', 10_000, 2000), false, 'held by A');
    assert.equal(await st.tryLease('q', 'A', 10_000, 9000), true, 'A renews');
    assert.equal(await st.tryLease('q', 'B', 10_000, 18_000), false, 'renewal extended it');
    await st.releaseLease('q', 'B');
    assert.equal(await st.tryLease('q', 'B', 10_000, 18_500), false, 'B cannot release A');
    assert.equal(await st.tryLease('q', 'B', 10_000, 19_001), true, 'a lease that is not renewed lapses');
    await st.releaseLease('q', 'B');
    assert.equal(await st.tryLease('q', 'A', 10_000, 19_002), true);
  });
  it('writes sentAt at send time only', () => {
    assert.equal(withSentAt(new TextEncoder().encode('{"schema":1,"sentAt":0,"x":"\\"sentAt\\":0"}'), 1234), '{"schema":1,"sentAt":1234,"x":"\\"sentAt\\":0"}');
  });

  class Fake implements EaTransport {
    results: EaSendResult[] = [];
    sent: string[] = [];
    async sendBatch(json: string) {
      this.sent.push(json);
      return this.results.shift() ?? { status: 'ok' as const, json: {} };
    }
    async sendChunk() {
      return { status: 'ok' as const, json: {} };
    }
  }

  it('retryable failures back off exponentially with ±20 % jitter and honour Retry-After; success resets', async () => {
    const store = new MemoryEaStore();
    await store.put(rec(1, 0), { maxCount: 10, maxBytes: 1e6, maxAgeMs: 1e9 }, 0);
    const t = new Fake();
    let now = 0;
    const results: string[] = [];
    const up = new EaUploader({ store, transport: t, now: () => now, random: () => 1, allowed: () => true, onResult: (_k, _r, res) => results.push(res.status) });
    t.results = [{ status: 'retry', code: 'HTTP 503' }];
    await up.flush('batch');
    assert.equal(up.backoffMs('batch'), 2400, 'first retry: 2 s +20 %');
    t.results = [{ status: 'retry', code: 'HTTP 503' }];
    await up.flush('batch', { force: true });
    assert.equal(up.backoffMs('batch'), 4800);
    t.results = [{ status: 'retry', code: 'HTTP 429', retryAfterMs: 60_000 }];
    await up.flush('batch', { force: true });
    assert.equal(up.backoffMs('batch'), 60_000, 'Retry-After wins when longer');
    await up.flush('batch');
    assert.equal(t.sent.length, 3, 'nothing is sent while backing off');
    now = 61_000;
    await up.flush('batch');
    assert.deepEqual(results, ['ok']);
    assert.equal((await store.list('batch')).length, 0);
    assert.equal(up.failureCount('batch'), 0);
    assert.equal(t.sent.length, 4);
    assert.ok(t.sent.every((s) => s.includes('"n":1')), 'the same batch (same event ids) is retried');
    up.dispose();
  });

  it('a retried batch carries the time of each attempt in sentAt, never the first one (QA P3-5)', async () => {
    const store = new MemoryEaStore();
    await store.put(rec(1, 0), { maxCount: 10, maxBytes: 1e6, maxAgeMs: 1e9 }, 0);
    const t = new Fake();
    let now = 1_000;
    const up = new EaUploader({ store, transport: t, now: () => now, random: () => 0.5, allowed: () => true, onResult: () => {} });
    t.results = [{ status: 'retry', code: 'HTTP 503' }, { status: 'retry', code: 'offline' }];
    await up.flush('batch');
    now = 600_000; // ten minutes offline
    await up.flush('batch');
    now = 900_000;
    await up.flush('batch');
    assert.deepEqual(t.sent.map((x) => (JSON.parse(x) as { sentAt: number }).sentAt), [1_000, 600_000, 900_000]);
    up.dispose();
  });

  it('final rejections are deleted; 403 and 404 are reported and the record kept for the caller', async () => {
    const store = new MemoryEaStore();
    const limits = { maxCount: 10, maxBytes: 1e6, maxAgeMs: 1e9 };
    await store.put(rec(1, 1), limits, 1);
    await store.put(rec(2, 2), limits, 2);
    const t = new Fake();
    const seen: string[] = [];
    const up = new EaUploader({ store, transport: t, allowed: () => true, onResult: (_k, r, res) => seen.push(`${r.id.slice(-1)}:${res.status}`) });
    t.results = [{ status: 'rejected', code: 'HTTP 400' }, { status: 'disabled', code: 'capture_disabled' }];
    await up.flush('batch');
    assert.deepEqual(seen, ['1:rejected', '2:disabled']);
    assert.deepEqual((await store.list('batch')).map((r) => r.id.slice(-1)), ['2']);
    up.dispose();
  });

  it('a concurrent flush waits for new records beyond the active snapshot', async () => {
    const store = new MemoryEaStore();
    const limits = { maxCount: 10, maxBytes: 1e6, maxAgeMs: 1e9 };
    await store.put(rec(1, 1), limits, 1);
    let started!: () => void;
    let release!: () => void;
    const sending = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const transport = new Fake();
    const send = transport.sendBatch.bind(transport);
    transport.sendBatch = async json => { started(); await gate; return send(json); };
    const up = new EaUploader({ store, transport, allowed: () => true, onResult: () => {} });
    const first = up.flush('batch');
    await sending;
    await store.put(rec(2, 2), limits, 2);
    const second = up.flush('batch');
    assert.equal(up.flush('batch'), second);
    release();
    await Promise.all([first, second]);
    assert.equal(transport.sent.length, 2);
    assert.deepEqual(await store.list('batch'), []);
    up.dispose();
  });

  it('abort cancels in flight: the result of a purged request is ignored', async () => {
    const store = new MemoryEaStore();
    await store.put(rec(1, 1), { maxCount: 10, maxBytes: 1e6, maxAgeMs: 1e9 }, 1);
    let release!: () => void;
    let aborted = false;
    const t: EaTransport = {
      sendBatch: (_j, o) =>
        new Promise((resolve) => {
          o.signal?.addEventListener('abort', () => (aborted = true));
          release = () => resolve({ status: 'ok', json: {} });
        }),
      sendChunk: async () => ({ status: 'ok', json: {} }),
    };
    const seen: string[] = [];
    const up = new EaUploader({ store, transport: t, allowed: () => true, onResult: (_k, _r, res) => seen.push(res.status) });
    const p = up.flush('batch');
    await new Promise((r) => setTimeout(r, 5));
    up.abort();
    await store.purge();
    release();
    await p;
    assert.equal(aborted, true, 'the fetch was aborted');
    assert.deepEqual(seen, [], 'no result callback after abort');
    up.dispose();
  });

  it('classifies HTTP answers per contract §2', async () => {
    const res = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
    assert.equal((await classify(res(200, { accepted: 1 }))).status, 'ok');
    assert.equal((await classify(res(403, { code: 'capture_disabled' }))).status, 'disabled');
    assert.equal((await classify(res(404, {}))).status, 'unsupported');
    assert.equal((await classify(res(413, {}))).status, 'rejected');
    assert.deepEqual(await classify(res(507, {})), { status: 'rejected', code: 'quota_exceeded' });
    assert.deepEqual(await classify(res(429, {}, { 'retry-after': '7' })), { status: 'retry', code: 'HTTP 429', retryAfterMs: 7000 });
    // Backend EA-10: a chunk ahead of its session's first batch is retried; other content for a stored index is final.
    assert.deepEqual(await classify(res(409, { code: 'conflict', reason: 'session_unknown' })), { status: 'retry', code: 'session_unknown', retryAfterMs: 30_000 });
    assert.deepEqual(await classify(res(409, { code: 'conflict', reason: 'session_unknown' }, { 'retry-after': '5' })), { status: 'retry', code: 'session_unknown', retryAfterMs: 5000 });
    assert.equal((await classify(res(409, { code: 'conflict', reason: 'chunk_conflict' }))).status, 'rejected');
    assert.equal((await classify(res(422, { code: 'validation_failed' }))).status, 'rejected');
  });
});

describe('experience-recording: helpers', () => {
  it('sha256Js matches node:crypto (plain-HTTP pages have no WebCrypto)', () => {
    for (const s of ['', 'abc', 'x'.repeat(1000), '{"snapshot":{"root":null}}']) {
      const b = new TextEncoder().encode(s);
      assert.equal(sha256Js(b), createHash('sha256').update(b).digest('hex'));
    }
  });
  it('masks text to same-length runs and strips URLs/imports/generated text from CSS', () => {
    assert.equal(maskText(`Hi ${CANARY}\n`), `** ${'*'.repeat(CANARY.length)}\n`);
    const css = sanitizeCss(`@import url("https://evil.test/a.css"); .a{background:url(https://x.test/i.png?token=${CANARY})} .b::after{content:"${CANARY}"} .c{behavior:url(x.htc)}`);
    assert.ok(!css.includes('evil.test') && !css.includes('x.test') && !css.includes(CANARY) && !css.includes('behavior'), css);
  });

  it('CSS escapes cannot hide URLs or imports (QA P2-4c, css-probe cases)', () => {
    const cases = {
      'image-set': '.a{background-image:image-set("https://evil.example/i.png" 1x)}',
      'escaped url': '.b{background:u\\72l(https://evil.example/e.png)}',
      'escaped url, space terminator': '.b{background:u\\72 l(https://evil.example/e.png)}',
      'escaped paren': '.b{background:url\\(https://evil.example/p.png)}',
      'escaped import': '@\\69mport "https://evil.example/x.css";',
      'six-digit escape': '@\\000069mport "https://evil.example/x6.css";',
      'line continuation': '.b{background:u\\\nrl(https://evil.example/n.png)}',
      'import string': '@import "https://evil.example/y.css";',
      'font src': '@font-face{font-family:f;src:url(https://evil.example/f.woff)}',
      'cursor url': '.c{cursor:url(https://evil.example/c.cur),auto}',
      'escaped expression': '.d{width:e\\78pression(alert(1))}',
    };
    for (const [name, css] of Object.entries(cases)) {
      const out = sanitizeCss(css);
      assert.ok(!/evil\.example/i.test(out) && !/expression\s*\(/i.test(out) && !/@import/i.test(out), `${name}: ${out}`);
    }
    // Escapes that hide nothing are left alone (escaped selectors keep matching).
    assert.equal(sanitizeCss('.\\31 23{color:red}'), '.\\31 23{color:red}');
    assert.equal(decodeCssEscapes('u\\72 l(\\28)'), 'url(()');
  });

  it('fails closed on residual CSS forms like the backend (QA N3, css-probe2 cases)', () => {
    const cases: Record<string, string> = {
      upper: '.a{background:URL(https://evil.example/a.png)}',
      spaced: '.a{background:url (  "https://evil.example/b.png" )}',
      comment: '.a{background:ur/**/l(https://evil.example/c.png)}',
      hex6: '.a{background:\\000075rl(https://evil.example/d.png)}',
      hexspace: '.a{background:\\75 rl(https://evil.example/e.png)}',
      webkitset: '.a{background:-webkit-image-set(url(https://evil.example/f.png) 1x)}',
      importurl: '@import url(https://evil.example/g.css);',
      importmedia: '@IMPORT "//evil.example/h.css" screen;',
      nslike: '@namespace svg url(https://evil.example/ns);',
      protocolrel: '.a{background:url(//evil.example/i.png)}',
      unterminated: '.a{background:url(https://evil.example/j.png',
      unterminatedQuoted: '.a{background:url("https://evil.example/j2.png',
      srcfn: '.a{background:src("https://evil.example/k.png")}',
      var: '.a{--u:url(https://evil.example/l.png);background:var(--u)}',
      escapedcolon: '.a{background:url(https\\3a //evil.example/m.png)}',
      nulls: '.a{background:u\\0rl(https://evil.example/n.png)}',
      newlineesc: '.a{background:u\\\nrl(https://evil.example/o.png)}',
      crossfade: '.a{background:cross-fade(url(https://evil.example/p.png), red)}',
      commentUrl: '.a{color:red} /* https://evil.example/q */',
    };
    for (const [name, css] of Object.entries(cases)) {
      const out = sanitizeCss(css);
      assert.ok(!/evil/i.test(out), `${name}: ${out}`);
    }
    assert.equal(sanitizeCss('.a{background:url(https://evil.example/j.png'), '.a{background:none');
    assert.equal(sanitizeCss('.a{background:ur/**/l(https://evil.example/c.png)}'), '', 'unfetchable residue still carries the URL: sheet dropped');
    assert.equal(sanitizeCss('.a{background:u\\0rl(https://evil.example/n.png)}'), '');
    // Layout CSS survives.
    assert.equal(sanitizeCss('.btn:hover{color:#fff;margin:0 auto}'), '.btn:hover{color:#fff;margin:0 auto}');
    assert.equal(sanitizeCss('.a{background:url(data:image/png;base64,AAAA) no-repeat}'), '.a{background:none no-repeat}');
  });
});
