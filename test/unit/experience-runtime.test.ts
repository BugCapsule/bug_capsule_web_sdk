import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { BugCapsule } from '../../packages/web/src/bugcapsule.js';
import { experience } from '../../packages/web/src/experience/index.js';
import { MemoryKeyValue } from '../../packages/web/src/experience/session.js';
import { MemoryEaStore } from '../../packages/web/src/experience/store.js';
import { classify, type EaSendResult, type EaTransport } from '../../packages/web/src/experience/transport.js';
import type { EaBatch } from '../../packages/web/src/experience/protocol.js';
import { parseRemoteConfig, type BugCapsuleTransport } from '../../packages/web/src/remote-config.js';
import { MemoryStorage } from '../../packages/web/src/storage/idb.js';
import type { BugCapsuleConfig, UploadResult } from '../../packages/web/src/types.js';

const CANARY = 'CANARY-SECRET-7f3a';
const EXPERIENCE = { enabled: true, version: 3, analytics: { sampleRate: 1 }, identity: { enabled: true }, propertyAllowlist: ['plan', 'card'] };

class CoreTransport implements BugCapsuleTransport {
  config: Record<string, unknown> = { enabled: true, sampleRate: 1, experience: EXPERIENCE };
  configStatus = 200;
  envelopes: string[] = [];
  capsules = 0;
  /** Holds the config response (remote config pending) until resolved. */
  gate: Promise<void> | null = null;
  async fetchConfig() {
    if (this.gate) await this.gate;
    if (this.configStatus !== 200) return { ok: false as const, message: `HTTP ${this.configStatus}`, status: this.configStatus };
    return { ok: true as const, config: parseRemoteConfig(this.config, Date.now()) };
  }
  async upload(): Promise<UploadResult> {
    this.capsules++;
    return { status: 'uploaded', serverId: 's' };
  }
  async sendEnvelope(json: string): Promise<UploadResult> {
    this.envelopes.push(json);
    return { status: 'uploaded' };
  }
}

class EaFake implements EaTransport {
  batches: EaBatch[] = [];
  raw: string[] = [];
  chunks: Record<string, any>[] = [];
  next: EaSendResult[] = [];
  respond: Record<string, unknown> = { accepted: 1 };
  calls = 0;
  async sendBatch(json: string): Promise<EaSendResult> {
    this.calls++;
    const r = this.next.shift();
    if (r) return r;
    this.raw.push(json);
    this.batches.push(JSON.parse(json) as EaBatch);
    return { status: 'ok', json: this.respond };
  }
  async sendChunk(bytes: Uint8Array): Promise<EaSendResult> {
    this.calls++;
    this.chunks.push(JSON.parse(gunzipSync(bytes).toString('utf8')));
    return { status: 'ok', json: {} };
  }
  events() {
    return this.batches.flatMap((b) => b.events);
  }
}

let local: MemoryKeyValue;
let store: MemoryEaStore;

async function boot(opts: { core?: CoreTransport; ea?: EaFake; consent?: boolean; config?: Partial<BugCapsuleConfig>; random?: () => number } = {}) {
  const core = opts.core ?? new CoreTransport();
  const ea = opts.ea ?? new EaFake();
  local = new MemoryKeyValue();
  store = new MemoryEaStore();
  BugCapsule.setTestOverrides({ storage: new MemoryStorage(), transport: core, random: () => 0.01, bridge: null });
  experience.setTestOverrides({ store, transport: ea, local, tab: new MemoryKeyValue(), random: opts.random ?? (() => 0.5), loadRecorder: async () => null });
  if (opts.consent !== false) experience.setConsent({ analytics: true });
  await BugCapsule.init({ appVersion: '1.0.0', appBuild: '7', mode: 'qa', release: 'shop@1.0.0+7', consoleBreadcrumbs: false, ...opts.config });
  return { core, ea };
}

