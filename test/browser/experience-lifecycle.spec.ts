// EA-51b N1 / N2 (EA-11o): deletion paths without an engine on the page, stop() during a pending start(), and the
// queue age limit, in real IndexedDB on all three engines. Synthetic page and fake backend (Playwright routes).
import { expect, test, type Page } from '@playwright/test';
import { BACKEND, INGEST, boot, experienceConfig, flush, newBackend, routes, waitActive, type Backend } from './experience-harness.js';

const UID = 'USER-RAW-EA11O-n1';
let backend: Backend;
test.beforeEach(async ({ context }) => {
  backend = newBackend();
  await routes(context, backend);
});

/** The raw user id on the device: EA IndexedDB queue records and localStorage / sessionStorage values. */
async function onDevice(page: Page, needle: string) {
  return page.evaluate(async (needle) => {
    const dec = new TextDecoder();
    const db: { kind: string; createdAt: number; body: string }[] = await new Promise((resolve) => {
      const r = indexedDB.open('bugcapsule-experience');
      r.onsuccess = () => {
        const out: { kind: string; createdAt: number; body: string }[] = [];
        if (!r.result.objectStoreNames.contains('queue')) {
          r.result.close();
          return resolve(out);
        }
        const c = r.result.transaction('queue', 'readonly').objectStore('queue').openCursor();
        c.onsuccess = () => {
          const cur = c.result;
          if (!cur) {
            r.result.close();
            return resolve(out);
          }
          const v = cur.value as { kind: string; createdAt: number; body?: Uint8Array };
          out.push({ kind: v.kind, createdAt: v.createdAt, body: v.kind === 'batch' && v.body ? dec.decode(v.body) : '' });
          cur.continue();
        };
      };
      r.onerror = () => resolve([]);
    });
    const keys = (s: Storage) => Object.keys(s).filter((k) => String(s.getItem(k)).includes(needle));
    return {
      records: db.length,
      withId: db.filter((b) => b.body.includes(needle)).length,
      storageWithId: [...keys(localStorage), ...keys(sessionStorage)],
      eaKeys: Object.keys(localStorage).filter((k) => /:ea\.(stash|session|anon)$/.test(k)).sort(),
    };
  }, needle);
}

/** Unsent batches (503) and an unload stash holding the raw id, then a reload where nothing of EA has started. */
async function queuedIdThenReload(page: Page) {
  backend.config = { ...backend.config, experience: experienceConfig({ identity: { enabled: true } }) };
  await boot(page);
  await waitActive(page);
  backend.batchStatus = Array(500).fill(503);
  await page.evaluate((u) => window.EA.experience.identify(u), UID);
  await page.click('#pay');
  await flush(page);
  await page.evaluate(() => window.EA.experience.track('after_identify'));
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
  const before = await onDevice(page, UID);
  expect(before.withId).toBeGreaterThan(0);
  expect(before.storageWithId.length).toBeGreaterThan(0);
  await page.reload();
  await page.evaluate(
    async ({ BACKEND, INGEST }) => {
      await window.BC.BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', release: 'shop@1.0.0', backend: { url: BACKEND, ingestKey: INGEST }, consoleBreadcrumbs: false });
    },
    { BACKEND, INGEST },
  );
  return before;
}

for (const how of ['stop', 'clearLocalData'] as const) {
  test(`${how}() on a page where start() did not run deletes the queued raw user id (IndexedDB and stash)`, async ({ page }) => {
    await queuedIdThenReload(page);
    const anon = await page.evaluate(() => localStorage.getItem('bugcapsule:bugcapsule:ea.anon'));
    expect(anon).toBeTruthy();
    if (how === 'stop') await page.evaluate(() => window.EA.experience.stop());
    else await page.evaluate(() => window.BC.BugCapsule.clearLocalData());
    await expect.poll(async () => (await onDevice(page, UID)).records, { timeout: 5000 }).toBe(0);
    const after = await onDevice(page, UID);
    expect(after.storageWithId).toEqual([]);
    expect(after.eaKeys).toEqual(how === 'stop' ? ['bugcapsule:bugcapsule:ea.anon'] : []);
    if (how === 'stop') expect(await page.evaluate(() => localStorage.getItem('bugcapsule:bugcapsule:ea.anon'))).toBe(anon);
  });
}

