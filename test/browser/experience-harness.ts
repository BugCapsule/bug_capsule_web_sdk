import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { buildSync } from 'esbuild';
import { expect, type BrowserContext, type Page } from '@playwright/test';

// Shared by the Experience Analytics browser specs: synthetic page with canaries and an in-process fake backend.

const here = path.dirname(fileURLToPath(import.meta.url));
export const ORIGIN = 'http://shop.bc.test';
export const BACKEND = 'https://backend.bc.test';
export const INGEST = 'bci_test_key_0123456789abcdefghij';
export const CANARY = 'CANARY-SECRET-7f3a';
/** Every value that must never appear in Experience Analytics bytes (batches and recording chunks). */
export const CANARIES = [CANARY, 'CANARY-PW-hunter2', '492817', '4111 1111 1111 1111', '4111111111111111', '4111-1111-1111-1111', 'Pa55word', 'otp-482913', 'jane@example.com', 'CANARY-TYPED-55', 'CANARY-MASKSEL-11', 'cdn.example', 'token=', 'hunter2'];

let bundle: string | null = null;
const sdkBundle = () =>
  (bundle ??= buildSync({ entryPoints: [path.join(here, 'experience-entry.ts')], bundle: true, write: false, format: 'iife', target: 'es2022' }).outputFiles[0]!.text);

const PAGE = `<!doctype html><html lang="en"><head><title>Checkout ${CANARY}</title>
<style>.x{background:url(https://cdn.example/bg.png?token=${CANARY})} .pay{overflow:hidden} .pay::after{content:"${CANARY}"} body{margin:0} button{width:120px;height:40px;display:block;margin:8px}</style>
</head><body><main>
<h1>Pay now</h1>
<p id="secret-text">Hello ${CANARY} customer</p>
<button id="pay" data-bugcapsule-id="pay-button" class="pay" onclick="document.getElementById('status').textContent='paid'">Pay ${CANARY}</button>
<span id="status"></span>
<button id="dead">Does nothing</button>
<button id="counter" data-bugcapsule-repeatable>+</button>
<a id="lnk" href="/orders/8f3a91c2-4b1e-4c5d-9a77-0123456789ab?token=${CANARY}">order</a>
<form id="f" onsubmit="return false">
  <input id="email" name="email" value="jane@example.com">
  <input id="pw" type="password" value="CANARY-PW-hunter2">
  <input id="otp" autocomplete="one-time-code" value="492817">
  <input id="card" name="cardnumber" value="4111 1111 1111 1111">
  <textarea id="notes">${CANARY} in textarea</textarea>
  <select id="sel"><option>${CANARY} option</option></select>
</form>
<div data-bugcapsule-sensitive id="sens"><span>${CANARY} sensitive</span></div>
<div class="mask-me" id="masksel">CANARY-MASKSEL-11</div>
<img id="img" src="https://cdn.example/p.png?token=${CANARY}" alt="${CANARY}" width="40" height="40">
<iframe id="frame" srcdoc="<p>${CANARY}</p>" width="100" height="50"></iframe>
<canvas id="cv" width="50" height="50"></canvas>
<video id="vid" width="50" height="50"></video>
<svg id="svg" width="20" height="20"><text>${CANARY}</text></svg>
<div style="height:3000px">tall</div>
</main><script src="/sdk.js"></script></body></html>`;

export interface Backend {
  config: Record<string, unknown>;
  batchStatus: number[];
  chunkStatus: number;
  batches: { body: Record<string, any>; raw: string }[];
  chunks: { body: Record<string, any>; raw: string; gzip: boolean }[];
  attempts: string[];
  envelopes: string[];
  requestsAfter: (ms: number) => number;
  log: { at: number; path: string }[];
  batchResponse: Record<string, unknown>;
  wire: { batch: number; chunk: number };
}

export const experienceConfig = (extra: Record<string, unknown> = {}) => ({
  enabled: true,
  version: 1,
  analytics: { sampleRate: 1, flushIntervalSeconds: 300 },
  propertyAllowlist: ['plan'],
  recording: { enabled: true, sampleRate: 1, maskSelectors: ['.mask-me'], maxSessionsPerDevicePerDay: 50 },
  ...extra,
});

export function newBackend(): Backend {
  const log: { at: number; path: string }[] = [];
  return {
    config: { enabled: true, sampleRate: 1, configTtlSeconds: 300, experience: experienceConfig() },
    batchStatus: [],
    chunkStatus: 200,
    batches: [],
    chunks: [],
    attempts: [],
    envelopes: [],
    log,
    requestsAfter: (ms) => log.filter((l) => l.at > ms && l.path.startsWith('/v1/experience')).length,
    batchResponse: { accepted: 1 },
    wire: { batch: 0, chunk: 0 },
  };
}

const cors = { 'access-control-allow-origin': ORIGIN, 'access-control-allow-headers': 'authorization, content-type, content-encoding', 'access-control-allow-methods': 'GET, POST' };