const until = async (cond: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

afterEach(async () => {
  await experience.resetForTest();
  experience.setTestOverrides(undefined);
  await BugCapsule.resetForTest();
  BugCapsule.setTestOverrides(undefined);
});

describe('experience: consent and opt-in (R1-SET-05/06)', () => {
  it('without the analytics purpose nothing is captured or sent', async () => {
    const { ea } = await boot({ consent: false });
    await experience.start();
    await new Promise((r) => setTimeout(r, 30));
    experience.track('checkout_started');
    await experience.flush();
    assert.equal(experience.status().state, 'consent_required');
    assert.equal(ea.calls, 0);
    assert.deepEqual(await experience.pending(), { batches: 0, chunks: 0, buffered: 0 });
  });

  it('with consent and an enabled project: batches follow the contract envelope', async () => {
    const { ea } = await boot();
    await experience.start();
    await until(() => experience.status().state === 'active');
    experience.track('checkout_started', { plan: 'pro', step: 1, note: CANARY });
    experience.outcome('payment', 'success', { value: 20, currency: 'EUR' });
    await experience.flush();
    const b = { ...ea.batches.at(-1)!, events: ea.events() };
    assert.equal(b.schema, 1);
    assert.equal(b.platform, 'web');
    assert.equal(b.release, 'shop@1.0.0+7');
    assert.equal(b.environment, 'qa');
    assert.ok(b.sentAt > 0);
    assert.equal(b.session.sampling.analytics.rate, 1);
    assert.equal(b.session.sampling.recording.state, 'disabled');
    assert.equal(b.session.configVersion, 3);
    assert.equal(b.session.device.os !== undefined, true);
    assert.deepEqual(b.events.map((e) => e.type), ['session.start', 'custom', 'outcome']);
    assert.deepEqual(b.events.map((e) => e.seq), [0, 1, 2]);
    assert.deepEqual(b.events[1]!.props, { plan: 'pro', step: 1, name: 'checkout_started' });
    assert.deepEqual(b.events[2]!.props, { value: 20, currency: 'EUR', name: 'payment', status: 'success', trusted: false });
    assert.ok(ea.raw.every((r) => !r.includes(CANARY)));
    assert.ok(new Set(ea.batches.map((x) => x.session.id)).size === 1, 'one session');
    for (const e of b.events) assert.match(e.eventId, /^[0-9a-f-]{36}$/);
  });

  it('withdrawing analytics consent purges queued events and stops sending at once', async () => {
    const { ea } = await boot();
    await experience.start();
    await until(() => experience.status().state === 'active');
    await experience.flush(); // the activation batch (session.start) goes out first
    ea.next = [{ status: 'retry', code: 'offline' }];
    experience.track('a');
    await experience.flush();
    assert.equal((await experience.pending()).batches, 1, 'queued while offline');
    experience.track('b');
    experience.setConsent({ analytics: false });
    assert.equal(experience.status().state, 'consent_required');
    assert.deepEqual(await experience.pending(), { batches: 0, chunks: 0, buffered: 0 });
    const calls = ea.calls;
    experience.track('c');
    await experience.flush();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ea.calls, calls, 'no request after withdrawal');
    assert.equal(local.getItem('bugcapsule:bugcapsule:ea.session'), null, 'the session is gone');
  });

  it('BugCapsule.setCollectionEnabled(false) also stops and purges Experience Analytics', async () => {
    const { ea } = await boot();
    await experience.start();
    await until(() => experience.status().state === 'active');
    await experience.flush(); // the activation batch (session.start) goes out first
    ea.next = [{ status: 'retry', code: 'offline' }];
    experience.track('a');
    await experience.flush();
    await BugCapsule.setCollectionEnabled(false);
    assert.equal(experience.status().state, 'collection_disabled');
    assert.equal((await experience.pending()).batches, 0);
  });

  it('re-enabling collection after a withdrawal applies from the next load, as on Android/iOS (QA W-1)', async () => {
    const { ea } = await boot();
    await experience.start();
    await until(() => experience.status().state === 'active');
    await experience.flush();
    await BugCapsule.setCollectionEnabled(false);
    await BugCapsule.setCollectionEnabled(true);
    assert.equal(BugCapsule.collectionEnabled(), true);
    experience.engine!.evaluate(); // what a new remote config would trigger
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(experience.status().state, 'collection_disabled', 'stays off for this page');
    const calls = ea.calls;
    experience.track('after_reenable');
    await experience.flush();
    assert.equal(ea.calls, calls, 'nothing captured or sent in this page');
    // Next load: the persisted choice (on) applies.
    await experience.resetForTest();
    await BugCapsule.resetForTest();
    const next = await boot({ ea });
    await experience.start();
    await until(() => experience.status().state === 'active');
    experience.track('next_load');
    await experience.flush();
    await experience.flush();
    assert.ok(next.ea.events().some((e) => e.type === 'custom' && e.props!.name === 'next_load'));
    assert.ok(!next.ea.events().some((e) => e.type === 'custom' && e.props!.name === 'after_reenable'), 'nothing from the withdrawn page');
  });

  it('a page that started with collection off starts Experience Analytics when it is switched on (like capsule capture)', async () => {
    await boot({ config: { collectionEnabled: false } });
    await experience.start();
    await until(() => experience.status().state === 'collection_disabled');
    await BugCapsule.setCollectionEnabled(true);
    await until(() => experience.status().state === 'active');
  });

  it('events captured before the config arrives are dropped when the project has it off', async () => {
    const core = new CoreTransport();
    core.config = { enabled: true, sampleRate: 1 };
    const { ea } = await boot({ core });
    await experience.start();
    experience.track('early');
    await until(() => experience.status().state === 'disabled');
    await experience.flush();
    assert.equal(ea.calls, 0);
  });
});