test('BugCapsule.clearLocalData() before init deletes the queued raw user id', async ({ page }) => {
  await queuedIdThenReload(page);
  await page.reload();
  await page.evaluate(() => window.BC.BugCapsule.clearLocalData());
  await expect.poll(async () => (await onDevice(page, UID)).records, { timeout: 5000 }).toBe(0);
  const after = await onDevice(page, UID);
  expect(after.storageWithId).toEqual([]);
  expect(after.eaKeys).toEqual([]);
});

test('stop() right after an un-awaited start() wins: EA stays off and the queued id is deleted', async ({ page }) => {
  await queuedIdThenReload(page);
  backend.batchStatus = [];
  const sent = backend.batches.length;
  await page.evaluate(async () => {
    const p = window.EA.experience.start();
    window.EA.experience.stop();
    await p;
  });
  await page.waitForTimeout(800);
  expect((await page.evaluate(() => window.EA.experience.status())).state).toBe('off');
  await expect.poll(async () => (await onDevice(page, UID)).records, { timeout: 5000 }).toBe(0);
  expect((await onDevice(page, UID)).storageWithId).toEqual([]);
  expect(backend.batches.length).toBe(sent);
});

test('clearLocalData() while start() is still opening the queue: start() continues on a fresh queue without the id', async ({ page }) => {
  await queuedIdThenReload(page);
  backend.batchStatus = [];
  await page.evaluate(async () => {
    const p = window.EA.experience.start();
    await window.BC.BugCapsule.clearLocalData();
    await p;
  });
  await waitActive(page);
  await flush(page);
  await page.waitForTimeout(500);
  expect(backend.batches.filter((b) => b.body.session.userId === UID)).toEqual([]);
  expect((await onDevice(page, UID)).withId).toBe(0);
});

// EA-36f-b F-1 (EA-11t, D91 b): the stash is page storage, so anything can be in it. A corrupt event or entry never
// throws on the host page and never loses the other entries: null, strings, numbers, arrays, a numeric-string `ts`
// (P4: it used to pass the age check) and an infinite `ts` are dropped; the fresh events around them are sent.
test('a corrupt unload stash (null, strings, garbage, string and infinite ts) throws no page error and still sends the fresh events', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await queuedIdThenReload(page);
  await page.evaluate(async () => {
    await new Promise<void>((resolve) => {
      const r = indexedDB.open('bugcapsule-experience');
      r.onsuccess = () => {
        const tx = r.result.transaction('queue', 'readwrite');
        tx.objectStore('queue').clear();
        tx.oncomplete = () => (r.result.close(), resolve());
      };
    });
    const key = 'bugcapsule:bugcapsule:ea.stash';
    const [base] = JSON.parse(localStorage.getItem(key)!) as { block: Record<string, unknown>; events: Record<string, unknown>[] }[];
    const now = Date.now() - 60_000;
    const ev = (n: number, name: string, ts: unknown) => ({ ...base!.events[0], eventId: `44444444-4444-4444-8444-00000000000${n}`, type: 'custom', ts, props: { name } });
    const block = (id: string) => {
      const b = structuredClone(base!.block);
      delete b.userId;
      b.id = id;
      return b;
    };
    const list: unknown[] = [
      { block: block('44444444-4444-4444-8444-44444444444a'), events: [null, ev(1, 'f1_fresh_a', now), 'garbage', 42, [1, 2], {}, ev(2, 'f1_string_ts', String(now)), ev(3, 'f1_infinite_ts', '__INF__'), ev(4, 'f1_fresh_b', now)] },
      null,
      'x',
      7,
      { block: null, events: [ev(5, 'f1_no_block', now)] },
      { block: block('44444444-4444-4444-8444-44444444444b'), events: 'not an array' },
      { block: block('44444444-4444-4444-8444-44444444444c'), events: [ev(6, 'f1_fresh_c', now), null] },
    ];
    localStorage.setItem(key, JSON.stringify(list).replace('"__INF__"', '1e999'));
  });
  backend.batchStatus = [];
  const sent = backend.batches.length;
  await page.evaluate(() => window.EA.experience.start());
  await waitActive(page);
  await expect.poll(async () => (await flush(page), named(backend, sent)), { timeout: 10_000 }).toEqual(expect.arrayContaining(['f1_fresh_a', 'f1_fresh_b', 'f1_fresh_c']));
  const names = named(backend, sent);
  // `error`: the SDK's own error capture saw no TypeError either.
  for (const n of ['f1_string_ts', 'f1_infinite_ts', 'f1_no_block', 'error']) expect(names).not.toContain(n);
  expect(backend.batches.slice(sent).flatMap((b) => b.body.events as unknown[]).filter((e) => !e || typeof e !== 'object')).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem('bugcapsule:bugcapsule:ea.stash'))).toBeNull();
  expect(errors).toEqual([]);
});

