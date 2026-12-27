import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { BACKEND, CANARIES, CANARY, INGEST, ORIGIN, boot, events, experienceConfig, flush, newBackend, ofType, routes, state, waitActive, wireScan, type Backend } from './experience-harness.js';

// EA-11: Experience Analytics web SDK in real browsers against an in-process fake backend
// (Playwright routes). Synthetic page and synthetic canaries only.

let backend: Backend;
test.beforeEach(async ({ context }) => {
  backend = newBackend();
  await routes(context, backend);
});

test('nothing leaves the browser without the analytics purpose; capsule capture is unchanged', async ({ page }) => {
  await boot(page, { consent: { analytics: false, recording: false } });
  await page.click('#pay');
  await page.mouse.wheel(0, 500);
  await flush(page);
  await page.waitForTimeout(600);
  expect((await state(page)).state).toBe('consent_required');
  expect(backend.log.filter((l) => l.path.startsWith('/v1/experience'))).toEqual([]);
  // The core SDK still runs as before.
  await page.evaluate(() => window.BC.BugCapsule.fail('checkout_total'));
  await expect.poll(() => backend.log.filter((l) => l.path === '/v1/capsules').length, { timeout: 10_000 }).toBe(1);
});

test('logical taps vs drags, double click, long press, rage raw signals and dead-click responses', async ({ page }) => {
  await boot(page);
  await waitActive(page);
  await page.click('#pay');
  // Mouse drag across text: never a tap.
  const p = await page.locator('#secret-text').boundingBox();
  await page.mouse.move(p!.x + 2, p!.y + 5);
  await page.mouse.down();
  await page.mouse.move(p!.x + 80, p!.y + 5, { steps: 5 });
  await page.mouse.up();
  await page.dblclick('#counter');
  const c = await page.locator('#dead').boundingBox();
  await page.mouse.move(c!.x + 10, c!.y + 10);
  await page.mouse.down();
  await page.waitForTimeout(700);
  await page.mouse.up();
  await page.waitForTimeout(400);
  for (let i = 0; i < 4; i++) await page.click('#dead', { delay: 10 });
  await page.waitForTimeout(3200); // response windows (3 s default) close
  await flush(page);

  const taps = ofType(backend, 'ui.tap');
  const keys = taps.map((t) => t.element.key);
  expect(keys[0]).toBe('bc:pay-button');
  expect(keys.filter((k) => k === '#counter')).toHaveLength(2);
  expect(keys.filter((k) => k === '#dead')).toHaveLength(4);
  expect(taps.some((t) => t.element.key.startsWith('p:') || t.element.key === '#secret-text')).toBe(false);
  // Rapid clicks pair up into double taps too (emitted in addition to the taps): 4 fast clicks = 2 pairs.
  expect(ofType(backend, 'ui.double_tap').map((e) => e.element.key)).toEqual(['#counter', '#dead', '#dead']);
  const counter = taps.find((t) => t.element.key === '#counter')!;
  expect(counter.element).toMatchObject({ repeatable: true, interactive: true });
  expect(counter.props).toEqual({ gesture: 'click', pointers: 1 });
  expect(taps.find((t) => t.element.key === 'bc:pay-button')!.element.repeatable).toBeUndefined();
  const lp = ofType(backend, 'ui.long_press');
  expect(lp).toHaveLength(1);
  expect(lp[0]!.element.key).toBe('#dead');
  expect(lp[0]!.props.durationMs).toBeGreaterThanOrEqual(500);
  // Rage raw signals: four taps on one element, each with its own t; consecutive gaps are short.
  const dead = taps.filter((t) => t.element.key === '#dead');
  const gaps = dead.slice(1).map((t, i) => t.t - dead[i]!.t);
  expect(gaps.every((g) => g >= 0 && g < 1000)).toBe(true);
  for (const t of taps) {
    expect(t.pos.x).toBeGreaterThanOrEqual(0);
    expect(t.pos.x).toBeLessThanOrEqual(1);
    expect(t.pos.relX).toBeGreaterThanOrEqual(0);
    expect(t.view.w).toBeGreaterThan(0);
    expect(t.element.label).toBeUndefined();
    expect(t.layoutRev).toMatch(/^:ltr:(portrait|landscape):/);
    expect(t.screenKey).toBe('/shop/checkout');
  }
  // Dead-click signal: the pay button changed the DOM, the dead button did not.
  const responses = ofType(backend, 'ui.response');
  const bySeq = new Map(events(backend).map((e) => [e.seq, e]));
  const payResp = responses.find((r) => bySeq.get(r.props.forSeq)?.element?.key === 'bc:pay-button');
  expect(payResp?.props.kind).toBe('dom');
  const deadResp = responses.filter((r) => bySeq.get(r.props.forSeq)?.element?.key === '#dead');
  expect(deadResp.length).toBeGreaterThan(0);
  expect(deadResp.every((r) => r.props.kind === 'none')).toBe(true);
});