describe('experience: kill switch and server directives (R1-SET-04)', () => {
  it('remote experience.enabled=false stops and purges', async () => {
    const { core, ea } = await boot();
    await experience.start();
    await until(() => experience.status().state === 'active');
    await experience.flush(); // the activation batch (session.start) goes out first
    ea.next = [{ status: 'retry', code: 'offline' }];
    experience.track('a');
    await experience.flush();
    assert.equal((await experience.pending()).batches, 1);
    core.config = { enabled: true, experience: { ...EXPERIENCE, enabled: false } };
    await BugCapsule.refreshRemoteConfig();
    await until(() => experience.status().state === 'disabled');
    assert.equal((await experience.pending()).batches, 0);
  });

  it('the global kill switch (enabled:false) stops Experience Analytics too', async () => {
    const { core } = await boot();
    await experience.start();
    await until(() => experience.status().state === 'active');
    core.config = { enabled: false, experience: EXPERIENCE };
    await BugCapsule.refreshRemoteConfig();
    await until(() => experience.status().state === 'disabled');
  });

  it('403 capture_disabled from the batch endpoint stops and purges; 404 disables for the page and keeps the queue', async () => {
    const { ea } = await boot();
    await experience.start();
    await until(() => experience.status().state === 'active');
    await experience.flush(); // the activation batch (session.start) goes out first
    ea.next = [{ status: 'disabled', code: 'capture_disabled' }];
    experience.track('a');
    await experience.flush();
    assert.equal(experience.status().state, 'disabled');
    assert.equal((await experience.pending()).batches, 0);

    await experience.resetForTest();
    await BugCapsule.resetForTest();
    const ea2 = new EaFake();
    await boot({ ea: ea2 });
    await experience.start();
    await until(() => experience.status().state === 'active');
    await experience.flush();
    ea2.next = [{ status: 'unsupported', code: 'HTTP 404' }];
    experience.track('b');
    await experience.flush();
    assert.equal(experience.status().state, 'unsupported');
    assert.equal((await store.list('batch')).length, 1, 'kept for a backend that gains support');
  });

  it('HTTP status table of the batch endpoint, through the real classifier (D41)', async () => {
    type Row = { status: number; body?: Record<string, unknown>; headers?: Record<string, string>; expect: 'retry' | 'drop' | 'stop_purge' | 'off_keep'; minBackoffMs?: number };
    const rows: Row[] = [
      { status: 401, body: { code: 'unauthorized' }, expect: 'retry', minBackoffMs: 800 },
      { status: 403, body: { code: 'capture_disabled' }, expect: 'stop_purge' },
      { status: 404, body: { code: 'not_found' }, expect: 'off_keep' },
      { status: 408, expect: 'retry' },
      { status: 409, body: { code: 'conflict', reason: 'seq_conflict' }, expect: 'drop' },
      { status: 413, body: { code: 'payload_too_large' }, expect: 'drop' },
      { status: 422, body: { code: 'validation_failed' }, expect: 'drop' },
      { status: 429, headers: { 'retry-after': '120' }, expect: 'retry', minBackoffMs: 120_000 },
      { status: 500, expect: 'retry' },
      { status: 503, headers: { 'retry-after': '60' }, expect: 'retry', minBackoffMs: 60_000 },
      { status: 507, body: { code: 'quota_exceeded', reason: 'recording_budget' }, expect: 'drop' },
    ];
    for (const row of rows) {
      const ea = new EaFake();
      await boot({ ea });
      await experience.start();
      await until(() => experience.status().state === 'active');
      await experience.flush(); // the activation batch goes out first
      const answer = await classify(new Response(JSON.stringify(row.body ?? {}), { status: row.status, headers: row.headers ?? {} }));
      ea.next = [answer];
      experience.track('probe');
      await experience.flush();
      const queued = (await store.list('batch')).length;
      const st = experience.status();
      const label = `HTTP ${row.status}`;
      if (row.expect === 'retry') {
        assert.equal(st.state, 'active', label);
        assert.equal(queued, 1, `${label}: kept for a retry`);
        assert.ok(experience.engine!.backoffMs('batch') >= (row.minBackoffMs ?? 800) - 500, `${label}: backoff ${experience.engine!.backoffMs('batch')}`);
      } else if (row.expect === 'drop') {
        assert.equal(st.state, 'active', label);
        assert.equal(queued, 0, `${label}: the batch is dropped`);
        assert.equal(st.stats.rejected, 1, label);
        experience.track('next');
        await experience.flush();
        assert.ok(ea.events().some((e) => e.type === 'custom' && e.props!.name === 'next'), `${label}: later batches still go`);
      } else if (row.expect === 'stop_purge') {
        assert.equal(st.state, 'disabled', label);
        assert.equal(queued, 0, label);
      } else {
        assert.equal(st.state, 'unsupported', label);
        assert.equal(queued, 1, `${label}: queue kept`);
      }
      await experience.resetForTest();
      experience.setTestOverrides(undefined);
      await BugCapsule.resetForTest();
      BugCapsule.setTestOverrides(undefined);
    }
  });

  it('server "session.recording: stop" and a newer configVersion are honoured', async () => {
    const { ea } = await boot();
    let refreshed = 0;
    await experience.start();
    await until(() => experience.status().state === 'active');
    await experience.flush();
    const real = BugCapsule.refreshRemoteConfig;
    ea.respond = { accepted: 1, session: { recording: 'stop' }, configVersion: 9 };
    const rt = (await import('../../packages/web/src/bugcapsule.js')).activeRuntime()!;
    const refresh = rt.remote!.refresh.bind(rt.remote);
    rt.remote!.refresh = () => {
      refreshed++;
      return refresh();
    };
    experience.track('a');
    await experience.flush();
    await experience.flush();
    await until(() => refreshed >= 1);
    assert.equal(refreshed, 1, 'a newer configVersion triggers one config refresh');
    void real;
  });
});