test('a batch over the 3-day limit is never sent: deleted when EA starts', async ({ page }) => {
  await queuedIdThenReload(page);
  const aged = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const r = indexedDB.open('bugcapsule-experience');
        r.onsuccess = () => {
          const tx = r.result.transaction('queue', 'readwrite');
          let n = 0;
          tx.objectStore('queue').openCursor().onsuccess = (ev) => {
            const cur = (ev.target as IDBRequest<IDBCursorWithValue | null>).result;
            if (!cur) return;
            const v = cur.value as { createdAt: number };
            v.createdAt -= 4 * 86_400_000;
            cur.update(v);
            n++;
            cur.continue();
          };
          tx.oncomplete = () => {
            r.result.close();
            resolve(n);
          };
        };
      }),
  );
  expect(aged).toBeGreaterThan(0);
  await page.evaluate(() => localStorage.removeItem('bugcapsule:bugcapsule:ea.stash'));
  backend.batchStatus = [];
  const sent = backend.batches.length;
  await page.evaluate(() => window.EA.experience.start());
  await waitActive(page);
  await flush(page);
  await page.waitForTimeout(800);
  expect(backend.batches.slice(sent).filter((b) => b.body.session.userId === UID)).toEqual([]);
  expect((await onDevice(page, UID)).withId).toBe(0);
});

// EA-36d L-1 (EA-11q): the second start() used to join the first one's promise, which the stop() had cancelled.
test('start(); stop(); start() with no await in between: the second start() starts, the stopped data stays deleted', async ({ page }) => {
  await queuedIdThenReload(page);
  backend.batchStatus = [];
  const sent = backend.batches.length;
  const states = await page.evaluate(async () => {
    const a = window.EA.experience.start();
    window.EA.experience.stop();
    const b = window.EA.experience.start();
    return [(await a).state, (await b).state];
  });
  expect(states[0]).toBe('off');
  await waitActive(page);
  await page.evaluate(() => window.EA.experience.track('after_restart'));
  await expect.poll(async () => (await flush(page), backend.batches.slice(sent).flatMap((x) => (x.body.events as { props?: { name?: string } }[]).map((e) => e.props?.name))), { timeout: 10_000 }).toContain('after_restart');
  expect(backend.batches.slice(sent).filter((b) => b.raw.includes(UID))).toEqual([]);
  expect(backend.batches.slice(sent).flatMap((x) => x.body.events as { type: string }[]).filter((e) => e.type === 'session.start').length).toBe(1);
  expect((await onDevice(page, UID)).withId).toBe(0);
});