test('SPA navigation: route normalization, visits, nav kinds and scroll depth', async ({ page }) => {
  await boot(page);
  await waitActive(page);
  await page.evaluate(() => history.pushState({}, '', '/orders/8f3a91c2-4b1e-4c5d-9a77-0123456789ab/items/42?token=CANARY-SECRET-7f3a#x'));
  await page.evaluate(() => window.scrollTo(0, 1500));
  await page.waitForTimeout(700);
  await page.evaluate(() => history.back());
  await page.waitForTimeout(200);
  await page.evaluate(() => (location.hash = '#/step/2'));
  await page.waitForTimeout(200);
  await page.evaluate(() => window.EA.experience.setScreenName('checkout/payment'));
  await flush(page);
  const views = ofType(backend, 'screen.view');
  // D46: a hash route is keyed by its fragment route; every event says how its key was produced.
  expect(views.map((v) => v.screenKey)).toEqual(['/shop/checkout', '/orders/:id/items/:id', '/shop/checkout', '/step/:id', 'checkout/payment']);
  expect(views.map((v) => v.routeMode)).toEqual(['path', 'path', 'path', 'hash', 'hash']);
  expect(events(backend).filter((e) => e.screenKey).every((e) => e.routeMode === 'path' || e.routeMode === 'hash')).toBe(true);
  expect(views.map((v) => v.props.source)).toEqual(['initial', 'navigation', 'navigation', 'navigation', 'override']);
  expect(new Set(views.map((v) => v.screenVisitId)).size).toBe(5);
  // Setting location.hash fires popstate before hashchange: reported as `pop` (documented ambiguity).
  expect(ofType(backend, 'nav.change').map((n) => n.props.kind)).toEqual(['push', 'pop', 'pop', 'push']);
  const leaves = ofType(backend, 'screen.leave');
  expect(leaves).toHaveLength(4);
  expect(leaves.every((l) => typeof l.props.activeMs === 'number' && l.props.exit === false)).toBe(true);
  const scroll = ofType(backend, 'ui.scroll');
  expect(scroll.length).toBeGreaterThan(0);
  expect(scroll[0]!.props.maxDepth).toBeGreaterThan(0.3);
  expect(scroll[0]!.screenKey).toBe('/orders/:id/items/:id');
  const all = backend.batches.map((b) => b.raw).join('\n');
  expect(all).not.toContain('8f3a91c2');
  expect(all).not.toContain(CANARY);
});