describe('experience: offline queue bounds (R1-CAP-07)', () => {
  it('oldest batches are evicted at the bound and the drop count travels in the next batch', async () => {
    const ea = new EaFake();
    let clock = Date.now();
    const core = new CoreTransport();
    local = new MemoryKeyValue();
    store = new MemoryEaStore();
    BugCapsule.setTestOverrides({ storage: new MemoryStorage(), transport: core, random: () => 0.01, bridge: null });
    experience.setTestOverrides({ store, transport: ea, local, tab: new MemoryKeyValue(), now: () => clock, random: () => 0.5, loadRecorder: async () => null });
    experience.setConsent({ analytics: true });
    await BugCapsule.init({ appVersion: '1.0.0', mode: 'qa' });
    await experience.start({ queue: { maxBatches: 2 } });
    await until(() => experience.status().state === 'active');
    await experience.flush();
    ea.next = Array.from({ length: 10 }, () => ({ status: 'retry' as const, code: 'offline' }));
    for (const n of ['a', 'b', 'c', 'd']) {
      experience.track(n);
      await experience.flush();
      clock += 60_000; // past the backoff (2-16 s here), within the session timeout
    }
    assert.equal((await store.list('batch')).length, 2, 'bounded');
    assert.ok(experience.status().stats.dropped >= 2);
    ea.next = [];
    experience.track('online_again');
    await experience.flush();
    await experience.flush();
    // Top-level `dropped` is a delta; the delivered batches add up to what the device lost.
    // An eviction while sealing a batch is carried by the batch after it.
    experience.track('later');
    await experience.flush();
    const reported = ea.batches.reduce((n, b) => n + ((b as unknown as { dropped?: number }).dropped ?? 0), 0);
    assert.ok(reported >= 2, `dropped reported: ${reported}`);
    assert.equal(reported, experience.status().stats.dropped, 'every lost event is reported exactly once');
    assert.equal(ea.batches.some((b) => 'dropped' in (b.session as object)), false, 'not inside session');
  });
});