// EA-36d L-2 (EA-11q): the unload stash follows the queue's age rule (D77): a stash event over the batch age limit
// is never sent, raw user id included; a fresh stash event still is.
test('an unload stash older than the 3-day limit is never sent (raw user id included); a fresh stash entry is', async ({ page }) => {
  await queuedIdThenReload(page);
  const n = await page.evaluate(async () => {
    // Only the stash is under test: empty the queue (its records are fresh and would carry the id).
    await new Promise<void>((resolve) => {
      const r = indexedDB.open('bugcapsule-experience');
      r.onsuccess = () => {
        const tx = r.result.transaction('queue', 'readwrite');
        tx.objectStore('queue').clear();
        tx.oncomplete = () => (r.result.close(), resolve());
      };
    });
    const key = 'bugcapsule:bugcapsule:ea.stash';
    const list = JSON.parse(localStorage.getItem(key)!) as { block: Record<string, unknown>; events: Record<string, any>[] }[];
    for (const entry of list) for (const e of entry.events) e.ts -= 4 * 86_400_000;
    const fresh = structuredClone(list[0]!);
    delete fresh.block.userId;
    fresh.block.id = '33333333-3333-4333-8333-333333333333';
    fresh.events = [{ ...fresh.events[0], eventId: '33333333-3333-4333-8333-000000000001', type: 'custom', ts: Date.now() - 60_000, props: { name: 'stash_fresh' } }];
    list.push(fresh);
    localStorage.setItem(key, JSON.stringify(list));
    return list.length;
  });
  expect(n).toBeGreaterThan(1);
  backend.batchStatus = [];
  const sent = backend.batches.length;
  await page.evaluate(() => window.EA.experience.start());
  await waitActive(page);
  await expect.poll(async () => (await flush(page), named(backend, sent)), { timeout: 10_000 }).toContain('stash_fresh');
  expect(named(backend, sent)).not.toContain('after_identify');
  expect(backend.batches.slice(sent).filter((b) => b.raw.includes(UID))).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem('bugcapsule:bugcapsule:ea.stash'))).toBeNull();
  expect((await onDevice(page, UID)).withId).toBe(0);
});

// EA-51c C1 / D77 (EA-11p): a purge in one tab reaches the engines running in the other tabs of the origin. They drop
// their unsent data (buffers, sealed batches, stash) and never write it back; after clearLocalData() they also drop the
// user id and start a new session with a new device id; they keep running and send new events. Before EA-11p, a
// no-engine purge deleted the database: the running tab lost its connection, stayed `active` and sent nothing, and its
// page-hide stash wrote the raw user id back.
const PAST = 'before_other_tab_purge';
const AFTER = 'after_other_tab_purge';

/** Tab B: EA running, identity on, uploads refused: queued batches, a buffered event and the raw id on the device. */
async function runningTab(page: Page) {
  backend.config = { ...backend.config, experience: experienceConfig({ identity: { enabled: true } }) };
  await boot(page);
  await waitActive(page);
  await flush(page);
  const sessionId = backend.batches.at(-1)?.body.session.id as string;
  expect(sessionId).toBeTruthy();
  backend.batchStatus = Array(500).fill(503);
  await page.evaluate((u) => window.EA.experience.identify(u), UID);
  await page.click('#pay');
  await flush(page);
  await page.evaluate((n) => window.EA.experience.track(n), PAST);
  const d = await onDevice(page, UID);
  expect(d.withId).toBeGreaterThan(0);
  return { sessionId, anon: await page.evaluate(() => localStorage.getItem('bugcapsule:bugcapsule:ea.anon')) };
}

/** Tab A: the same origin, the SDK loaded (initialized or not), no experience.start(). */
async function otherTab(page: Page, initialized: boolean) {
  await page.goto('http://shop.bc.test/other');
  if (initialized)
    await page.evaluate(
      ({ BACKEND, INGEST }) => window.BC.BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', release: 'shop@1.0.0', backend: { url: BACKEND, ingestKey: INGEST }, consoleBreadcrumbs: false }),
      { BACKEND, INGEST },
    );
}