test('masking: no canary in any batch or recording byte; unsupported surfaces are placeholders', async ({ page }) => {
  await boot(page, { start: { recording: { enabled: true }, analytics: { autocapture: {} } } });
  await waitActive(page);
  await page.fill('#email', 'CANARY-TYPED-55');
  await page.focus('#otp');
  await page.click('#pay');
  await page.evaluate(() => {
    const el = document.createElement('p');
    el.textContent = 'added CANARY-SECRET-7f3a';
    el.setAttribute('title', 'CANARY-SECRET-7f3a');
    el.setAttribute('onclick', 'steal()');
    document.querySelector('main')!.appendChild(el);
    document.getElementById('status')!.textContent = 'CANARY-SECRET-7f3a again';
    (document.getElementById('secret-text')!.firstChild as Text).data = 'Edited CANARY-SECRET-7f3a text';
    (document.getElementById('img') as HTMLImageElement).src = 'https://cdn.example/other.png?token=CANARY-SECRET-7f3a';
  });
  // D40: secrets in routes and screen names (dashed card, named OTP, password-like).
  await page.evaluate(() => history.pushState({}, '', '/pay/4111-1111-1111-1111/otp-482913?x=1'));
  await page.evaluate(() => window.EA.experience.setScreenName('receipt/hunter2-Pa55word!'));
  // QA EA-19 F4 + D44/D49: a card inside a multi-word name, an encoded path, an element key, other digit scripts.
  await page.evaluate(() => {
    const x = window.EA.experience;
    x.setScreenName('Card 4111-1111-1111-1111');
    x.setScreenName('Pay with 4111111111111111');
    history.pushState({}, '', '/pay/Card%204111%201111%201111%201111');
    x.setScreenName('\u0627\u0644\u062f\u0641\u0639 \u0664\u0661\u0661\u0661 \u0661\u0661\u0661\u0661 \u0661\u0661\u0661\u0661 \u0661\u0661\u0661\u0661');
    x.track('plan_card', { plan: '4111%25C2%25A01111%25C2%25A01111%25C2%25A01111' });
    const b = document.createElement('button');
    b.id = 'dotted';
    b.setAttribute('data-testid', 'pay.4111.1111.1111.1111');
    b.textContent = 'Pay';
    document.querySelector('main')!.prepend(b);
  });
  await page.click('#dotted');
  await page.waitForTimeout(800);
  await page.evaluate(() => window.EA.experience.track('checkout_started', { plan: 'pro', note: 'CANARY-SECRET-7f3a' }));
  // QA P3-3: an allowlisted value is scrubbed on the device too.
  await page.evaluate(() => window.EA.experience.track('plan_chosen', { plan: 'pro CANARY-SECRET-7f3a' }));
  await flush(page);
  await expect.poll(() => backend.chunks.length, { timeout: 10_000 }).toBeGreaterThan(0);
  await flush(page);

  const everything = [...backend.attempts, ...backend.chunks.map((c) => c.raw)].join('\n');
  for (const canary of CANARIES) expect(everything, `canary ${canary}`).not.toContain(canary);
  const keys = new Set(events(backend).map((e) => e.screenKey));
  expect(keys).toContain('/pay/:redacted/:redacted');
  expect(keys).toContain('receipt/:redacted');
  expect(keys).toContain(':redacted');
  expect(keys).toContain('/pay/:redacted');
  for (const leak of ['4111.1111', 'Card-4111', '%204111', '\u0664\u0661\u0661\u0661', '4111%25C2']) expect(everything, `leak ${leak}`).not.toContain(leak);
  expect(ofType(backend, 'ui.tap').map((t) => t.element.key)).toContain('testid:pay.:redacted');
  expect(ofType(backend, 'custom').find((e) => e.props.name === 'plan_card')!.props.plan).toBe('[REDACTED]');

  const first = backend.chunks.map((c) => c.body).sort((a, b) => a.chunkIndex - b.chunkIndex)[0]!;
  const snap = JSON.stringify(first.data.snapshot);
  const find = (id: string): Record<string, any> | null => {
    const walk = (n: Record<string, any>): Record<string, any> | null => {
      if (n.attrs?.id === id) return n;
      for (const c of n.children ?? []) {
        const hit = walk(c);
        if (hit) return hit;
      }
      return null;
    };
    return walk(first.data.snapshot);
  };
  for (const id of ['pw', 'otp', 'card', 'sens', 'masksel']) expect(find(id), id).toMatchObject({ masked: true });
  expect(find('frame')).toMatchObject({ ph: 'iframe' });
  expect(find('cv')).toMatchObject({ ph: 'canvas' });
  expect(find('vid')).toMatchObject({ ph: 'video' });
  expect(find('img')).toMatchObject({ ph: 'img' });
  expect(find('svg')).toMatchObject({ ph: 'svg' });
  expect(find('email')!.attrs.value).toBeUndefined();
  expect(find('notes')!.children).toBeUndefined();
  expect(find('lnk')!.attrs.href).toBe('#');
  expect(find('pay')!.attrs.onclick).toBeUndefined();
  expect(snap).not.toContain('<script');
  expect(first.data.unsupported).toBeGreaterThanOrEqual(5);
  // Contract §8.1 shape, as the dashboard player reads it: snapshot is the node tree.
  expect(first.data.snapshot.tag).toBe('html');
  expect(first.data.viewport).toMatchObject({ w: expect.any(Number), h: expect.any(Number), dir: 'ltr', lang: 'en' });
  expect(first.data.mutations[0]).toMatchObject({ t: expect.any(Number), op: 'scroll', id: 0, x: 0, y: expect.any(Number) });
  const muts = backend.chunks.flatMap((c) => c.body.data.mutations as Record<string, any>[]);
  const add = muts.find((m) => m.op === 'add' && m.node?.tag === 'p')!;
  expect(add).toMatchObject({ parent: expect.any(Number), node: { tag: 'p' } });
  expect(add.node.attrs?.onclick).toBeUndefined();
  const text = muts.find((m) => m.op === 'text')!;
  expect(text.text).toMatch(/^[*\s]+$/);
  const custom = (name: string) => ofType(backend, 'custom').find((e) => e.props.name === name)!;
  expect(custom('checkout_started').props).toEqual({ plan: 'pro', name: 'checkout_started' });
  expect(custom('plan_chosen').props).toEqual({ plan: 'pro [REDACTED]', name: 'plan_chosen' });
});