describe('experience: identity isolation (§5.10)', () => {
  it('userId is sent only when the project turned identity on; an account switch still starts a new session', async () => {
    const core = new CoreTransport();
    core.config = { enabled: true, experience: { ...EXPERIENCE, identity: { enabled: false } } };
    const { ea } = await boot({ core });
    await experience.start();
    await until(() => experience.status().state === 'active');
    experience.identify('user-A');
    const first = experience.status().sessionId;
    experience.identify('user-B');
    await experience.flush();
    assert.notEqual(experience.status().sessionId, first, 'users are never merged');
    assert.ok(ea.batches.length > 0);
    assert.ok(ea.batches.every((b) => b.session.userId === undefined), 'no user id without identity');
    assert.ok(ea.batches.every((b) => b.session.consent.analytics === 'granted' && b.session.consent.recording === 'unknown'));
  });

  it('reset: the previous identity keeps its events, the new session never gets them', async () => {
    const { ea } = await boot();
    await experience.start();
    await until(() => experience.status().state === 'active');
    experience.track('anonymous_before');
    experience.identify('user-A');
    experience.track('as_a');
    const first = experience.status().sessionId;
    experience.reset();
    experience.track('after_reset');
    await experience.flush();
    const second = experience.status().sessionId;
    assert.notEqual(first, second);
    const bySession = new Map<string, EaBatch[]>();
    for (const b of ea.batches) bySession.set(b.session.id, [...(bySession.get(b.session.id) ?? []), b]);
    const a = bySession.get(first!)!;
    const c = bySession.get(second!)!;
    const names = (bs: EaBatch[]) =>
      bs
        .flatMap((b) => b.events)
        .sort((x, y) => x.seq - y.seq)
        .map((e) => (e.type === 'custom' ? `custom:${e.props!.name}` : e.type));
    assert.deepEqual(names(a), ['session.start', 'custom:anonymous_before', 'identity.identify', 'custom:as_a', 'identity.reset', 'session.end']);
    assert.deepEqual(names(c), ['session.start', 'custom:after_reset']);
    assert.equal(a.find((b) => b.events.some((e) => e.type === 'custom' && e.props!.name === 'anonymous_before'))!.session.userId, undefined, 'identify links forward only (D6)');
    assert.equal(a.find((b) => b.events.some((e) => e.type === 'identity.identify'))!.session.userId, 'user-A');
    assert.ok(c.every((b) => b.session.userId === undefined), 'nothing carries over after reset');
    assert.notEqual(a[0]!.session.anonymousId, c[0]!.session.anonymousId, 'reset rotates the device id');
    assert.equal(names(a).includes('custom:after_reset'), false);
  });

  it('identify(B) while A is identified is an account switch: new session, A and B never merged', async () => {
    const { ea } = await boot();
    await experience.start();
    await until(() => experience.status().state === 'active');
    experience.identify('user-A');
    const s1 = experience.status().sessionId;
    experience.identify('user-A');
    assert.equal(experience.status().sessionId, s1, 'same user: same session');
    experience.identify('user-B');
    const s2 = experience.status().sessionId;
    assert.notEqual(s1, s2);
    experience.track('as_b');
    await experience.flush();
    for (const b of ea.batches) {
      if (b.session.id === s1) assert.ok(b.session.userId === 'user-A' || b.session.userId === undefined);
      if (b.session.id === s2) assert.equal(b.session.userId, 'user-B');
    }
    assert.ok(ea.batches.some((b) => b.session.id === s2 && b.events.some((e) => e.props?.name === 'as_b')));
  });
});

describe('experience: identify while the config is pending (D39)', () => {
  const names = (bs: EaBatch[]) =>
    bs
      .flatMap((b) => b.events.map((e) => ({ e, userId: b.session.userId })))
      .sort((x, y) => x.e.seq - y.e.seq)
      .map(({ e, userId }) => `${e.type === 'custom' ? `custom:${e.props!.name}` : e.type}@${userId ?? '-'}`);

  it('earlier events are never stamped; identity.identify is emitted at its position', async () => {
    const core = new CoreTransport();
    let release!: () => void;
    core.gate = new Promise<void>((r) => (release = r));
    const { ea } = await boot({ core });
    await experience.start();
    assert.equal(experience.status().state, 'pending');
    experience.track('before');
    experience.identify('user-A');
    experience.track('after');
    release();
    await until(() => experience.status().state === 'active');
    await experience.flush();
    assert.deepEqual(names(ea.batches), ['session.start@-', 'custom:before@-', 'identity.identify@user-A', 'custom:after@user-A']);
  });

  it('identify before consent: applied with its event when capture starts', async () => {
    const { ea } = await boot({ consent: false });
    await experience.start();
    experience.identify('user-A');
    experience.setConsent({ analytics: true });
    await until(() => experience.status().state === 'active');
    experience.track('x');
    await until(async () => {
      await experience.flush();
      return names(ea.batches).some((n) => n.startsWith('custom:x'));
    });
    const seen = names(ea.batches);
    assert.ok(seen.includes('identity.identify@user-A'), seen.join(','));
    assert.ok(seen.includes('custom:x@user-A'), seen.join(','));
  });

  it('reset while pending: the previous identity is not carried over (waiting events dropped, device id rotated)', async () => {
    const core = new CoreTransport();
    let release!: () => void;
    core.gate = new Promise<void>((r) => (release = r));
    const { ea } = await boot({ core });
    await experience.start();
    experience.identify('user-A');
    experience.track('as_a');
    const anon = local.getItem('bugcapsule:bugcapsule:ea.anon');
    experience.reset();
    experience.track('after_reset');
    release();
    await until(() => experience.status().state === 'active');
    await experience.flush();
    assert.deepEqual(names(ea.batches), ['session.start@-', 'custom:after_reset@-']);
    assert.notEqual(ea.batches[0]!.session.anonymousId, anon);
  });
});