export async function routes(context: BrowserContext, backend: Backend): Promise<void> {
  await context.route(`${ORIGIN}/**`, (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/sdk.js') return route.fulfill({ contentType: 'text/javascript', body: sdkBundle() });
    return route.fulfill({ contentType: 'text/html', body: PAGE });
  });
  await context.route('https://cdn.example/**', (route) => route.fulfill({ status: 404, body: '' }));
  await context.route(`${BACKEND}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const url = new URL(req.url());
    backend.log.push({ at: Date.now(), path: url.pathname });
    const json = (status: number, body: unknown) => route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (url.pathname === '/v1/sdk/config') return json(200, backend.config);
    if (url.pathname === '/v1/capsules') return json(201, { id: 'srv' });
    const headers = await req.allHeaders();
    const raw = req.postDataBuffer() ?? Buffer.alloc(0);
    const gzip = headers['content-encoding'] === 'gzip';
    const text = (gzip ? gunzipSync(raw) : raw).toString('utf8');
    if (url.pathname === '/v1/envelope') {
      backend.envelopes.push(text);
      return json(200, { accepted: 1, rejected: [] });
    }
    if (url.pathname === '/v1/experience/batch') {
      backend.attempts.push(text);
      const status = backend.batchStatus.shift() ?? 200;
      if (status !== 200) return json(status, { code: status === 403 ? 'capture_disabled' : 'unavailable' });
      backend.wire.batch += raw.length;
      backend.batches.push({ body: JSON.parse(text), raw: text });
      return json(200, backend.batchResponse);
    }
    if (url.pathname === '/v1/experience/recording') {
      if (backend.chunkStatus !== 200) return json(backend.chunkStatus, {});
      backend.wire.chunk += raw.length;
      backend.chunks.push({ body: JSON.parse(text), raw: text, gzip });
      return json(200, { stored: true });
    }
    return json(404, {});
  });
}

declare global {
  interface Window {
    BC: typeof import('../../packages/web/src/index.js');
    EA: typeof import('../../packages/web/src/experience/index.js');
  }
}

export async function boot(page: Page, opts: { consent?: { analytics?: boolean; recording?: boolean }; start?: Record<string, unknown>; url?: string } = {}) {
  await page.goto(opts.url ?? `${ORIGIN}/shop/checkout?token=${CANARY}&utm_source=newsletter`);
  await page.evaluate(
    async ({ BACKEND, INGEST, consent, start }) => {
      await window.BC.BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', release: 'shop@1.0.0', backend: { url: BACKEND, ingestKey: INGEST }, consoleBreadcrumbs: false });
      if (consent) window.EA.experience.setConsent(consent);
      await window.EA.experience.start(start as never);
    },
    { BACKEND, INGEST, consent: opts.consent ?? { analytics: true, recording: true }, start: opts.start ?? { recording: { enabled: true } } },
  );
}

export const state = (page: Page) => page.evaluate(() => window.EA.experience.status());
export const waitActive = (page: Page) => expect.poll(async () => (await state(page)).state, { timeout: 10_000 }).toBe('active');
export const flush = (page: Page) => page.evaluate(() => window.EA.experience.flush());
/** Random or clock-derived fields: a short canary such as `4111` can occur in them by chance (QA EA-25 P3-1). */
const GENERATED = new Set(['eventId', 'screenVisitId', 'traceId', 'id', 'anonymousId', 'continuationOf', 'monitoringSid', 'errorEventId', 'capsuleId']);
const CLOCKS = new Set(['ts', 'sentAt', 'startedAt']);
const luhn = (d: string) => [...d].reverse().reduce((sum, c, i) => sum + (i % 2 ? [0, 2, 4, 6, 8, 1, 3, 5, 7, 9][+c]! : +c), 0) % 10 === 0;

/**
 * The batches on the wire for short-canary scans: every key and every string value except the generated
 * ids above (a body that is not JSON is kept whole). `cards` lists integers outside the clock fields that are
 * 13-19 digits and pass Luhn, so a card sent as a number is still caught.
 */
export function wireScan(attempts: string[]): { text: string; cards: string[] } {
  const parts: string[] = [];
  const cards: string[] = [];
  const walk = (v: unknown, key: string): void => {
    if (typeof v === 'string') {
      if (!GENERATED.has(key)) parts.push(v);
    } else if (typeof v === 'number') {
      const d = String(Math.abs(v));
      if (!CLOCKS.has(key) && /^\d{13,19}$/.test(d) && luhn(d)) cards.push(`${key}=${v}`);
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x, key);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        parts.push(k);
        walk(x, k);
      }
    }
  };
  for (const a of attempts) {
    try {
      walk(JSON.parse(a), '');
    } catch {
      parts.push(a);
    }
  }
  return { text: parts.join('\n'), cards };
}

export const events = (b: Backend) => b.batches.flatMap((x) => x.body.events as Record<string, any>[]).sort((a, c) => a.seq - c.seq);
export const ofType = (b: Backend, type: string) => events(b).filter((e) => e.type === type);