test('recording chunks: contract §8 header, sha256, contiguous indexes, only after an acknowledged recording batch', async ({ page }) => {
  await boot(page);
  await waitActive(page);
  await page.click('#pay');
  await page.evaluate(() => window.EA.experience.setScreenName('checkout/review'));
  await page.evaluate(() => window.scrollTo(0, 400));
  await page.waitForTimeout(300);
  await flush(page);
  await expect.poll(() => backend.chunks.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
  const firstChunkAt = backend.log.find((l) => l.path === '/v1/experience/recording')!.at;
  const firstBatchAt = backend.log.find((l) => l.path === '/v1/experience/batch')!.at;
  expect(firstBatchAt).toBeLessThanOrEqual(firstChunkAt);
  expect(backend.batches[0]!.body.session.sampling.recording).toMatchObject({ state: 'recording', rate: 1, reason: 'random' });
  const chunks = backend.chunks.map((c) => c.body).sort((a, b) => a.chunkIndex - b.chunkIndex);
  expect(backend.chunks.every((c) => c.gzip)).toBe(true);
  expect(chunks.map((c) => c.chunkIndex)).toEqual(chunks.map((_, i) => i));
  const sessionId = backend.batches[0]!.body.session.id;
  for (const c of chunks) {
    expect(c).toMatchObject({ schema: 1, sessionId, kind: 'web.dom' });
    expect(c.tEnd).toBeGreaterThanOrEqual(c.tStart);
    expect(c.sha256).toBe(createHash('sha256').update(JSON.stringify(c.data)).digest('hex'));
  }
  expect(chunks[0]!.data.snapshot).toBeTruthy();
  const review = ofType(backend, 'screen.view').find((v) => v.screenKey === 'checkout/review')!;
  expect(chunks.some((c) => c.screenVisitId === review.screenVisitId && c.data.snapshot)).toBe(true);
});

test('consent withdrawal purges the offline queue and stops all Experience Analytics requests', async ({ page }) => {
  await boot(page);
  await waitActive(page);
  backend.batchStatus = [503, 503, 503, 503, 503];
  await page.click('#pay');
  await flush(page);
  expect((await page.evaluate(() => window.EA.experience.pending())).batches).toBeGreaterThan(0);
  const t0 = Date.now();
  await page.evaluate(() => window.EA.experience.setConsent({ analytics: false }));
  await page.click('#dead');
  await page.evaluate(() => window.EA.experience.track('after_withdrawal'));
  await flush(page);
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.EA.experience.pending())).toEqual({ batches: 0, chunks: 0, buffered: 0 });
  expect(backend.requestsAfter(t0 + 50)).toBe(0);
  const stored = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const r = indexedDB.open('bugcapsule-experience');
        r.onsuccess = () => {
          const tx = r.result.transaction('queue', 'readonly');
          tx.objectStore('queue').count().onsuccess = (e) => resolve((e.target as IDBRequest<number>).result);
        };
      }),
  );
  expect(stored).toBe(0);
});