describe('experience: sampling and compatibility', () => {
  it('analytics sampled out: nothing sent; the decision is stored for the session', async () => {
    const core = new CoreTransport();
    core.config = { enabled: true, experience: { ...EXPERIENCE, analytics: { sampleRate: 0.2 } } };
    const { ea } = await boot({ core, random: () => 0.9 });
    await experience.start();
    await until(() => experience.status().state === 'sampled_out');
    experience.track('x');
    await experience.flush();
    assert.equal(ea.calls, 0);
  });

  it('with Experience Analytics never started, capsules and monitoring are byte-for-byte the same path', async () => {
    const core = new CoreTransport();
    const { ea } = await boot({ core, consent: false });
    BugCapsule.reportError(new TypeError('price is null'));
    await until(() => core.capsules === 1);
    await BugCapsule.flush(2000);
    assert.ok(core.envelopes.some((e) => e.includes('"type":"event"')));
    assert.ok(core.envelopes.every((e) => !e.includes('screenVisitId') && !e.includes('anonymousId')), 'no Experience Analytics data in envelopes');
    assert.equal(ea.calls, 0);
  });

  it('errors are linked to the monitoring event and the capsule', async () => {
    const core = new CoreTransport();
    const { ea } = await boot({ core });
    await experience.start();
    await until(() => experience.status().state === 'active');
    BugCapsule.reportError(new TypeError('price is null'));
    await until(() => core.capsules === 1);
    await BugCapsule.flush(2000);
    await experience.flush();
    const err = ea.events().find((e) => e.type === 'error')!;
    assert.ok(err, 'error event recorded');
    assert.equal(err.props!.handled, true);
    const monitoringIds = core.envelopes.map((e) => JSON.parse(e.split('\n')[0]!).event_id ?? JSON.parse(e).items?.[0]?.payload?.eventId).filter(Boolean);
    assert.ok(err.errorEventId && core.envelopes.some((e) => e.includes(err.errorEventId!)), `errorEventId ${err.errorEventId} links to a sent event (${monitoringIds.length})`);
    assert.ok(err.capsuleId, 'the capsule id is linked');
    assert.ok(!JSON.stringify(err).includes('price is null'), 'no message text in the analytics event');
  });

  it('stop() purges queued data; status reports off', async () => {
    const { ea } = await boot();
    await experience.start();
    await until(() => experience.status().state === 'active');
    await experience.flush(); // the activation batch (session.start) goes out first
    ea.next = [{ status: 'retry', code: 'offline' }];
    experience.track('a');
    await experience.flush();
    assert.equal((await store.list('batch')).length, 1);
    experience.stop();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal((await store.list('batch')).length, 0);
    assert.equal(experience.status().state, 'off');
  });

  it('clearLocalData deletes queued Experience Analytics data and the device id', async () => {
    const { ea } = await boot();
    await experience.start();
    await until(() => experience.status().state === 'active');
    const anon = local.getItem('bugcapsule:bugcapsule:ea.anon');
    assert.ok(anon);
    ea.next = [{ status: 'retry', code: 'offline' }];
    experience.track('a');
    await experience.flush();
    await BugCapsule.clearLocalData();
    await until(async () => (await store.list('batch')).length === 0);
    assert.notEqual(local.getItem('bugcapsule:bugcapsule:ea.anon'), anon);
  });

  it('invalid API input is dropped with a debug message, never thrown into the app', async () => {
    await boot();
    await experience.start();
    await until(() => experience.status().state === 'active');
    assert.doesNotThrow(() => {
      experience.track('');
      experience.track('bad\nname');
      experience.track('ok', 'x' as never);
      experience.outcome('pay', 'maybe' as never);
      experience.identify('' as never);
      experience.identify(42 as never);
      experience.setScreenName(null as never);
    });
  });
});