const named = (b: Backend, from: number) => b.batches.slice(from).flatMap((x) => (x.body.events as { type: string; props?: { name?: string } }[]).map((e) => e.props?.name ?? e.type));
/** Waits for `name` to reach the backend: a refused upload just before (503 here) backs off 2 s ± 20 % first. */
const arrives = (b: Page, from: number, name: string) =>
  expect.poll(async () => (await flush(b), named(backend, from)), { timeout: 10_000, intervals: [250, 500, 1000] }).toContain(name);
const stashHas = (page: Page, needle: string) => page.evaluate((n) => String(localStorage.getItem('bugcapsule:bugcapsule:ea.stash')).includes(n), needle);

type Kind = 'stop' | 'clear' | 'clear-before-init' | 'consent' | 'stop-with-engine';
const purge: Record<Kind, (a: Page) => Promise<unknown>> = {
  stop: (a) => a.evaluate(() => window.EA.experience.stop()),
  clear: (a) => a.evaluate(() => window.BC.BugCapsule.clearLocalData()),
  'clear-before-init': (a) => a.evaluate(() => window.BC.BugCapsule.clearLocalData()),
  consent: (a) => a.evaluate(() => window.EA.experience.setConsent({ analytics: false })),
  'stop-with-engine': (a) => a.evaluate(() => window.EA.experience.stop()),
};

for (const kind of Object.keys(purge) as Kind[]) {
  test(`two tabs: ${kind} in a tab reaches the tab running EA: unsent data dropped, nothing written back${kind === 'consent' ? ', capture ends' : ', sending goes on'}`, async ({ context }) => {
    const b = await context.newPage();
    const before = await runningTab(b);
    const a = await context.newPage();
    if (kind === 'stop-with-engine') {
      await a.goto('http://shop.bc.test/other');
      await a.evaluate(
        async ({ BACKEND, INGEST }) => {
          await window.BC.BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', release: 'shop@1.0.0', backend: { url: BACKEND, ingestKey: INGEST }, consoleBreadcrumbs: false });
          await window.EA.experience.start();
        },
        { BACKEND, INGEST },
      );
    } else await otherTab(a, kind !== 'clear-before-init');
    await purge[kind](a);
    // B drops its sealed batches (shared queue), its buffer and stash; the raw id is gone from the device.
    await expect.poll(async () => (await onDevice(b, UID)).withId, { timeout: 5000 }).toBe(0);
    backend.batchStatus = [];
    const sent = backend.batches.length;
    await b.evaluate((n) => window.EA.experience.track(n), AFTER);
    if (kind === 'consent') {
      await flush(b);
      await b.waitForTimeout(500);
    } else await arrives(b, sent, AFTER);
    const st = await b.evaluate(() => window.EA.experience.status());
    const names = named(backend, sent);
    expect(names).not.toContain(PAST);
    if (kind === 'consent') {
      expect(st.state).toBe('consent_required');
      expect(names).toEqual([]);
    } else {
      expect(st.state).toBe('active');
      expect(names).toContain(AFTER);
      const after = backend.batches.slice(sent);
      if (kind.startsWith('clear')) {
        expect(after.every((x) => x.body.session.userId === undefined)).toBe(true);
        expect(after.every((x) => x.body.session.id !== before.sessionId)).toBe(true);
        expect(await b.evaluate(() => localStorage.getItem('bugcapsule:bugcapsule:ea.anon'))).not.toBe(before.anon);
      } else {
        expect(after.some((x) => x.body.session.id === before.sessionId)).toBe(true);
      }
    }
    // Page hide in B: the stash never brings back what was deleted.
    await b.evaluate((n) => window.EA.experience.track(n), 'at_pagehide');
    await b.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
    expect(await stashHas(b, PAST)).toBe(false);
    if (kind !== 'stop' && kind !== 'stop-with-engine') expect(await stashHas(b, UID)).toBe(false);
    const d = await onDevice(b, PAST);
    expect(d.withId).toBe(0);
    expect(d.storageWithId).toEqual([]);
  });
}