test('consent persists before start; withdrawal before init/start purges the stored queue at once (D38)', async ({ page }) => {
  await boot(page);
  await waitActive(page);
  backend.batchStatus = Array(20).fill(503);
  await page.click('#pay');
  await flush(page);
  expect((await page.evaluate(() => window.EA.experience.pending())).batches).toBeGreaterThan(0);
  // Next load: the user withdraws before the SDK is initialised or started.
  await page.goto(`${ORIGIN}/shop/cart`);
  const t0 = Date.now();
  const after = await page.evaluate(async () => {
    window.EA.experience.setConsent({ analytics: false });
    await new Promise((r) => setTimeout(r, 200));
    const keys = Object.keys(localStorage).filter((k) => k.includes(':ea.'));
    // D77 (EA-11p): the queued records go; the database stays, so tabs running Experience Analytics keep their connection.
    const records = await new Promise<number>((resolve) => {
      const r = indexedDB.open('bugcapsule-experience');
      r.onsuccess = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('queue')) return (db.close(), resolve(0));
        const c = db.transaction('queue', 'readonly').objectStore('queue').count();
        c.onsuccess = () => (db.close(), resolve(c.result));
      };
      r.onerror = () => resolve(-1);
    });
    return { keys: Object.fromEntries(keys.map((k) => [k, localStorage.getItem(k)])), records, consent: window.EA.experience.consent() };
  });
  expect(after.consent).toEqual({ analytics: false, recording: false });
  // Queue, unload stash and session go; the consent choice stays (the pseudonymous device id and the
  // daily budget counters are kept, as on a withdrawal after start).
  expect(after.keys['bugcapsule:bugcapsule:ea.consent.analytics']).toBe('0');
  expect(after.keys['bugcapsule:bugcapsule:ea.consent.recording']).toBe('0');
  expect(Object.keys(after.keys).filter((k) => /ea\.(stash|session)/.test(k))).toEqual([]);
  expect(after.records).toBe(0);
  await page.evaluate(async ({ BACKEND, INGEST }) => {
    await window.BC.BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', release: 'shop@1.0.0', backend: { url: BACKEND, ingestKey: INGEST }, consoleBreadcrumbs: false });
    await window.EA.experience.start();
  }, { BACKEND, INGEST });
  await expect.poll(async () => (await state(page)).state).toBe('consent_required');
  await page.waitForTimeout(300);
  expect(backend.requestsAfter(t0)).toBe(0);
  // A grant given before start persists and applies on the next load.
  await page.evaluate(() => window.EA.experience.setConsent({ analytics: true }));
  await page.goto(`${ORIGIN}/shop/cart`);
  await page.evaluate(async ({ BACKEND, INGEST }) => {
    await window.BC.BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', release: 'shop@1.0.0', backend: { url: BACKEND, ingestKey: INGEST }, consoleBreadcrumbs: false });
    await window.EA.experience.start();
  }, { BACKEND, INGEST });
  await waitActive(page);
});

test('offline and retry: events are delivered once the backend recovers, with the same event ids', async ({ page }) => {
  // The first batch attempt fails, whichever batch it is: set before boot, because the activation batch
  // (session.start + screen.view) may already be on the network by the time waitActive returns.
  backend.batchStatus = [503];
  await boot(page, { start: {} });
  await waitActive(page);
  await expect.poll(() => backend.attempts.length).toBeGreaterThan(0);
  await page.click('#pay');
  await flush(page);
  expect(backend.batches).toHaveLength(0);
  const backoff = await page.evaluate(() => window.EA.experience.engine!.backoffMs('batch'));
  expect(backoff).toBeGreaterThan(1000);
  expect(backoff).toBeLessThanOrEqual(2400);
  await expect.poll(() => backend.batches.length, { timeout: 10_000 }).toBeGreaterThan(0);
  const failed = JSON.parse(backend.attempts[0]!).events.map((e: { eventId: string }) => e.eventId);
  const delivered = backend.batches.flatMap((b) => b.body.events.map((e: { eventId: string }) => e.eventId));
  for (const id of failed) expect(delivered).toContain(id);
});

test('kill switch: 403 from the batch endpoint stops capture and deletes the queue for this page', async ({ page }) => {
  await boot(page);
  await waitActive(page);
  backend.batchStatus = [403];
  await page.click('#pay');
  await flush(page);
  await expect.poll(async () => (await state(page)).state).toBe('disabled');
  const t0 = Date.now();
  await page.click('#dead');
  await flush(page);
  await page.waitForTimeout(300);
  expect(backend.requestsAfter(t0)).toBe(0);
  expect(await page.evaluate(() => window.EA.experience.pending())).toEqual({ batches: 0, chunks: 0, buffered: 0 });
});

test('remote config without the experience block keeps the page byte-identical to before (no listeners, no requests)', async ({ page }) => {
  backend.config = { enabled: true, sampleRate: 1, configTtlSeconds: 300 };
  await boot(page);
  await expect.poll(async () => (await state(page)).state).toBe('disabled');
  await page.click('#pay');
  await flush(page);
  await page.waitForTimeout(300);
  expect(backend.log.filter((l) => l.path.startsWith('/v1/experience'))).toEqual([]);
  expect(await page.evaluate(() => window.EA.experience.engine!.autocapture)).toBeNull();
});