// EA-51b N1: `stop()`, `clearLocalData()` and consent withdrawal delete Experience Analytics data on the device also on
// a page where `experience.start()` did not run (or has not finished); N2: records over their age limit are deleted
// when Experience Analytics starts and are never sent.
describe('experience: deletion without an engine and queue age (EA-51b N1, N2)', () => {
  const K = (k: string) => `bugcapsule:bugcapsule:ea.${k}`;
  const rec = (id: string, ageMs: number, kind: 'batch' | 'chunk' = 'batch') => ({ id, kind, createdAt: Date.now() - ageMs, sessionId: 's-old', size: 2, body: new TextEncoder().encode('{}') });
  const LIMITS = { maxCount: 200, maxBytes: 5 * 1024 * 1024, maxAgeMs: 30 * 86_400_000 };
  const seed = async () => {
    for (const k of ['stash', 'session', 'anon', 'consent.analytics']) local.setItem(K(k), k === 'anon' ? '00000000-0000-4000-8000-000000000001' : k === 'consent.analytics' ? '1' : `{"userId":"USER-RAW-N1"}`);
    await store.put(rec('000000000000001_batch_a', 1000), LIMITS, Date.now());
  };
  /** A global localStorage / sessionStorage (the core purge uses the browser's storages). */
  const globals = () => {
    const l = new MemoryKeyValue();
    const s = new MemoryKeyValue();
    Object.assign(globalThis, { localStorage: l, sessionStorage: s });
    return { l, s, restore: () => { delete (globalThis as Record<string, unknown>)['localStorage']; delete (globalThis as Record<string, unknown>)['sessionStorage']; } };
  };

  it('stop() with no engine on this page deletes the queue, the unload stash (raw user id) and the session; the device id and consent stay', async () => {
    await boot();
    await seed();
    experience.stop();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal((await store.list('batch')).length, 0);
    assert.equal(local.getItem(K('stash')), null);
    assert.equal(local.getItem(K('session')), null);
    assert.ok(local.getItem(K('anon')), 'the device id stays, as with stop() on a running engine');
    assert.equal(local.getItem(K('consent.analytics')), '1');
    assert.equal(experience.status().state, 'off');
  });

  it('stop() right after an un-awaited start() wins: nothing is captured, sent or left queued', async () => {
    const core = new CoreTransport();
    let open!: () => void;
    core.gate = new Promise((r) => (open = r));
    const { ea } = await boot({ core });
    const started = experience.start();
    experience.track('after_start');
    experience.stop();
    open();
    await started;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(experience.status().state, 'off');
    await experience.flush();
    assert.equal(ea.calls, 0);
    assert.equal((await store.list('batch')).length, 0);
    assert.equal(local.getItem(K('stash')), null);
  });

  it('BugCapsule.clearLocalData() with no engine on this page deletes the stash, session and device id (after and before init)', async () => {
    const g = globals();
    try {
      await boot();
      for (const kv of [g.l, g.s]) for (const k of ['stash', 'session', 'anon']) kv.setItem(K(k), 'x');
      g.l.setItem(K('consent.analytics'), '1');
      await BugCapsule.clearLocalData();
      for (const kv of [g.l, g.s]) for (const k of ['stash', 'session', 'anon']) assert.equal(kv.getItem(K(k)), null, k);
      assert.equal(g.l.getItem(K('consent.analytics')), '1', 'consent is kept');
      await BugCapsule.resetForTest();
      for (const k of ['stash', 'session', 'anon']) g.l.setItem(K(k), 'x');
      await BugCapsule.clearLocalData();
      for (const k of ['stash', 'session', 'anon']) assert.equal(g.l.getItem(K(k)), null, `${k} before init`);
    } finally {
      g.restore();
    }
  });

  it('BugCapsule.clearLocalData() with a running engine leaves deletion to the engine (no direct purge of its keys)', async () => {
    const g = globals();
    try {
      await boot();
      await experience.start();
      await until(() => experience.status().state === 'active');
      g.l.setItem(K('anon'), 'kept-by-core');
      await BugCapsule.clearLocalData();
      assert.equal(g.l.getItem(K('anon')), 'kept-by-core', 'the engine owns its storage (here the test KeyValue)');
    } finally {
      g.restore();
    }
  });

  it('a batch over its age limit is deleted when Experience Analytics starts and is never sent; a fresh one is sent', async () => {
    local = new MemoryKeyValue();
    store = new MemoryEaStore();
    await store.put(rec('000000000000001_batch_old', 4 * 86_400_000), LIMITS, Date.now());
    await store.put(rec('000000000000002_batch_new', 60_000), LIMITS, Date.now());
    await store.put(rec('000000000000003_chunk_old', 2 * 86_400_000, 'chunk'), LIMITS, Date.now());
    const sent: string[] = [];
    const ea = new EaFake();
    const orig = ea.sendBatch.bind(ea);
    ea.sendBatch = async (json: string) => {
      sent.push(json);
      return json === '{}' ? { status: 'ok', json: {} } : orig(json);
    };
    BugCapsule.setTestOverrides({ storage: new MemoryStorage(), transport: new CoreTransport(), random: () => 0.01, bridge: null });
    experience.setTestOverrides({ store, transport: ea, local, tab: new MemoryKeyValue(), random: () => 0.5, loadRecorder: async () => null });
    experience.setConsent({ analytics: true });
    await BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', consoleBreadcrumbs: false });
    await experience.start();
    await until(() => experience.status().state === 'active');
    await experience.flush();
    await until(async () => !(await store.list('batch')).some((r) => r.id.endsWith('_old')));
    assert.deepEqual((await store.list('chunk')).map((r) => r.id), []);
    assert.equal(sent.filter((j) => j === '{}').length, 1, 'only the fresh queued batch is sent');
  });

  // EA-36d L-1: the second start() used to join the first one's promise, which the stop() had cancelled.
  it('start(); stop(); start() with no await in between: the second start() starts, once (L-1)', async () => {
    const core = new CoreTransport();
    let open!: () => void;
    core.gate = new Promise((r) => (open = r));
    const { ea } = await boot({ core });
    const first = experience.start();
    experience.track('before_stop');
    experience.stop();
    const second = experience.start();
    const third = experience.start();
    open();
    assert.equal((await first).state, 'off', 'the cancelled start() does not start');
    await Promise.all([second, third]);
    await until(() => experience.status().state === 'active');
    experience.track('after_restart');
    await experience.flush();
    await experience.flush();
    const names = ea.events().filter((e) => e.type === 'custom').map((e) => e.props!.name);
    assert.deepEqual(names, ['after_restart'], 'only events after the second start() are sent');
    assert.equal(ea.events().filter((e) => e.type === 'session.start').length, 1, 'one engine, one session');
    experience.stop();
    assert.equal(experience.status().state, 'off');
  });

  // EA-36d L-2: the unload stash follows the queue's age rule; a stash event over the batch age limit is never sent.
  it('an unload stash event older than the batch age limit is deleted, never sent (raw user id included); a fresh one is sent (L-2)', async () => {
    const first = await boot();
    await experience.start();
    await until(() => experience.status().state === 'active');
    experience.track('template');
    await experience.flush();
    await experience.flush();
    const batch = first.ea.batches.find((b) => b.events.some((e) => e.type === 'custom'))!;
    const template = batch.events.find((e) => e.type === 'custom')!;
    await experience.resetForTest();
    await BugCapsule.resetForTest();
    const { ea } = await boot();
    const ev = (name: string, ageMs: number, n: number) => ({ ...template, eventId: `00000000-0000-4000-8000-00000000000${n}`, ts: Date.now() - ageMs, props: { name } });
    const day = 86_400_000;
    local.setItem(
      K('stash'),
      JSON.stringify([
        { block: { ...batch.session, id: '11111111-1111-4111-8111-111111111111', userId: 'USER-RAW-L2' }, events: [ev('stash_old', 4 * day, 1)] },
        { block: { ...batch.session, id: '22222222-2222-4222-8222-222222222222', userId: 'USER-RAW-L2B' }, events: [ev('stash_old_too', 3 * day + 60_000, 2), ev('stash_mixed_fresh', 60_000, 3)] },
        { block: { ...batch.session, id: '33333333-3333-4333-8333-333333333333' }, events: [ev('stash_fresh', 60_000, 4)] },
      ]),
    );
    await experience.start();
    await until(() => experience.status().state === 'active');
    await until(() => local.getItem(K('stash')) === null);
    await experience.flush();
    await experience.flush();
    const names = ea.events().filter((e) => e.type === 'custom').map((e) => e.props!.name);
    assert.ok(names.includes('stash_fresh') && names.includes('stash_mixed_fresh'), `fresh stash events are sent: ${names}`);
    assert.ok(!names.includes('stash_old') && !names.includes('stash_old_too'), `expired stash events are never sent: ${names}`);
    assert.ok(!ea.raw.some((j) => j.includes('USER-RAW-L2"')), 'an entry with only expired events is not sent at all (no raw user id)');
    assert.equal((await store.list('batch')).length, 0, 'nothing expired left queued');
  });

  // EA-36d T-3 (mutants L4, L5): a batch that ages past its limit while Experience Analytics runs is never sent,
  // also when it is between one and two limits old and no write evicted it first.
  it('a queued batch that ages past the age limit during a run is never sent (T-3)', async () => {
    let clock = Date.now();
    const ea = new EaFake();
    local = new MemoryKeyValue();
    store = new MemoryEaStore();
    BugCapsule.setTestOverrides({ storage: new MemoryStorage(), transport: new CoreTransport(), random: () => 0.01, bridge: null });
    experience.setTestOverrides({ store, transport: ea, local, tab: new MemoryKeyValue(), random: () => 0.5, loadRecorder: async () => null, now: () => clock });
    experience.setConsent({ analytics: true });
    await BugCapsule.init({ appVersion: '1.0.0', mode: 'qa', consoleBreadcrumbs: false });
    await experience.start({ queue: { maxAgeMs: 600_000 } });
    await until(() => experience.status().state === 'active');
    await experience.flush(); // the activation batch goes out first
    ea.next = [{ status: 'retry', code: 'offline' }];
    experience.track('aged_in_run');
    await experience.flush();
    assert.equal((await experience.pending()).batches, 1, 'queued while offline');
    const sent = ea.batches.length;
    clock += 900_000; // 1.5 times the limit, past the retry backoff; no new write evicts it
    await experience.flush();
    await new Promise((r) => setTimeout(r, 30));
    await experience.flush();
    assert.equal(ea.batches.length, sent, 'the aged batch is not sent');
    assert.ok(!ea.events().some((e) => e.type === 'custom' && e.props!.name === 'aged_in_run'));
    clock += 600_000;
    experience.track('fresh_after');
    await experience.flush();
    await experience.flush();
    assert.ok(ea.events().some((e) => e.type === 'custom' && e.props!.name === 'fresh_after'), 'uploads continue');
    assert.ok(!ea.events().some((e) => e.type === 'custom' && e.props!.name === 'aged_in_run'), 'still never sent');
  });
});
