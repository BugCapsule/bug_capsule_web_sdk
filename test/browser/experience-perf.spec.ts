import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { boot, flush, newBackend, routes, waitActive, type Backend } from './experience-harness.js';

// EA-11 overhead measurements (R1-X-10: measured, never claimed). Chromium only, synthetic page.
// Results: test-results/experience-perf.json (machine and date are recorded with them).

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '../../test-results/experience-perf.json');

function save(part: Record<string, unknown>): void {
  let prior: Record<string, unknown> = {};
  try {
    prior = JSON.parse(readFileSync(OUT, 'utf8'));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify({ ...prior, ...part }, null, 2)}\n`);
  console.log(JSON.stringify(part, null, 2));
}

/** Main-thread ms to dispatch `n` pointer down/up pairs (logical taps) on #dead, median of 5 runs. */
async function tapCost(page: Page, n: number): Promise<number> {
  return page.evaluate((n) => {
    const el = document.getElementById('dead')!;
    const r = el.getBoundingClientRect();
    const opts = (type: string, t: number): PointerEventInit => ({ bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', clientX: r.left + 5, clientY: r.top + 5, button: 0, buttons: type === 'pointerdown' ? 1 : 0, timeStamp: t } as PointerEventInit);
    const runs: number[] = [];
    for (let k = 0; k < 5; k++) {
      const t0 = performance.now();
      for (let i = 0; i < n; i++) {
        el.dispatchEvent(new PointerEvent('pointerdown', opts('pointerdown', i)));
        el.dispatchEvent(new PointerEvent('pointerup', opts('pointerup', i)));
      }
      runs.push(performance.now() - t0);
    }
    runs.sort((a, b) => a - b);
    return runs[2]!;
  }, n);
}

test('overhead: main thread per 1000 events and queue size', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'measured on Chromium only');
  test.setTimeout(120_000);
  const results: Record<string, unknown> = { measuredAt: new Date().toISOString(), browser: `${browserName} ${context.browser()?.version()}`, platform: `${process.platform} ${process.arch}`, node: process.version };

  // 1. Baseline: core SDK only (Experience Analytics not consented).
  let backend: Backend = newBackend();
  await routes(context, backend);
  await boot(page, { consent: { analytics: false, recording: false } });
  await tapCost(page, 200); // warm up
  const baseline = await tapCost(page, 1000);

  // 2. Analytics on (no recording): taps + track().
  await context.unrouteAll({ behavior: 'ignoreErrors' });
  backend = newBackend();
  const ex = backend.config.experience as Record<string, unknown>;
  // The session cap (default 5000 events) would turn later runs into the cheaper drop path.
  backend.config = { ...backend.config, experience: { ...ex, analytics: { ...(ex.analytics as object), maxEventsPerSession: 100_000 }, recording: { enabled: false } } };
  backend.batchStatus = Array(1000).fill(503); // keep everything queued to measure the queue
  await routes(context, backend);
  await boot(page, { start: {} });
  await waitActive(page);
  await tapCost(page, 200);
  const withEa = await tapCost(page, 1000);
  const trackMs = await page.evaluate(() => {
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) window.EA.experience.track('perf_event', { plan: 'pro' });
    return performance.now() - t0;
  });
  await flush(page);
  const queue = await page.evaluate(
    () =>
      new Promise<{ records: number; bytes: number }>((resolve) => {
        const r = indexedDB.open('bugcapsule-experience');
        r.onsuccess = () => {
          r.result.transaction('queue', 'readonly').objectStore('queue').getAll().onsuccess = (e) => {
            const all = (e.target as IDBRequest<{ size: number }[]>).result;
            resolve({ records: all.length, bytes: all.reduce((s, x) => s + x.size, 0) });
          };
        };
      }),
  );
  const status = await page.evaluate(() => window.EA.experience.status());
  results.mainThread = {
    method: 'median of 5 runs of 1000 synthetic pointerdown/pointerup pairs dispatched on a button (each pair = 1 ui.tap + dead-click watcher), minus the same with Experience Analytics off',
    baselineMsPer1000Taps: +baseline.toFixed(2),
    withAnalyticsMsPer1000Taps: +withEa.toFixed(2),
    addedMsPer1000Taps: +(withEa - baseline).toFixed(2),
    trackMsPer1000Calls: +trackMs.toFixed(2),
  };
  results.queue = { note: 'persisted queue (IndexedDB) after the runs above with the backend failing; bounded by 200 batches / 5 MiB / 3 days', eventsRecorded: status.stats.recorded, eventsSealed: status.stats.sealed, eventsDropped: status.stats.dropped, persistedBatches: queue.records, persistedBytes: queue.bytes, eventsInQueue: status.stats.sealed - status.stats.dropped, bytesPerEvent: +(queue.bytes / Math.max(1, status.stats.sealed - status.stats.dropped)).toFixed(1) };

  save(results);
});

test('overhead: bytes per synthetic session (events and recording)', async ({ page: page2, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'measured on Chromium only');
  test.setTimeout(120_000);
  const results: Record<string, unknown> = {};
  const backend = newBackend();
  await routes(context, backend);
  await boot(page2);
  await waitActive(page2);
  const t0 = Date.now();
  for (let i = 0; i < 20; i++) await page2.click(i % 2 ? '#pay' : '#dead');
  for (const p of ['/shop/cart', '/shop/checkout/payment', '/shop/done']) {
    await page2.evaluate((p) => history.pushState({}, '', p), p);
    await page2.evaluate(() => {
      const d = document.createElement('div');
      d.textContent = 'new content line';
      document.querySelector('main')!.appendChild(d);
    });
    await page2.mouse.wheel(0, 400);
    await page2.waitForTimeout(300);
  }
  for (let i = 0; i < 5; i++) await page2.evaluate(() => window.EA.experience.track('step', { plan: 'pro' }));
  await page2.waitForTimeout(1600);
  await flush(page2);
  await expect.poll(() => backend.chunks.length, { timeout: 10_000 }).toBeGreaterThan(0);
  await flush(page2);
  const seconds = (Date.now() - t0) / 1000;
  const evCount = backend.batches.reduce((s, b) => s + b.body.events.length, 0);
  results.session = {
    scenario: '1 page load, 20 clicks, 3 SPA navigations with DOM changes and scrolls, 5 custom events; recording on (masked DOM)',
    durationSeconds: +seconds.toFixed(1),
    events: evCount,
    batches: backend.batches.length,
    batchWireBytes: backend.wire.batch,
    chunks: backend.chunks.length,
    recordingWireBytes: backend.wire.chunk,
    recordingRawBytes: backend.chunks.reduce((s, c) => s + c.raw.length, 0),
  };
  save(results);
  expect(evCount).toBeGreaterThan(20);
});