test('one session across reloads and tabs within the timeout; seq never repeats', async ({ page, context }) => {
  await boot(page, { start: {} });
  await waitActive(page);
  const s1 = (await state(page)).sessionId;
  await page.click('#pay');
  await flush(page);
  await page.reload();
  await page.evaluate(
    async ({ BACKEND, INGEST }) => {
      await window.BC.BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', backend: { url: BACKEND, ingestKey: INGEST } });
      await window.EA.experience.start();
    },
    { BACKEND, INGEST },
  );
  await waitActive(page);
  expect((await state(page)).sessionId).toBe(s1);
  const tab2 = await context.newPage();
  await tab2.goto(`${ORIGIN}/shop/cart`);
  await tab2.evaluate(
    async ({ BACKEND, INGEST }) => {
      await window.BC.BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', backend: { url: BACKEND, ingestKey: INGEST } });
      await window.EA.experience.start();
    },
    { BACKEND, INGEST },
  );
  await waitActive(tab2);
  expect((await state(tab2)).sessionId).toBe(s1);
  await Promise.all([page.click('#pay'), tab2.click('#dead')]);
  await Promise.all([flush(page), flush(tab2)]);
  await page.waitForTimeout(300);
  const evs = events(backend).filter((e) => backend.batches.some((b) => b.body.session.id === s1));
  // A seq is never reused for a different event (a re-sent batch is a server-side duplicate, not a conflict).
  const bySeq = new Map<number, string>();
  for (const e of backend.batches.filter((b) => b.body.session.id === s1).flatMap((b) => b.body.events as { seq: number; eventId: string }[])) {
    expect(bySeq.get(e.seq) ?? e.eventId, `seq ${e.seq}`).toBe(e.eventId);
    bySeq.set(e.seq, e.eventId);
  }
  expect([...bySeq.keys()].sort((a, b) => a - b)).toEqual([...bySeq.keys()].map((_, i) => i));
  expect(evs.filter((e) => e.type === 'nav.reload')).toHaveLength(1);
  expect(evs.filter((e) => e.type === 'session.start')).toHaveLength(1);
  expect(ofType(backend, 'screen.view').map((v) => v.screenKey)).toContain('/shop/cart');
});

test('uncaught errors are linked to the monitoring event id; no message text in analytics', async ({ page }) => {
  await boot(page, { start: {} });
  await waitActive(page);
  await page.evaluate(() => setTimeout(() => { throw new Error('boom CANARY-SECRET-7f3a'); }, 0));
  await page.waitForTimeout(500);
  await page.evaluate(() => window.BC.BugCapsule.flush(2000));
  await flush(page);
  const err = ofType(backend, 'error')[0]!;
  expect(err).toBeTruthy();
  expect(err.props).toMatchObject({ handled: false, kind: 'onerror' });
  expect(err.errorEventId).toBeTruthy();
  expect(backend.envelopes.some((e) => e.includes(err.errorEventId))).toBe(true);
  expect(backend.attempts.join('\n')).not.toContain('boom');
});

test('server directive session.recording=stop ends recording (no chunks) while analytics continue', async ({ page }) => {
  backend.batchResponse = { accepted: 1, session: { recording: 'stop' } };
  await boot(page);
  await waitActive(page);
  await flush(page);
  await page.click('#pay');
  await page.evaluate(() => window.EA.experience.setScreenName('checkout/after-stop'));
  await flush(page);
  await page.waitForTimeout(300);
  await flush(page);
  expect(backend.chunks).toHaveLength(0);
  expect((await state(page)).recording).toBe('budget_exceeded');
  expect(ofType(backend, 'ui.tap').length).toBeGreaterThan(0);
  // budget_exceeded is the server's to set: before any chunk the device reports not_sampled.
  expect(backend.batches.at(-1)!.body.session.sampling.recording).toMatchObject({ state: 'not_sampled' });
});