test('a purge on a device that never ran Experience Analytics creates no database', async ({ page }) => {
  await page.goto('http://shop.bc.test/other');
  await page.evaluate(() => window.BC.BugCapsule.clearLocalData());
  await page.evaluate(() => window.EA.experience.stop());
  const names = await page.evaluate(async () => (typeof indexedDB.databases === 'function' ? (await indexedDB.databases()).map((d) => d.name) : null));
  if (names) expect(names).not.toContain('bugcapsule-experience');
});

// QA EA-51c N1g / N1h shapes, with assertions.
test('N1g: tab B runs EA; tab A (no start) calls clearLocalData(): B sends new events without the old id; its page hide writes no id back', async ({ context }) => {
  backend.config = { ...backend.config, experience: experienceConfig({ identity: { enabled: true } }) };
  const b = await context.newPage();
  await boot(b);
  await waitActive(b);
  backend.batchStatus = Array(500).fill(503);
  await b.evaluate((u) => window.EA.experience.identify(u), UID);
  await b.click('#pay');
  await flush(b);
  await b.waitForTimeout(300);
  expect((await onDevice(b, UID)).withId).toBeGreaterThan(0);
  const a = await context.newPage();
  await otherTab(a, true);
  await a.evaluate(() => window.BC.BugCapsule.clearLocalData());
  await a.waitForTimeout(1000);
  backend.batchStatus = [];
  const sent = backend.batches.length;
  await b.click('#dead');
  await b.evaluate(() => window.EA.experience.track('after_other_tab_clear'));
  await arrives(b, sent, 'after_other_tab_clear');
  expect((await b.evaluate(() => window.EA.experience.status())).state).toBe('active');
  const after = backend.batches.slice(sent);
  expect(named(backend, sent)).toContain('after_other_tab_clear');
  expect(after.some((x) => x.body.session.userId === UID)).toBe(false);
  await b.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
  const d = await onDevice(b, UID);
  expect(d.withId).toBe(0);
  expect(d.storageWithId).toEqual([]);
});

test('N1h: tab A without EA calls stop(); tab B keeps sending while open, and after its reload', async ({ context }) => {
  const b = await context.newPage();
  await boot(b, { consent: { analytics: true }, start: {} });
  await waitActive(b);
  await b.click('#pay');
  await flush(b);
  await b.waitForTimeout(500);
  const sentBefore = backend.batches.length;
  expect(sentBefore).toBeGreaterThan(0);
  const a = await context.newPage();
  await otherTab(a, true);
  await a.evaluate(() => window.EA.experience.stop());
  await a.waitForTimeout(800);
  for (let i = 0; i < 3; i++) {
    await b.click('#dead');
    await b.evaluate((n) => window.EA.experience.track(`after_stop_${n}`), i);
    await flush(b);
    await b.waitForTimeout(300);
  }
  await arrives(b, sentBefore, 'after_stop_2');
  expect((await b.evaluate(() => window.EA.experience.status())).state).toBe('active');
  const whileOpen = named(backend, sentBefore);
  for (const n of ['after_stop_0', 'after_stop_1', 'after_stop_2']) expect(whileOpen).toContain(n);
  const sentWhileOpen = backend.batches.length;
  await b.reload();
  await b.evaluate(
    async ({ BACKEND, INGEST }) => {
      await window.BC.BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', release: 'shop@1.0.0', backend: { url: BACKEND, ingestKey: INGEST }, consoleBreadcrumbs: false });
      await window.EA.experience.start();
    },
    { BACKEND, INGEST },
  );
  await waitActive(b);
  await b.click('#pay');
  await flush(b);
  await b.waitForTimeout(800);
  expect(backend.batches.length).toBeGreaterThan(sentWhileOpen);
});