test('507 from the recording endpoint ends recording for the session; chunks deleted, analytics continue (D41)', async ({ page }) => {
  backend.chunkStatus = 507;
  await boot(page);
  await waitActive(page);
  await flush(page);
  await page.click('#pay');
  await page.waitForTimeout(300);
  await flush(page);
  await expect.poll(async () => (await state(page)).recording, { timeout: 10_000 }).toBe('budget_exceeded');
  const chunkPosts = () => backend.log.filter((l) => l.path === '/v1/experience/recording').length;
  const posts = chunkPosts();
  expect(posts).toBeGreaterThan(0);
  expect((await page.evaluate(() => window.EA.experience.pending())).chunks).toBe(0);
  await page.click('#dead');
  await page.evaluate(() => window.EA.experience.track('after_507'));
  await flush(page);
  await page.waitForTimeout(300);
  await flush(page);
  expect(chunkPosts(), 'no further chunk uploads in this session').toBe(posts);
  expect(events(backend).some((e) => e.type === 'custom' && e.props?.name === 'after_507')).toBe(true);
  expect(backend.batches.at(-1)!.body.session.sampling.recording.state).toMatch(/^(not_sampled|partial)$/);
});

test('recording consent withdrawn: recorder stops, queued chunks deleted, analytics continue', async ({ page }) => {
  backend.chunkStatus = 503;
  await boot(page);
  await waitActive(page);
  await page.click('#pay');
  await flush(page);
  await expect.poll(() => page.evaluate(async () => (await window.EA.experience.pending()).chunks), { timeout: 10_000 }).toBeGreaterThan(0);
  await page.evaluate(() => window.EA.experience.setConsent({ recording: false }));
  await expect.poll(() => page.evaluate(async () => (await window.EA.experience.pending()).chunks)).toBe(0);
  backend.chunkStatus = 200;
  await page.click('#dead');
  await flush(page);
  expect(backend.chunks).toHaveLength(0);
  expect((await state(page)).recording).toBe('consent_denied');
  expect(ofType(backend, 'ui.tap').some((t) => t.element.key === '#dead')).toBe(true);
});

// ---------------------------------------------------------------- QA EA-13a P2-1 / P2-2: dead-click response signal

const PROBE = (body: string) => `<!doctype html><html lang="en"><body>${body}<script src="/sdk.js"></script></body></html>`;

async function probe(page: import('@playwright/test').Page, context: import('@playwright/test').BrowserContext, body: string, friction?: Record<string, unknown>) {
  backend.config = { enabled: true, sampleRate: 1, configTtlSeconds: 300, experience: experienceConfig({ recording: { enabled: false }, ...(friction ? { friction } : {}) }) };
  await context.route(`${ORIGIN}/probe/**`, (r) => r.fulfill({ contentType: 'text/html', body: PROBE(body) }));
  await boot(page, { url: `${ORIGIN}/probe/page`, consent: { analytics: true }, start: {} });
  await waitActive(page);
  await page.waitForTimeout(700); // the clock has ticked before the click (churn baseline)
}
const responseFor = (b: Backend, key: string) => {
  const evs = events(b);
  const tap = evs.find((e) => e.type === 'ui.tap' && e.element?.key === key);
  return evs.find((e) => e.type === 'ui.response' && tap && e.props.forSeq === tap.seq)?.props;
};

test('an unrelated ticking clock does not hide a dead click; the real window is reported (P2-1)', async ({ page, context }) => {
  await probe(page, context, `<main><h1>x</h1><button id="dead">Does nothing</button><span id="clock">0</span></main><script>setInterval(()=>{document.getElementById('clock').textContent=String(Date.now())},200)</script>`);
  await page.click('#dead');
  await page.waitForTimeout(3300);
  await flush(page);
  expect(responseFor(backend, '#dead')).toMatchObject({ kind: 'none', afterMs: 3000 });
});

test('a sibling that changes 1.8 s after the click is a (slow) response with its real delay (P2-2)', async ({ page, context }) => {
  await probe(page, context, `<main><h1>x</h1><button id="slow" onclick="setTimeout(()=>{document.getElementById('out').textContent='done'},1800)">Slow</button><span id="out">0</span><span id="clock">0</span></main><script>setInterval(()=>{document.getElementById('clock').textContent=String(Date.now())},200)</script>`);
  await page.click('#slow');
  await page.waitForTimeout(3300);
  await flush(page);
  const r = responseFor(backend, '#slow')!;
  expect(r.kind).toBe('dom');
  expect(r.afterMs).toBeGreaterThanOrEqual(1750);
  expect(r.afterMs).toBeLessThan(2500);
});

test('the project slowMs sets the watch window (P2-2)', async ({ page, context }) => {
  await probe(page, context, `<main><button id="late" onclick="setTimeout(()=>{document.getElementById('out').textContent='done'},4000)">Late</button><span id="out">0</span></main>`, { deadClick: { responseMs: 1000, slowMs: 6000 } });
  await page.click('#late');
  await page.waitForTimeout(4400);
  await flush(page);
  const r = responseFor(backend, '#late')!;
  expect(r.kind).toBe('dom');
  expect(r.afterMs).toBeGreaterThanOrEqual(3900);
});

test('aria-controls targets and dialogs count; a change in an unrelated region does not (P2-1)', async ({ page, context }) => {
  await probe(
    page,
    context,
    `<header><div><div><nav><button id="menu" aria-controls="panel" onclick="document.getElementById('panel').hidden=false">Menu</button></nav></div></div></header>
     <main><div><div><button id="open" onclick="const d=document.createElement('div');d.setAttribute('role','dialog');d.textContent='hi';document.body.appendChild(d)">Open</button></div></div>
     <div><div><button id="other" onclick="setTimeout(()=>{document.getElementById('far').textContent='changed'},100)">Other</button></div></div></main>
     <footer><p><span id="far">x</span></p><div id="panel" hidden>panel</div></footer>`,
  );
  await page.click('#menu');
  await page.waitForTimeout(400);
  await page.click('#open');
  await page.waitForTimeout(400);
  await page.click('#other');
  await page.waitForTimeout(3300);
  // The 3 s window timer can fire late on a loaded runner: wait for the answer rather than a fixed time.
  await expect
    .poll(async () => {
      await flush(page);
      return responseFor(backend, '#other');
    }, { timeout: 5000 })
    .toBeDefined();
  expect(responseFor(backend, '#menu')?.kind).toBe('dom');
  expect(responseFor(backend, '#open')?.kind).toBe('dialog');
  expect(responseFor(backend, '#other')).toMatchObject({ kind: 'none', afterMs: 3000 });
});

test('O1: when collection is switched on, session.start precedes the first screen.view in seq order', async ({ page }) => {
  await page.goto(`${ORIGIN}/shop/checkout`);
  await page.evaluate(
    async ({ BACKEND, INGEST }) => {
      await window.BC.BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', release: 'shop@1.0.0', backend: { url: BACKEND, ingestKey: INGEST }, consoleBreadcrumbs: false, collectionEnabled: false });
      window.EA.experience.setConsent({ analytics: true });
      await window.EA.experience.start();
    },
    { BACKEND, INGEST },
  );
  await expect.poll(async () => (await state(page)).state).toBe('collection_disabled');
  await page.evaluate(() => window.BC.BugCapsule.setCollectionEnabled(true));
  await waitActive(page);
  await page.click('#pay');
  await flush(page);
  const evs = events(backend);
  expect(evs.slice(0, 2).map((e) => `${e.seq}:${e.type}`)).toEqual(['0:session.start', '1:screen.view']);
  expect(evs.map((e) => e.seq)).toEqual(evs.map((_, i) => i));
});

test('D49, D56 d: a label holding a secret is not sent; nothing of it reaches the wire (no partial card)', async ({ page }) => {
  backend.config = { enabled: true, sampleRate: 1, configTtlSeconds: 300, experience: experienceConfig({ capture: { elementText: true } }) };
  await boot(page, { start: { captureElementText: true } });
  await waitActive(page);
  await page.evaluate(() => {
    const main = document.querySelector('main')!;
    for (const [id, text] of [['l1', `${'x'.repeat(30)} 4111 1111 1111 1111`], ['l2', `Pay \u0664\u0661\u0661\u0661 \u0661\u0661\u0661\u0661 \u0661\u0661\u0661\u0661 \u0661\u0661\u0661\u0661`], ['l3', 'Pay now']]) {
      const b = document.createElement('button');
      b.id = id!;
      b.textContent = text!;
      main.prepend(b);
    }
  });
  for (const id of ['#l1', '#l2', '#l3']) await page.click(id);
  await page.waitForTimeout(300);
  await flush(page);
  const labels = Object.fromEntries(ofType(backend, 'ui.tap').map((t) => [t.element.key, t.element.label]));
  expect(labels['#l3']).toBe('Pay now');
  // D56 d (safeLabel): a label the shared rules would redact is not sent at all; never a partial marker.
  expect(labels['#l1']).toBeUndefined();
  expect(labels['#l2']).toBeUndefined();
  // QA EA-25 P3-1: scanned without the random ids, which can contain `4111` by chance.
  const wire = wireScan(backend.attempts);
  for (const leak of ['4111', '\u0664\u0661\u0661\u0661']) expect(wire.text).not.toContain(leak);
  expect(wire.cards).toEqual([]);
});
