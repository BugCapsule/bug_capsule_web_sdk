import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Redactor } from '../../packages/web/src/core/redaction.js';
import {
  attributionOf,
  cleanProps,
  deviceOf,
  isSecretName,
  isSecretSegment,
  looksSensitive,
  normalizeElementKey,
  normalizeScreenKey,
  normalizeScreenName,
  percentDecode,
  safeLabel,
  screenKeyOf,
  PAIR_HEAD,
  pairNext,
  piece,
  scrubFreeText,
  searcher,
  squeeze,
  squeezeFallbacks,
} from '../../packages/web/src/experience/normalize.js';
import type { RouteMode } from '../../packages/web/src/experience/protocol.js';

// The shared privacy and screen-key vectors (EA-10f; D44, D45, D46) are owned
// by the backend, the canonical normalizer. They are read from the backend
// checkout at BUGCAPSULE_BACKEND_DIR (default: the sibling
// `bug_capsule_backend`), as experience-contract.spec.ts does; without it the
// suite is skipped, never faked.

const here = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DIR = process.env.BUGCAPSULE_BACKEND_DIR ?? path.resolve(here, '../../../bug_capsule_backend');
const FILE = path.join(BACKEND_DIR, 'test/fixtures/experience/privacy-vectors.json');
const available = existsSync(FILE);

type V = { input: string; expected: string; routeMode?: RouteMode; sensitive?: boolean; isSecretSegment?: boolean };
type Vectors = { version: number } & Record<'secretNames' | 'secretRoutes' | 'keptNames' | 'routes' | 'elementKeys' | 'propertyValues', V[]> & {
  deviceModels: { input: string; expected: string | null; sensitiveAsFreeText: boolean }[];
  numericPropertyValues?: { input: number; expected: number | string }[];
  redactionCounts?: { surface: 'elementKey' | 'screenKey' | 'propertyValue'; input: string; redactions: number }[];
  idempotence?: { surface: 'elementKey' | 'screenKey' | 'propertyValue'; input: string; expected: string; redactions: number }[];
  labels?: { input: string; expected: string | null; redactions: number }[];
  rules: Record<string, string>;
};
const vectors = (available ? JSON.parse(readFileSync(FILE, 'utf8')) : null) as Vectors | null;
const LEAKS = ['4111', '1111', '482913', 'Pa55word', 'P@ss', 'example.com', 'sk_live', 'ghp_', 'eyJ', '1001234567', '100 123', 'Tr0ub', 's3cr3t', 'CANARY'];
const MODES: (RouteMode | undefined)[] = [undefined, 'path', 'hash', 'native'];

/**
 * v7 item 10 / v8 item 7: a marker followed (through `\\`, spaces or Cf) by a quote that opens text taken from the input.
 * A quote right after a quoted marker (`"[REDACTED]"`) closes it and is skipped. `exempt`: the quoted text is a secret
 * name followed by a separator, i.e. the key of the next pair, whose value is redacted (D60 note, the item 2 exception).
 */
function markerThenValue(input: string, out: string | null): { text: string; exempt: boolean }[] {
  const hits: { text: string; exempt: boolean }[] = [];
  for (const m of (out ?? '').matchAll(/(?<!["']\\?)(?:\[REDACTED\]|:redacted)\\?(?:\s|\p{Cf})*(["'])([^"'\s]+)/gu)) {
    const text = m[2]!.split(/\[REDACTED\]|:redacted/)[0]!.replace(/\\$/, '');
    if (!/[\p{L}\p{N}]/u.test(text) || !input.includes(text)) continue;
    const open = m.index! + m[0].length - m[2]!.length;
    const shut = out!.indexOf(m[1]!, open);
    const inner = out!.slice(open, shut).replace(/\\$/, '');
    const key = shut > 0 && /^\\?["'](?:\s|\p{Cf})*(?:=>|->|[:=：＝])/u.test(out!.slice(shut - (out![shut - 1] === '\\' ? 1 : 0))) && isSecretName(inner.replace(/[-_]?\p{Nd}+$/u, ''));
    hits.push({ text, exempt: key });
  }
  return hits;
}

/** The backend's D60 chain generator (`test/experience-unit.test.ts`, seed 0xd60), on the web normalizers. */
function d60Chains(start: number, count: number): { checks: number; failures: string[] } {
  let seed = start;
  const rand = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = <T,>(a: readonly T[]) => a[Math.floor(rand() * a.length)]!;
  const names = ['password', 'pwd', 'token', 'secret', 'pin', 'otp', 'api_key', 'session_id', 'cvv', 'pin1234', 'refresh_token', 'mode', 'page', 'Authorization'];
  const seps = ['=', ':', '==', ': ', '=\u200f', ':=', '=>', '&#61;', '\uff1d'];
  const between = ['/', '=', ':', '>', ';', '\u200f', '\u2060', '/\u200b', ' ', '&', ',', ' and '];
  const AFTER = /(?<!["']\\?)(?:\[REDACTED\]|:redacted)\\?(?:\s|\p{Cf})*["']([^"'\s]+)/gu;
  const failures: string[] = [];
  let checks = 0;
  for (let i = 0; i < count; i++) {
    const secrets: string[] = [];
    let x = pick(['', 'note ', 'x/']);
    let glued = false;
    for (let j = 0, n = 2 + Math.floor(rand() * 3); j < n; j++) {
      const name = pick(names);
      const v = `Qz${i}k${j}leak`;
      if (!/^(?:mode|page)$/.test(name)) secrets.push(v);
      const value = pick([v, `"${v}"`, `'${v} two'`, `\\"${v}\\"`, `Bearer ${v}9x`]);
      const glue = j ? pick(/^\\?["']/.test(value) ? [...between, '', ''] : between) : '';
      if (j && glue === '') glued = true;
      x += glue + name + pick(seps) + value;
    }
    for (const [surface, out] of [['prop', scrubFreeText(x, undefined, 256)], ['label', safeLabel(`Pay ${x}`)], ['element', normalizeElementKey(`id/${x}`)], ['screen', normalizeScreenKey(`/a/${x}`)]] as const) {
      checks++;
      // D60 is a text rule: a secret name glued to the previous value is not a pair in keys (as in v7).
      if (out === null || (glued && (surface === 'element' || surface === 'screen'))) continue;
      for (const v of secrets) if (out.includes(v)) failures.push(`${surface} keeps ${v}: ${JSON.stringify(x)} -> ${JSON.stringify(out)}`);
      for (const m of out.matchAll(AFTER)) if (secrets.some((v) => m[1]!.includes(v))) failures.push(`${surface} marker then value: ${JSON.stringify(out)}`);
    }
    const once = scrubFreeText(x, undefined, 256);
    if (scrubFreeText(once, undefined, 256) !== once) failures.push(`prop not a fixed point: ${JSON.stringify(x)}`);
  }
  return { checks, failures };
}

describe('experience: shared privacy vectors (backend test/fixtures/experience/privacy-vectors.json)', { skip: available ? false : `vectors not found at ${FILE} (set BUGCAPSULE_BACKEND_DIR)` }, () => {
  it('is version 9 (D49, EA-10h, D51, D53, D56, D57, D58, D60, D62) with every list present', () => {
    assert.equal(vectors!.version, 9, `version ${vectors!.version}`);
    assert.ok(vectors!.labels!.length > 0);
    if (vectors!.version >= 2) assert.ok(vectors!.numericPropertyValues!.length > 0);
    for (const k of ['secretNames', 'secretRoutes', 'keptNames', 'routes', 'elementKeys', 'propertyValues', 'deviceModels'] as const) assert.ok(vectors![k].length > 0, k);
  });

  it('secret names and routes: :redacted, isSecretSegment agrees, nothing of the secret survives (D40, D44, D45)', () => {
    for (const v of [...vectors!.secretNames, ...vectors!.secretRoutes]) {
      const got = normalizeScreenKey(v.input);
      assert.equal(got, v.expected, JSON.stringify(v.input));
      assert.equal(normalizeScreenName(v.input), v.expected, `setScreenName ${JSON.stringify(v.input)}`);
      for (const leak of LEAKS) assert.equal(got.includes(leak), false, `${JSON.stringify(v.input)} leaked ${leak}`);
      // The field is for decoded input (the caller decodes first, as normalizeScreenKey does).
      if (v.isSecretSegment !== undefined) assert.equal(isSecretSegment(percentDecode(v.input)), v.isSecretSegment, `isSecretSegment ${JSON.stringify(v.input)}`);
    }
  });

  it('kept names: 0 over-redactions (plain word password, Arabic, spaces, # in names, case)', () => {
    for (const v of vectors!.keptNames) {
      assert.equal(normalizeScreenKey(v.input), v.expected, JSON.stringify(v.input));
      assert.equal(normalizeScreenName(v.input), v.expected, `setScreenName ${JSON.stringify(v.input)}`);
    }
  });

  it('routes follow the D46 contract with their routeMode', () => {
    for (const v of vectors!.routes) assert.equal(normalizeScreenKey(v.input, v.routeMode), v.expected, `${JSON.stringify(v.input)} ${v.routeMode ?? ''}`);
  });

  it('every key the SDK sends is a fixed point under any routeMode (the backend stores it unchanged)', () => {
    for (const v of [...vectors!.secretNames, ...vectors!.secretRoutes, ...vectors!.keptNames, ...vectors!.routes]) {
      const sent = normalizeScreenKey(v.input, v.routeMode);
      for (const mode of MODES) assert.equal(normalizeScreenKey(sent, mode), sent, `${JSON.stringify(v.input)} → ${sent} (${mode ?? 'none'})`);
      // EA-10h: ≤ 200 UTF-16 units, no lone surrogate, no trailing space or `/` exposed by the cut.
      assert.ok(sent.length <= 200 && sent.isWellFormed() && !/ $/.test(sent) && (sent === '/' || !sent.endsWith('/')), JSON.stringify(sent));
    }
  });

  it('element keys and property values follow the same rules', () => {
    for (const v of vectors!.elementKeys) {
      const got = normalizeElementKey(v.input);
      assert.equal(got, v.expected, JSON.stringify(v.input));
      assert.equal(normalizeElementKey(got), got, `fixed point ${JSON.stringify(v.input)}`);
    }
    for (const v of vectors!.propertyValues) {
      // Redacted whole, then cut at 256 without splitting a marker (D49, D53 c), as cleanProps does.
      assert.equal(scrubFreeText(v.input, undefined, 256), v.expected, JSON.stringify(v.input));
      assert.equal(cleanProps({ plan: v.input }, new Set(['plan']), new Redactor()).props.plan, v.expected, `prop ${JSON.stringify(v.input)}`);
      assert.equal(looksSensitive(v.input), v.sensitive, `sensitive ${JSON.stringify(v.input)}`);
    }
    for (const v of vectors!.numericPropertyValues ?? []) {
      assert.deepEqual(cleanProps({ value: v.input }, new Set(), new Redactor()).props, { value: v.expected }, `number ${v.input}`);
    }
  });

  it('D51 secret name=value pairs; a value that is already a marker is left as is (v4 redactionCounts)', () => {
    const run = { elementKey: (x: string) => normalizeElementKey(x), screenKey: (x: string) => normalizeScreenKey(x), propertyValue: (x: string) => scrubFreeText(x) };
    // The SDK has no counter: "redacted" means the value changed (a marker left as is is not a change).
    for (const v of vectors!.redactionCounts ?? []) assert.equal(run[v.surface](v.input) !== v.input, v.redactions > 0, `${v.surface} ${JSON.stringify(v.input)}`);
    if (vectors!.version >= 4) assert.ok(vectors!.redactionCounts!.length > 0);
    assert.equal(normalizeElementKey('id/password=hunter2x'), 'id/password=:redacted');
    assert.equal(normalizeElementKey('id/password'), 'id/password', 'a bare name is kept (D45)');
    assert.equal(normalizeScreenKey('/reset/password=hunter2x'), '/reset/password=:redacted');
    assert.equal(scrubFreeText('note sms.code=4821 ok'), 'note sms.code=[REDACTED] ok');
    assert.equal(scrubFreeText('mode=dark'), 'mode=dark');
    // Core redactor (as the backend Redactor): a value that is already a marker is left as is; real values still go.
    const core = new Redactor();
    for (const t of ['password=:redacted', 'token=[REDACTED]', '"password": ":redacted"', 'password: :redacted']) assert.equal(core.scrubText(t), t, t);
    assert.equal(core.scrubText('password=hunter2x'), 'password=[REDACTED]');
    assert.equal(core.scrubText('password: :redactedX'), 'password: [REDACTED]');
  });

  // D53 (EA-10j): pair spellings, allow-listed fallbacks, idempotence; D53 e auth schemes; QA EA-25 P2-1 colon keys.
  const surfaces = {
    elementKey: (x: string) => normalizeElementKey(x),
    screenKey: (x: string, mode?: RouteMode) => normalizeScreenKey(x, mode),
    propertyValue: (x: string) => scrubFreeText(x, undefined, 256),
  };

  it('v5 idempotence: every row gives `expected`, and `expected` again gives itself (every routeMode for screen keys)', { skip: vectors!.version < 5 && 'v5 only' }, () => {
    assert.ok(vectors!.idempotence!.length >= 100);
    for (const v of vectors!.idempotence!) {
      assert.equal(surfaces[v.surface](v.input), v.expected, `${v.surface} ${JSON.stringify(v.input)}`);
      for (const mode of v.surface === 'screenKey' ? MODES : [undefined]) {
        const again = v.surface === 'screenKey' ? surfaces.screenKey(v.expected, mode) : surfaces[v.surface](v.expected);
        assert.equal(again, v.expected, `again ${v.surface} ${mode ?? ''} ${JSON.stringify(v.expected)}`);
      }
      // The cut never leaves a partial marker.
      assert.equal(/:redact(?!ed)|\[REDAC(?!TED\])/.test(v.expected), false, JSON.stringify(v.expected));
    }
  });

  it('D53 a / D57: every pair spelling; in keys the rest of the segment goes; semantic prefixes and plain names are kept', () => {
    for (const [input, expected] of [
      ['id/password="qaGap7leak"', 'id/password=:redacted'],
      ["id/password='qaGap7leak'", 'id/password=:redacted'],
      ['id/user[password]=qaGap7leak', 'id/user[password]=:redacted'],
      ['id/password[0]=qaGap7leak', 'id/password[0]=:redacted'],
      ['input[user%5Bpassword%5D=qaGap7leak]', 'input[user[password]=:redacted'],
      ['id/password==qaGap7leak', 'id/password==:redacted'],
      ['id/password\uff1dqaGap7leak', 'id/password\uff1d:redacted'],
      ['id/password:qaGap7leak', 'id/password::redacted'],
      // QA EA-25 P2-1: what element.ts sends for data-testid / id values with a colon pair.
      ['password:hunter2x', 'password::redacted'],
      ['api_key:live123zz', 'api_key::redacted'],
      ['token:Zq9secretQ', 'token::redacted'],
    ]) {
      assert.equal(normalizeElementKey(input!), expected, input);
      assert.equal(normalizeElementKey(expected!), expected, `again ${input}`);
    }
    assert.equal(`testid:${normalizeElementKey('password:hunter2x')}`, 'testid:password::redacted');
    assert.equal(normalizeScreenKey('/a/password:hunter2x/b'), '/a/password::redacted/b');
    assert.equal(scrubFreeText('user[password]=qaGap7leak ok'), 'user[password]=[REDACTED] ok');
    assert.equal(scrubFreeText('password\uff1d qaGap7leak'), 'password\uff1d [REDACTED]');
    // D57: separator runs and code spellings; D56 b: the added names; bare names kept.
    for (const [input, expected] of [
      ['refresh_token := Qzk9Leak', 'refresh_token := [REDACTED]'],
      ['access -> Qzk9Leak', 'access -> [REDACTED]'],
      ['csrf=Qzk9Leak ok', 'csrf=[REDACTED] ok'],
      ['sig=Qzk9Leak', 'sig=[REDACTED]'],
      ['api-key => "Qzk9 Leak"', 'api-key => "[REDACTED]"'],
      ['password \uff1a Qzk9Leak', 'password \uff1a [REDACTED]'],
      ['addHeader("Authorization", "Bearer Qzk9Leak")', null],
    ] as const) {
      const out = scrubFreeText(input);
      if (expected) assert.equal(out, expected, input);
      assert.equal(out.includes('Qzk9'), false, input);
      assert.equal(scrubFreeText(out), out, `again ${input}`);
    }
    for (const k of ['refresh', 'access', 'key', 'csrf token', 'Authorization was granted']) assert.equal(scrubFreeText(k), k, k);
    // Not secret names: kept, and the scan resumes at the value (`testid:password=x` still finds the inner pair).
    for (const k of ['testid:checkout', 'key:token', 'time:12:30', 'input[type=password]', 'input[name="password"]']) assert.equal(normalizeElementKey(k), k, k);
    assert.equal(normalizeElementKey('testid:password=hunter2x'), 'testid:password=:redacted');
  });

  it('D53 b: only allow-listed tags make a structural fallback; custom and digit-bearing tags do not', () => {
    for (const k of ['button:1a2b3c4d', 'a[link]:0f3e9b21', 'li[option]:00ff00aa', 'svg:deadbeef', 'h1:12345678', 'path:00000000']) assert.equal(normalizeElementKey(k), k, k);
    assert.equal(normalizeElementKey('my-widget:00ff00aa'), 'my-widget::id');
    assert.equal(normalizeElementKey('testid:3f2a9c1b'), 'testid::id');
    assert.equal(normalizeElementKey('otp-482913:deadbeef'), ':redacted::redacted', 'D56 c, D58 h: the secret check runs before the glued-id check; `otp-482913` is a secret name');
    assert.equal(normalizeElementKey('user-12345678:0a1b2c3d'), 'user-:id::id');
  });

  it('D53 c: a seeded fuzz of keys and values is a fixed point after one normalization (web, 4 route modes)', () => {
    let seed = 20261221;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const parts = ['checkout', '2026', '2026-report', '4111 1111 1111 1111', 'password=hunter2x', 'user[password]=x1', 'password="a b"', 'password==x', 'password\uff1dx', 'password:x',
      'api_key:live123zz', 'token=[REDACTED]', ':redacted', ':id', '[REDACTED]', 'hunter2-Pa55word!', 'otp-482913', '%23', '%3F', '%2F', '\u3000', '\u00a0', ' ', '\u{1F600}',
      'testid:pay', 'my-widget:00ff00aa', 'Bearer abc123def456', 'Token balance', 'Authorization: Bearer abcdefghijkl', '#/cart', '/', '=', ':', 'p'.repeat(60)];
    for (let n = 0; n < 1500; n++) {
      let x = rnd() < 0.5 ? `${'x'.repeat(150 + Math.floor(rnd() * 60))}/` : '';
      for (let j = 1 + Math.floor(rnd() * 8); j > 0; j--) x += parts[Math.floor(rnd() * parts.length)]! + (rnd() < 0.5 ? '/' : ' ');
      for (const mode of MODES) {
        const once = normalizeScreenKey(x, mode);
        assert.equal(normalizeScreenKey(once, mode), once, `screen ${mode ?? ''} ${JSON.stringify(x)}`);
      }
      const el = normalizeElementKey(x);
      assert.ok(el === normalizeElementKey(el) && el.length <= 200 && !/^\s|\s$/u.test(el), `element ${JSON.stringify(x)}`);
      const p = scrubFreeText(x, undefined, 256);
      assert.ok(p === scrubFreeText(p, undefined, 256) && p.length <= 256, `prop ${JSON.stringify(x)}`);
    }
  });

  it('D53 e: auth schemes are secrets only before a token-shaped value (names, props); capsules keep the capsule rule', () => {
    for (const kept of ['Token balance', 'Token history', 'Digest emails', 'Basic Settings', 'Bearer instructions', 'ApiKey management', 'Token abcdefgh']) {
      assert.equal(normalizeScreenName(kept), kept, kept);
      assert.equal(scrubFreeText(kept), kept, kept);
    }
    for (const [input, expected] of [
      ['Bearer abc123def456', 'Bearer [REDACTED]'],
      ['Basic dXNlcjpwYXNz', 'Basic [REDACTED]'],
      ['Token tok_live_abcdef', 'Token [REDACTED]'],
      ['ApiKey AKIAabcd1234', 'ApiKey [REDACTED]'],
      ['BEARER ABC123DEF456', 'BEARER [REDACTED]'],
      ['Bearer abcdefghijklmnopqrst', 'Bearer [REDACTED]'],
      ['Authorization: Bearer abcdefghijkl', 'Authorization: [REDACTED]'],
      ['bEaReR abc123def456', 'bEaReR [REDACTED]'],
      ['Proxy-Authorization=Basic abcdefgh', 'Proxy-Authorization=[REDACTED]'],
    ]) {
      assert.equal(scrubFreeText(input!), expected, input);
      // As a screen name the pair rule keeps an Authorization name (backend: `Proxy-Authorization=:redacted`).
      assert.equal(normalizeScreenName(input!), input!.startsWith('Proxy') ? 'Proxy-Authorization=:redacted' : input!.startsWith('Auth') ? 'Authorization::redacted' : ':redacted', input);
    }
    // D57 b: scheme words in any casing; the value test stays case-sensitive (`QWxh…` has a lower-then-upper pair).
    assert.equal(scrubFreeText('bearer QWxhZGRpbjpvcGVu'), 'bearer [REDACTED]');
    // Capsule redaction is unchanged (spec-fixtures/conformance/redaction.json pins it for every SDK).
    const core = new Redactor();
    assert.equal(core.scrubText('Bearer abcdefghij'), 'Bearer [REDACTED]');
    assert.equal(core.scrubText('Token balance'), 'Token [REDACTED]');
    assert.equal(core.scrubText('Token balance', true), 'Token balance', 'Experience mode skips the capsule auth-scheme rule (D54, D57 e)');
    // App rules still run in Experience mode (D54).
    assert.equal(cleanProps({ plan: 'ref INTERNAL-42 ok' }, new Set(['plan']), new Redactor({ patterns: [/INTERNAL-\d+/] })).props.plan, 'ref [REDACTED] ok');
    assert.equal(core.scrubText('password==[REDACTED]'), 'password==[REDACTED]', 'the pair\'s own second = is not part of the value');
  });

  it('D54: app extraKeys still redact pair values in Experience props and labels (D57 grammar); app patterns apply', () => {
    const app = new Redactor({ extraKeys: ['favcolor'], patterns: [/INTERNAL-\d+/] });
    for (const [input, expected] of [
      ['favcolor=blue', 'favcolor=[REDACTED]'],
      ['favcolor: blue', 'favcolor: [REDACTED]'],
      ['my fav_color := "light blue" ok', 'my fav_color := "[REDACTED]" ok'],
      ['user.favcolor -> blue', 'user.favcolor -> [REDACTED]'],
      ['ref INTERNAL-42 ok', 'ref [REDACTED] ok'],
    ] as const) {
      assert.equal(cleanProps({ plan: input }, new Set(['plan']), app).props.plan, expected, input);
      assert.equal(scrubFreeText(expected, app), expected, `stable ${input}`);
      assert.equal(safeLabel(input, app), null, `label ${input}`);
    }
    // A bare extraKey, other names and the default redactor are unchanged.
    for (const t of ['favcolor', 'color=blue', 'Pick a favcolor']) assert.equal(scrubFreeText(t, app), t, t);
    assert.equal(scrubFreeText('favcolor=blue'), 'favcolor=blue', 'no extraKeys: the shared rules only');
    assert.equal(safeLabel('Pay now', app), 'Pay now');
  });

  it('D54 / QA EA-29 P3-A: app extraKeys redact pair values in element keys and screen keys too', () => {
    const app = new Redactor({ extraKeys: ['favcolor'] });
    for (const sep of [':', '::', ':-', ':/', '=', ' => ']) {
      for (const name of ['favcolor', 'FAV_COLOR', 'fav-color', 'user.favcolor']) {
        const got = normalizeElementKey(`${name}${sep}Qzkblue`, app);
        assert.equal(got.includes('Qzkblue'), false, `${name}${sep}: ${got}`);
        assert.ok(got.endsWith(':redacted'), got);
        assert.equal(normalizeElementKey(got, app), got, `fixed point ${got}`);
      }
    }
    assert.equal(normalizeElementKey('favcolor:Qzkblue', app), 'favcolor::redacted');
    assert.equal(normalizeElementKey('favcolor:/Qzkblue/next', app), 'favcolor:/:redacted/next');
    assert.equal(normalizeScreenKey('/fz/favcolor:/Qzk/next', undefined, app), '/fz/favcolor:/:redacted/next');
    // Without extraKeys, a bare name, other names and the semantic prefix stay as they were.
    for (const k of ['favcolor:Qzkblue', 'color:blue', 'checkout']) assert.equal(normalizeElementKey(k), k, k);
    for (const k of ['favcolor', 'key:favcolor', 'color:blue']) assert.equal(normalizeElementKey(k, app), k, `app ${k}`);
  });

  it('D58 a/b/c/c\u2032/g: default-ignorables, encoded marks, name:/value, three decodings, card escapes', () => {
    const rows: [string, string][] = [
      ['password=\u200f"bluebirdq"', 'password=\u200f"[REDACTED]"'],
      ["pwd:\u200f'bluebirdq'", "pwd:\u200f'[REDACTED]'"],
      ['note token=\u200b"CorrectHorseBatteryStaple" end', 'note token=\u200b"[REDACTED]" end'],
      ['password&#61;Qzkleak ok', '[REDACTED] ok'],
      ['note password%25253D"a b" ok', 'note password="[REDACTED]" ok'],
      ['100%252525 done', '100%252525 done'],
      ['card \u0664\u0661\u0661\u0661\\u0020\u0661\u0661\u0661\u0661\\u0020\u0661\u0661\u0661\u0661\\u0020\u0661\u0661\u0661\u0661', 'card [REDACTED]'],
      ['see&nbsp;you', 'see&nbsp;you'],
    ];
    for (const [input, expected] of rows) assert.equal(scrubFreeText(input, undefined, 256), expected, JSON.stringify(input));
    for (const [input, expected] of [
      ['testid:password:/x', 'testid:password:/:redacted'],
      ['id/password:/x/y', 'id/password:/:redacted/y'],
      ['id/password:/', 'id/password:/'],
      ['key:/checkout', 'key:/checkout'],
      ['id/password%25253D"x"ok', 'id/password=:redacted'],
      ['id/password\\u003dQzk', 'id/password\\u003d:redacted'],
      ['id/pay 4111&nbsp;1111&nbsp;1111&nbsp;1111', 'id/pay :redacted'],
      ['id/a\\u0020b', 'id/a\\u0020b'],
    ] as const) assert.equal(normalizeElementKey(input), expected, JSON.stringify(input));
    assert.equal(normalizeScreenKey('/fz/password:/x/next'), '/fz/password:/:redacted/next');
    assert.equal(normalizeScreenName('Password: /Reset'), 'Password:/:redacted');
  });

  it('D58 h (v7 item 13): digits glued to a secret name do not hide it; other digit names stay plain', () => {
    for (const [input, expected] of [
      ['pin1234=5678', 'pin[REDACTED]=[REDACTED]'],
      ['password2: x', '[REDACTED] [REDACTED]'], // the spelled-password token rule also takes `password2:`
      ['otp_1=9', 'otp_1=[REDACTED]'],
      ['note pin1234=5678 ok', 'note pin[REDACTED]=[REDACTED] ok'],
      ['v2=3', 'v2=3'],
      ['page2=5', 'page2=5'],
      ['id1=7', 'id1=7'],
      ['123=456', '123=456'],
    ] as const) assert.equal(scrubFreeText(input, undefined, 256), expected, JSON.stringify(input));
    for (const [input, expected] of [
      ['id/pin1234=5678', 'id/:redacted=:redacted'],
      ['key1:abc123', 'key1::redacted'],
      ['otp-482913:deadbeef', ':redacted::redacted'],
      ['id/page2=5', 'id/page2=5'],
    ] as const) assert.equal(normalizeElementKey(input), expected, JSON.stringify(input));
  });

  it('D58 f / D60 (v7 item 10, v8 item 7): no marker is ever followed by the quoted value it hides (device step and a second pass)', () => {
    const app = new Redactor({ extraKeys: ['favcolor'], patterns: [/INTERNAL-\d+/] });
    const exempt = new Set<string>();
    const check = (surface: string, input: string, out: string | null) => {
      for (const v of markerThenValue(input, out)) {
        if (v.exempt) exempt.add(input);
        else assert.fail(`${surface} ${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
      }
    };
    let n = 0;
    for (const r of [undefined, app]) {
      for (const v of vectors!.propertyValues) for (const out of [scrubFreeText(v.input, r, 256)]) (check('prop', v.input, out), check('prop again', v.input, scrubFreeText(out, r, 256)), n++);
      for (const v of vectors!.labels!) (check('label', v.input, safeLabel(v.input, r)), n++);
      for (const v of vectors!.elementKeys) (check('element', v.input, normalizeElementKey(v.input, r)), check('element again', v.input, normalizeElementKey(normalizeElementKey(v.input, r), r)), n++);
      for (const v of vectors!.routes) for (const m of MODES) (check('route', v.input, normalizeScreenKey(v.input, m ?? v.routeMode, r)), n++);
    }
    assert.ok(n > 1000, `${n} rows`);
    // v8 acceptance: exactly the item 2 key-exception rows, where the quoted text keys the next (redacted) pair (v9 adds
    // the two `Authorization: Bearer x9="Authorization": "…"` rows, plain and with escaped key quotes).
    assert.deepEqual([...exempt].sort(), [
      `Bearer abc123def456= "Authorization": "Basic 605db17x"`,
      `password=xtoken='Qz' 'token': 'Qz2'`,
      `Authorization: Bearer x9="Authorization": "Qzkleak"`,
      `Authorization: Bearer x9=\\"Authorization\\": "Qzkleak"`,
    ].sort());
  });

  it('D60 generated chains (fixed seed): no secret value survives after a marker on any surface; props are fixed points', () => {
    const { checks, failures } = d60Chains(0xd60, 3000);
    assert.equal(checks, 12000);
    assert.deepEqual(failures, []);
  });

  it('v6 labels: safeLabel gives every row (null = no label) and a kept label is a fixed point (D56 d)', () => {
    for (const v of vectors!.labels!) {
      assert.equal(safeLabel(v.input), v.expected, JSON.stringify(v.input));
      if (v.expected !== null) assert.equal(safeLabel(v.expected), v.expected, `again ${JSON.stringify(v.expected)}`);
    }
    assert.equal(safeLabel(`${'x'.repeat(30)} 4111 1111 1111 1111`), null);
    assert.equal(safeLabel('x'.repeat(39) + '\u{1F600}'), 'x'.repeat(39));
  });

  it('D56 a/c: a card in one digit script glued to another is caught in one pass; anchors, plain names and / tokens', () => {
    const glued = 'Bearer abc123def456\u0664\u0661\u0661\u0661 \u0661\u0661\u0661\u0661 \u0661\u0661\u0661\u0661 \u0661\u0661\u0661\u0661 ok';
    const once = scrubFreeText(glued);
    assert.equal(/\u0661/.test(once), false, once);
    assert.equal(scrubFreeText(once), once);
    assert.equal(normalizeScreenKey('/#/a#b/c', 'hash'), '/a', 'a further # in a hash route is an anchor');
    assert.equal(normalizeScreenKey('%23/x'), '%23/x', 'a plain name decoded to #/… stays a name');
    assert.equal(scrubFreeText('x/otp-482913'), 'x/[REDACTED]');
  });

  it('device models: the web SDK sends no device.model; the general free-text rule matches the backend', () => {
    const d = deviceOf({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile/15E148 Safari/604.1' }, 390);
    assert.equal('model' in d, false);
    for (const v of vectors!.deviceModels) assert.equal(looksSensitive(v.input), v.sensitiveAsFreeText, JSON.stringify(v.input));
  });
});

describe('experience: D46 screen keys from locations (web)', () => {
  it('hash routers send the fragment route; other fragments and queries go', () => {
    assert.equal(screenKeyOf('https://shop.example/#/orders/42?x=1'), '/orders/:id');
    assert.equal(screenKeyOf('https://shop.example/app/#!/checkout/payment'), '/checkout/payment');
    assert.equal(screenKeyOf('https://shop.example/app#/pay/4111-1111-1111-1111'), '/pay/:redacted');
    assert.equal(screenKeyOf('https://shop.example/docs#section-2'), '/docs');
    assert.equal(screenKeyOf('https://shop.example/docs#cart'), '/docs', 'a plain fragment is not a route');
  });

  it('keeps spaces, case and Arabic decoded; never `-` or percent-encoding (F6)', () => {
    assert.equal(screenKeyOf('https://shop.example/ar/%D8%B5%D9%81%D8%AD%D8%A9%20%D8%A7%D9%84%D8%AF%D9%81%D8%B9'), '/ar/صفحة الدفع');
    assert.equal(screenKeyOf('https://shop.example/Help%20Center/Sign%20in'), '/Help Center/Sign in');
    assert.equal(normalizeScreenName('Sign in with Google'), 'Sign in with Google');
    assert.equal(normalizeScreenName('صفحة الدفع'), 'صفحة الدفع');
  });

  it('a decoded # or ? in a route stays encoded, so the key means the same under every routeMode', () => {
    const sent = screenKeyOf('https://shop.example/a%23b/c%3Fd');
    assert.equal(sent, '/a%23b/c%3Fd');
    for (const mode of MODES) assert.equal(normalizeScreenKey(sent, mode), sent);
  });

  it('a key is at most 200 UTF-16 units and never splits a character (the backend validator counts units)', () => {
    const k = normalizeScreenName(`a${'\u{1F600}'.repeat(199)}`)!;
    assert.equal(k.length, 199);
    assert.equal([...k].at(-1), '\u{1F600}');
    assert.equal(normalizeScreenName('checkout/'.repeat(60))!.length, 200);
    // EA-10h: the trailing space or `/` a cut exposes is dropped (the backend would trim it on re-normalizing).
    assert.equal(normalizeScreenName(`${'a'.repeat(199)} b`), 'a'.repeat(199));
    assert.equal(normalizeScreenKey(`/${'a'.repeat(198)}/b`), `/${'a'.repeat(198)}`);
    assert.equal(normalizeElementKey(`${'k'.repeat(199)} x`), 'k'.repeat(199));
  });

  it('element keys: the structural fallback is kept whole; other shapes keep the rules (EA-10h, D53 b)', () => {
    for (const k of ['button:1a2b3c4d', 'a[link]:0f3e9b21', 'div[button]:00ff00aa']) assert.equal(normalizeElementKey(k), k);
    assert.equal(normalizeElementKey('my-widget:00ff00aa'), 'my-widget::id', 'a custom tag is not allow-listed');
    assert.equal(normalizeElementKey('button:1a2b3c4d5e'), 'button::id');
    assert.equal(normalizeElementKey('Button:1A2B3C4D'), 'Button::id');
  });

  it('F4: a card inside a multi-word name never stays in the key', () => {
    for (const name of ['Card 4111-1111-1111-1111', 'Pay with 4111111111111111', 'Card 4111\u00a01111\u00a01111\u00a01111', 'Card 4111.1111.1111.1111']) {
      assert.equal(normalizeScreenName(name), ':redacted', name);
    }
    assert.equal(screenKeyOf('https://shop.example/pay/Card%204111%201111%201111%201111'), '/pay/:redacted');
  });
});

// D49 (QA EA-23 F3). Vector file v2 carries the canonical D49 cases (run above); these add SDK-side cases (labels/attributes are in the browser specs).
describe('experience: D49 card checks (Unicode digits, double encoding, redact before cut, integer props)', () => {
  const r = new Redactor();
  const arabic = '\u0664\u0661\u0661\u0661 \u0661\u0661\u0661\u0661 \u0661\u0661\u0661\u0661 \u0661\u0661\u0661\u0661'; // ٤١١١ ١١١١ ١١١١ ١١١١
  const persian = '\u06f4\u06f1\u06f1\u06f1-\u06f1\u06f1\u06f1\u06f1-\u06f1\u06f1\u06f1\u06f1-\u06f1\u06f1\u06f1\u06f1'; // extended Arabic-Indic
  const fullWidth = '\uff14\uff11\uff11\uff11 \uff11\uff11\uff11\uff11 \uff11\uff11\uff11\uff11 \uff11\uff11\uff11\uff11'; // ４１１１ …
  const noLuhn = '\u0664\u0661\u0661\u0661 \u0661\u0661\u0661\u0661 \u0661\u0661\u0661\u0661 \u0661\u0661\u0661\u0662';

  it('(a) Unicode decimal digits are cards like ASCII ones, in names, routes, element keys and values', () => {
    for (const card of [arabic, persian, fullWidth]) {
      assert.equal(normalizeScreenName(card), ':redacted', card);
      assert.equal(normalizeScreenName(`Card ${card}`), ':redacted', card);
      assert.equal(normalizeScreenKey(`/pay/${card}`), '/pay/:redacted', card);
      assert.equal(normalizeScreenKey(`/pay/${encodeURIComponent(card)}`), '/pay/:redacted', card);
      assert.equal(normalizeElementKey(`key:pay ${card}`), 'key:pay :redacted', card);
      assert.equal(scrubFreeText(`card ${card}`), 'card [REDACTED]', card);
    }
    assert.equal(normalizeScreenName(noLuhn), noLuhn, 'not Luhn-valid: kept');
    assert.equal(normalizeScreenName('\u0639\u0631\u0628\u0629 (\u0663)'), '\u0639\u0631\u0628\u0629 (\u0663)', 'a single Arabic digit is kept');
  });

  it('(b) values percent-encoded twice are decoded twice for the card check, property values included', () => {
    const twice = '4111%25C2%25A01111%25C2%25A01111%25C2%25A01111';
    assert.equal(scrubFreeText(twice), '[REDACTED]');
    assert.equal(scrubFreeText('4111%25201111%25201111%25201111'), '[REDACTED]');
    assert.equal(cleanProps({ plan: `card ${twice}` }, new Set(['plan']), r).props.plan, 'card [REDACTED]');
    assert.equal(normalizeScreenKey(`/pay/${twice}`), '/pay/:redacted');
    assert.equal(normalizeScreenName(`Card ${twice}`), ':redacted');
    assert.equal(normalizeElementKey(`key:pay.${twice}`), 'key:pay.:redacted');
    assert.equal(scrubFreeText('50%25 off'), '50%25 off', 'nothing secret: the value is left as sent');
  });

  it('(c) redaction runs before truncation: a card across the 256-character cut never leaves partly', () => {
    for (let pad = 236; pad <= 256; pad++) {
      const v = cleanProps({ plan: `${'x'.repeat(pad)} 4111 1111 1111 1111` }, new Set(['plan']), r).props.plan as string;
      assert.ok(v.length <= 256 && !/\d/.test(v), `pad ${pad}: ${v.slice(-20)}`);
    }
    assert.deepEqual(cleanProps({ plan: 'x'.repeat(8193) }, new Set(['plan']), r), { props: {}, dropped: ['plan'] }, 'too long to scrub whole: dropped');
    // D62 f: over 1,024 units a value is [REDACTED] whole before any rule runs; up to 1,024 it is scrubbed and cut at 256.
    assert.equal(cleanProps({ plan: 'x'.repeat(8192) }, new Set(['plan']), r).props.plan, '[REDACTED]');
    assert.equal(cleanProps({ plan: 'x'.repeat(1024) }, new Set(['plan']), r).props.plan, 'x'.repeat(256));
    const a = attributionOf(`https://shop.example/?utm_source=${'x'.repeat(190)}%204111%201111%201111%201111`, '', ['utm_source'], (s) => scrubFreeText(s, r));
    assert.ok(a && !/\d/.test(a.utm_source!), JSON.stringify(a));
  });

  it('(d) integer property values that are card numbers become [REDACTED]; other numbers are kept', () => {
    const out = cleanProps({ value: 4111111111111111, plan: -5555555555554444, step: 3 }, new Set(['plan']), r);
    assert.deepEqual(out.props, { value: '[REDACTED]', plan: '[REDACTED]', step: 3 });
    assert.deepEqual(out.dropped, []);
    assert.deepEqual(cleanProps({ value: 4111111111111112, plan: 42.5 }, new Set(['plan']), r).props, { value: 4111111111111112, plan: 42.5 }, 'not Luhn-valid, or not an integer: kept');
  });
});

// v9 (D62, RUN/specs/v9-sdk-changes.md): scheme chains, wide quote prefixes, linear screen keys and free-text rules, the
// 1,024-unit cap, the D60 boundary set, and the permanent cost gates with the spec's fixed adversarial inputs.
describe('experience: v9 (D62) privacy and cost gates', () => {
  /** Best of 3 runs of `f`, in ms (the first run warms up the regexes). */
  const best = (f: () => unknown, stop = 0): number => {
    let b = Infinity;
    for (let run = 0; run < 3 && b > stop; run++) {
      const t = performance.now();
      f();
      b = Math.min(b, performance.now() - t);
    }
    return b;
  };
  const rep = (u: string, n: number) => u.repeat(Math.ceil(n / u.length)).slice(0, n);

  it('D62 a: a scheme word inside a value never hides its token; the scheme rule runs before the Authorization rule', () => {
    assert.equal(scrubFreeText('Authorization: x mode=Bearer abc123def456', undefined, 256), 'Authorization: [REDACTED]');
    assert.equal(scrubFreeText('Authorization=abc mode=Bearer abc123def456', undefined, 256), 'Authorization=[REDACTED]');
    assert.equal(scrubFreeText('password=x/Bearer abc123def456', undefined, 256), 'password=[REDACTED]');
    assert.equal(scrubFreeText('password2->Bearer Qz9leak', undefined, 256).includes('Qz9leak'), false);
  });

  it('D62 b\u2032: punctuation or a string prefix before the quote stays; the quoted value goes (app extraKeys too)', () => {
    assert.equal(scrubFreeText('password=("Qzkleak")', undefined, 256), 'password=("[REDACTED]")');
    assert.equal(scrubFreeText('{"password": ["Qzkleak"]}', undefined, 256), '{"password": ["[REDACTED]"]}');
    assert.equal(scrubFreeText('pwd:-"Qzkleak"', undefined, 256), 'pwd:-"[REDACTED]"');
    assert.equal(scrubFreeText('password=r"Qzkleak"', undefined, 256), 'password=r"[REDACTED]"');
    assert.equal(scrubFreeText('mode=("dark")', undefined, 256), 'mode=("dark")');
    assert.equal(safeLabel('Pay pwd=("Qzkleak")'), null);
    const app = new Redactor({ extraKeys: ['favcolor'] });
    assert.equal(scrubFreeText('favcolor=@"blue1"', app, 256), 'favcolor=@"[REDACTED]"');
    // Without the app key the whole token is a password-like token (backend: the same `[REDACTED]`).
    assert.equal(scrubFreeText('favcolor=@"blue1"', undefined, 256), '[REDACTED]');
  });

  it('D62 b\u2032 generated gap P: names x v7 separators x ( [ { - r u b f @ $ * ~ ! < + % prefixes x quotes; nothing survives, props are fixed points', () => {
    const names = ['password', 'pwd', 'token', 'secret', 'api_key', 'pin', 'otp', 'refresh_token', 'Authorization'];
    const seps = ['=', ': ', ':', ' = ', '=>', '->', '\uff1d', '&#61;'];
    const pres = ['(', '[', '{', '-', '([', '[{', '({[', 'r', 'u', 'b', 'f', 'R', 'B', '(r', '[u', '-b', '@', '$', '*', '~', '!', '<', '+', '%', '@$', '*~', '!<', '+%', '$r', '~-f'];
    const quotes = ['"', "'", '\\"'];
    const app = new Redactor({ extraKeys: ['favcolor'] });
    let n = 0;
    for (const name of [...names, 'favcolor']) for (const sep of seps) for (const pre of pres) for (const q of quotes) {
      const r = name === 'favcolor' ? app : undefined;
      const v = `Qz${n++}leakv`;
      const x = `${name}${sep}${pre}${q}${v}${q}${')]}'.slice(0, pre.replace(/[^([{]/g, '').length)} ok`;
      for (const [surface, out] of [['prop', scrubFreeText(x, r, 256)], ['propSentence', scrubFreeText(`note ${x} end`, r, 256)], ['label', safeLabel(`Pay ${x}`, r)]] as const) {
        if (out !== null) assert.equal(out.includes(v), false, `${surface} keeps ${v}: ${JSON.stringify(x)} -> ${JSON.stringify(out)}`);
      }
      const once = scrubFreeText(x, r, 256);
      assert.equal(scrubFreeText(once, r, 256), once, `not a fixed point: ${JSON.stringify(x)}`);
    }
    assert.equal(n, (names.length + 1) * seps.length * pres.length * quotes.length);
  });

  it('D62 h: | + # ? tab and astral Cf (by code point) are D60 boundaries; other text stays', () => {
    for (const j of ['|', '+', '#', '?', '\t', '\u{1D173}', '\u{E0001}']) {
      assert.equal(scrubFreeText(`password=abc${j}token = Qz9leak`, undefined, 256).includes('Qz9leak'), false, JSON.stringify(j));
      assert.equal(scrubFreeText(`note pwd=abc${j}api_key = Qz9leak end`, undefined, 256).includes('Qz9leak'), false, JSON.stringify(j));
    }
    assert.equal(scrubFreeText('pwd=abc\u{1D173}api_key = Qzkleak', undefined, 256), 'pwd=[REDACTED]\u{1D173}api_key = [REDACTED]');
    assert.equal(scrubFreeText('mode=a|b+c#d?e', undefined, 256), 'mode=a|b+c#d?e');
  });

  it('D62 f/f\u2032: free text over 1,024 units is [REDACTED] whole; keys are cut to 1,024 before and 200 after the scrub', () => {
    assert.equal(scrubFreeText('x'.repeat(1025), undefined, 256), '[REDACTED]');
    assert.equal(scrubFreeText('x'.repeat(1024), undefined, 256), 'x'.repeat(256));
    assert.equal(scrubFreeText('1-'.repeat(512) + 'x', undefined, 256), '[REDACTED]');
    assert.equal(scrubFreeText('ok '.repeat(342), undefined, 256), '[REDACTED]');
    assert.equal(safeLabel('Pay ' + 'x'.repeat(1021)), '[REDACTED]');
    assert.notEqual(safeLabel('Pay ' + 'x'.repeat(1020)), '[REDACTED]');
    const app = new Redactor();
    assert.deepEqual(cleanProps({ note: 'x'.repeat(2000) }, new Set(['note']), app).props, { note: '[REDACTED]' });
    assert.ok(normalizeElementKey('id/' + '1-'.repeat(40_000)).length <= 200);
    // The 1,024 pre-cut never splits a surrogate pair: a high surrogate at unit 1,024 is dropped.
    const key = normalizeScreenKey('a'.repeat(1023) + '\u{1F600}', 'native');
    assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])/.test(key), false);
  });

  it('D62 c gate: the 7,600-slash route is linear (< 100 ms), and a 250-key slash batch costs at most 1.5x a benign one', () => {
    const slow = vectors?.routes.find((r) => r.input.length > 7000);
    const input = slow?.input ?? `/a/password=x${'/'.repeat(7600)}`;
    let out = '';
    const ms = best(() => (out = normalizeScreenKey(input, 'path')), 100);
    assert.equal(out, slow?.expected ?? '/a/password=:redacted');
    assert.ok(ms < 100, `slash key took ${ms.toFixed(1)} ms`);
    const batch = (key: (i: number) => string) => {
      const t = performance.now();
      for (let i = 0; i < 250; i++) normalizeScreenKey(key(i), 'path');
      return performance.now() - t;
    };
    batch((i) => `/a/${'b'.repeat(7597)}${i}`); // warm-up
    let ratio = Infinity;
    for (let run = 0; run < 3 && ratio > 1.5; run++) {
      const benign = batch((i) => `/a/${'b'.repeat(7597)}${i}`);
      const slashes = batch((i) => `/a/password=x${'/'.repeat(7587)}${i}`);
      ratio = Math.min(ratio, slashes / Math.max(benign, 1));
    }
    assert.ok(ratio <= 1.5, `slash batch costs ${ratio.toFixed(2)}x the benign batch`);
  });

  it('D62 c gate: 2-character units repeated to 7,600 characters take < 100 ms on every surface', () => {
    const units = ['b-', 'b.', '1-', ';/', 'ab-', '1.', 'a/', '/=', ':>', '1 ', '%2', '&#'];
    const surfaces: Record<string, (s: string) => unknown> = {
      prop: (s) => scrubFreeText(s, undefined, 256), label: (s) => safeLabel(s), element: (s) => normalizeElementKey(s), screen: (s) => normalizeScreenKey(`/${s}`, 'path'),
    };
    const slow: string[] = [];
    for (const u of units) for (const [name, fn] of Object.entries(surfaces)) {
      const ms = best(() => fn(rep(u, 7600)), 100);
      if (ms >= 100) slow.push(`${name} ${JSON.stringify(u)}: ${ms.toFixed(1)} ms`);
    }
    assert.deepEqual(slow, []);
  });

  it('D62 f gate: QA EA-31b adversarial units at 1,024 and 65,536 units cost at most 50 ms per value on every surface', () => {
    const units = ['%25', '%25253D', '%2525', '%253D', '%25x', '%', 'pin1234', 'a', '4 ', '1-', '&#61;', '1, ', '\u0664\u0661', '4111&nbsp;', '=\u200f', 'token=\u200f', 'a/', ';/', '1.', 'b-'];
    const surfaces: Record<string, (s: string) => unknown> = {
      prop: (s) => scrubFreeText(s, undefined, 256), label: (s) => safeLabel(s), element: (s) => normalizeElementKey(s), screen: (s) => normalizeScreenKey(`/${s}`, 'path'),
    };
    const slow: string[] = [];
    for (const len of [1024, 65_536]) for (const u of units) for (const [name, fn] of Object.entries(surfaces)) {
      const ms = best(() => fn(rep(u, len)), 50);
      if (ms > 50) slow.push(`${name} ${JSON.stringify(u)} x ${len}: ${ms.toFixed(1)} ms`);
    }
    assert.deepEqual(slow, []);
  });

  // D85 b (EA-11s) replaced "100K at most 6x benign": the EA-11r port made the benign `a` value 18x cheaper, so that
  // bound fell to its 5 ms floor while no attack row got slower. Each attack row now checks its own growth and its
  // cost against the EA-11q tree.
  // EA11Q_RATIO: CPU ms of the row at 100K / CPU ms of the in-test reference REF (`zz ` + Cyrillic prose, 100K units),
  // both best of 5 and measured interleaved. Values are the median of 3 rounds on the EA-11q tree
  // (RUN/evidence/ea11r/rollback normalize.ts; script RUN/evidence/ea11s/scripts/pins.mts; load 6.7-7.4, 2026-12-23).
  // A ratio is pinned, not absolute ms: absolute best-of-N ms varied 1.3x between rounds on one machine, while these
  // ratios stayed within about 5%.
  const EA11Q_RATIO: Record<string, number> = {
    'attr "1-"': 13.337, 'attr "1."': 12.499, 'attr "b-"': 4.868, 'attr "%2525"': 6.33, 'attr "1, "': 6.283,
    'attr "%25"': 5.667, 'attr "&#61;"': 3.636, 'attr "\u0664\u0661"': 2.109, 'attr "token=\u200f"': 2.997, 'attr "password=x/"': 2.344,
    'css "1-"': 0.015, 'css "1."': 0.013, 'css "b-"': 0.018, 'css "%2525"': 0.013, 'css "1, "': 0.013,
    'css "%25"': 0.013, 'css "&#61;"': 0.013, 'css "\u0664\u0661"': 0.007, 'css "token=\u200f"': 0.018, 'css "password=x/"': 0.024,
  };
  // D86 b: `token=\u200f` costs about 15% more since EA-11r (the squeeze segment scan on a non-Latin-1 value; LONG_RUN_HINT
  // is omitted, D85 d), so its pin tolerance is 1.35x. Every other row: 1.2x.
  const PIN_TOLERANCE: Record<string, number> = { 'attr "token=\u200f"': 1.35 };
  // D86 a: each row's 100K / 25K CPU ratio on the EA-11q tree (25K best of 3, 100K best of 5 interleaved with REF, both
  // with a 5 ms floor), the median of 3 rounds (RUN/evidence/ea11r/rollback normalize.ts; script
  // RUN/evidence/ea11s/scripts/linpins.mts; load 7.3-9.0, 2026-12-23). A row may grow at most 1.2x that, never over 12x
  // (quadratic is 16x). The pinned ratios hold a step in V8 cost between 50K and 80K units (`token=\u200f`,
  // `password=x/`) that EA-11q has as well. The CSS rows stay under the 5 ms floor at both sizes, hence 1.
  const EA11Q_GROWTH: Record<string, number> = {
    'attr "1-"': 4.02, 'attr "1."': 4.01, 'attr "b-"': 4, 'attr "%2525"': 3.97, 'attr "1, "': 4.03,
    'attr "%25"': 3.95, 'attr "&#61;"': 4.06, 'attr "\u0664\u0661"': 4.32, 'attr "token=\u200f"': 7.42, 'attr "password=x/"': 5.83,
    'css "1-"': 1, 'css "1."': 1, 'css "b-"': 1, 'css "%2525"': 1, 'css "1, "': 1,
    'css "%25"': 1, 'css "&#61;"': 1, 'css "\u0664\u0661"': 1, 'css "token=\u200f"': 1, 'css "password=x/"': 1,
  };

  it('D62 f\u2033 gate (D85 b): replay attributes (200,000 bound) and CSS scrub linearly: 25K to 50K at most 3x, 100K/25K at most 1.2x its EA-11q growth (12x cap), and at most 1.2x EA-11q (D86)', async () => {
    const { sanitizeCss } = await import('../../packages/web/src/experience-recording/serialize.js');
    const R = new Redactor();
    // As the engine's recording host scrubs attribute values (D62 f″: exempt from the 1,024 cap).
    const shapes: Record<string, (s: string) => unknown> = {
      attr: (s) => scrubFreeText(s, R, 1e5, 200_000),
      css: (s) => sanitizeCss(s),
    };
    assert.notEqual(scrubFreeText('a'.repeat(5000), R, 1e5, 200_000), '[REDACTED]');
    // Linux can account thread CPU in 1 ms ticks. Amortize each reading
    // over a batch so the minimum of several short samples is not rounded
    // down by a full tick. Keep all ratios and per-call limits unchanged.
    const batch = process.platform === 'linux' ? 5 : 1;
    const cpuMs = (f: () => unknown): number => {
      const u0 = process.threadCpuUsage();
      for (let i = 0; i < batch; i++) f();
      const u = process.threadCpuUsage(u0);
      return (u.user + u.system) / (1000 * batch);
    };
    const cpuBest = (f: () => unknown, n = 3): number => Math.min(...Array.from({ length: n }, () => cpuMs(f)));
    const REF = `zz ${rep('\u0436 ', 100_000)}`;
    const vsRef = (f: () => unknown): [number, number] => {
      let row = Infinity;
      let ref = Infinity;
      for (let run = 0; run < 5; run++) {
        ref = Math.min(ref, cpuMs(() => shapes.attr!(REF)));
        row = Math.min(row, cpuMs(f));
      }
      return [row, ref];
    };
    const units = ['1-', '1.', 'b-', '%2525', '1, ', '%25', '&#61;', '\u0664\u0661', 'token=\u200f', 'password=x/'];
    const slow: string[] = [];
    for (const [name, f] of Object.entries(shapes)) {
      for (const u of units) {
        const key = `${name} ${JSON.stringify(u)}`;
        const quarter = Math.max(cpuBest(() => f(rep(u, 25_000))), 5);
        const half = Math.max(cpuBest(() => f(rep(u, 50_000))), 5);
        const s = rep(u, 100_000);
        const [full, ref] = vsRef(() => f(s));
        const pinned = EA11Q_RATIO[key]!;
        const at = `25K ${quarter.toFixed(0)} ms, 50K ${half.toFixed(0)} ms, 100K ${full.toFixed(0)} ms, ref ${ref.toFixed(0)} ms`;
        if (half > 3 * quarter) slow.push(`${key}: 50K over 3x 25K (${at})`);
        const growth = Math.min(12, 1.2 * EA11Q_GROWTH[key]!);
        if (Math.max(full, 5) > growth * quarter) slow.push(`${key}: 100K ${(Math.max(full, 5) / quarter).toFixed(2)}x 25K, over ${growth.toFixed(2)}x (1.2x EA-11q ${EA11Q_GROWTH[key]}x, cap 12x) (${at})`);
        const tol = PIN_TOLERANCE[key] ?? 1.2;
        if (full > Math.max(5, tol * pinned * ref)) slow.push(`${key}: 100K ${(full / ref).toFixed(2)}x ref, over ${tol}x EA-11q ${pinned}x (${at})`);
      }
    }
    assert.deepEqual(slow, []);
    // The scheme residue is a linear superset: any `x://` left in a sheet still drops it.
    assert.equal(sanitizeCss('a{b:c} x-y+z.q://h'), '');
  });
});

// D68 b (QA EA-33b B-3): no backtracking over pair-name runs. U+00AD is in the pair-name class and is also `\p{Cf}`, the
// separator run's ignorable class; a 1,022-unit run took seconds per value before (web: up to 14 s on a hash route).
describe('experience: D68 b pair names never backtrack over name-class runs', () => {
  const R = new Redactor();
  const best = (f: () => unknown, stop = 20): number => {
    let b = Infinity;
    for (let run = 0; run < 3 && b > stop; run++) {
      const t = performance.now();
      f();
      b = Math.min(b, performance.now() - t);
    }
    return b;
  };
  const surfaces: [string, (s: string) => unknown][] = [
    ['prop', (s) => scrubFreeText(s, R, 256)],
    ['replay attr', (s) => scrubFreeText(s, R, 1e5, 200_000)],
    ['label', (s) => safeLabel(s, R)],
    ['element', (s) => normalizeElementKey(`id/${s}`, R)],
    ['screen', (s) => normalizeScreenKey(`/${s}`, 'native', R)],
    ['route', (s) => normalizeScreenKey(`/a/${s}`, 'path', R)],
    ['hash route', (s) => normalizeScreenKey(`/#/a/${s}`, 'hash', R)],
  ];

  it('every non-letter/digit name character x separator x position x surface takes at most 20 ms per value', () => {
    const chars = ['\u00ad', '_', '.', '-'];
    const seps = [':', '=', '>', '\uff1d', '\uff1a', '->', '=>', ':=', '==', '&#61;', '\\u003d', '%3D'];
    const slow: string[] = [];
    let n = 0;
    scrubFreeText('warm password=x', R, 256);
    for (const ch of chars) for (const sep of seps) {
      const run = ch.repeat(1022);
      const half = ch.repeat(511);
      const alt = `a${ch}`.repeat(511);
      const shapes: [string, string][] = [['prefix', `${run}${sep}x`], ['suffix', `${sep}x${run}`], ['between', `${half}${sep}x${half}`], ['name-run', `password${run}${sep}x`], ['alternating', `${alt}${sep}x`], ['alt-suffix', `${sep}x${alt}`], ['many pairs', `x${ch}${sep}`.repeat(340)]];
      for (const [pos, input] of shapes) for (const [surface, fn] of surfaces) {
        n++;
        const ms = best(() => fn(input));
        if (ms > 20) slow.push(`${surface} U+${ch.codePointAt(0)!.toString(16).padStart(4, '0')} ${JSON.stringify(sep)} ${pos}: ${ms.toFixed(1)} ms`);
      }
    }
    assert.equal(n, 4 * 12 * 7 * surfaces.length);
    assert.deepEqual(slow, []);
  });

  it('many pairs in one long replay value stay linear: soft hyphens cost at most 2x the same value without them', () => {
    // The backend's first D68 version searched for the next soft hyphen once per match: quadratic (517 ms over HTTP).
    const attr = (s: string) => scrubFreeText(s, R, 1e5, 200_000);
    attr('1:'.repeat(1000));
    for (const [plain, shy] of [['1:'.repeat(66_000), '1:\u00ad'.repeat(66_000)], ['1:'.repeat(99_999), '1:'.repeat(99_999) + '\u00ad'], ['a=b '.repeat(40_000), 'a=b\u00ad '.repeat(40_000)]]) {
      const base = Math.max(best(() => attr(plain!), 0), 5);
      const ms = best(() => attr(shy!), 0);
      assert.ok(ms <= 2 * base, `${JSON.stringify(shy!.slice(0, 8))} x ${shy!.length}: ${ms.toFixed(1)} ms vs ${base.toFixed(1)} ms without soft hyphens`);
    }
  });

  it('soft hyphens keep their pre-D68 meaning (expectations from the backend)', () => {
    assert.equal(scrubFreeText('pass\u00adword=hunter2 ok', undefined, 256), 'pass\u00adword=[REDACTED] ok');
    assert.equal(scrubFreeText('pass\u00ad\u00ad=v1x', undefined, 256), 'pass\u00ad\u00ad=[REDACTED]');
    assert.equal(scrubFreeText('x\u00ad[password]=v1x', undefined, 256), 'x\u00ad[password]=[REDACTED]');
    assert.equal(scrubFreeText('\u00ad\u00ad[token]: v1x', undefined, 256), '\u00ad\u00ad[token]: [REDACTED]');
    assert.equal(normalizeElementKey('key\u00ad:checkout'), 'key\u00ad::redacted');
    assert.equal(scrubFreeText('\u00ad=-password=v1x', undefined, 256), '\u00ad=-password=[REDACTED]');
    assert.equal(scrubFreeText('in\u00adter\u00adna\u00adtion\u00adal note', undefined, 256), 'in\u00adter\u00adna\u00adtion\u00adal note');
  });
});

// D70 c (the iOS U+FEFF defect): an alternation under `*` or `+` whose branches can take the same character backtracks
// exponentially when the run is followed by a failure. JS `\s` contains U+FEFF, which is also `\p{Cf}`, so
// `(?:[^\S\n]|\p{Cf})*` took 2^n steps on n x U+FEFF (web: about 200 ms at n = 24, never finishing at n = 64); so did the
// only-marker check (`[REDACTED]` also parsed as `[` + `REDACTED` + `]`) and CSS `content:` masking (`\\.|.` on `\`).
// Each is now one class or a linear scan. Each shape grows n and stops at the first slow value, so a regression fails in
// milliseconds instead of hanging the suite.
describe('experience: D70 c no overlapping alternations under * or + (U+FEFF and other Cf whitespace)', () => {
  const R = new Redactor();
  const best = (f: () => unknown, stop = 10): number => {
    let b = Infinity;
    for (let run = 0; run < 3 && b > stop; run++) {
      const t = performance.now();
      f();
      b = Math.min(b, performance.now() - t);
    }
    return b;
  };

  it('every code point in both a whitespace class and Cf, x shapes x n = 16 to 1,024 x every surface: at most 10 ms per value', async () => {
    const { maskText, sanitizeCss } = await import('../../packages/web/src/experience-recording/serialize.js');
    const both: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      if (/\p{Cf}/u.test(ch) && (/\s/u.test(ch) || /[\s\u00a0\u1680\u180e\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]/u.test(ch))) both.push(ch);
    }
    assert.ok(both.includes('\ufeff'), 'U+FEFF is in \\s and in Cf');
    const surfaces: [string, (s: string) => unknown][] = [
      ['prop', (s) => scrubFreeText(s, R, 256)],
      ['replay attr', (s) => scrubFreeText(s, R, 1e5, 200_000)],
      ['label', (s) => safeLabel(s, R)],
      ['element', (s) => normalizeElementKey(`id/${s}`, R)],
      ['screen', (s) => normalizeScreenKey(`/${s}`, 'native', R)],
      ['route', (s) => normalizeScreenKey(`/a/${s}`, 'path', R)],
      ['hash route', (s) => normalizeScreenKey(`/#/a/${s}`, 'hash', R)],
      ['recording text', (s) => maskText(s)],
      ['recording css', (s) => sanitizeCss(`a{content:"${s}`)],
    ];
    const slow: string[] = [];
    let n = 0;
    scrubFreeText('warm password=x', R, 256);
    for (const ch of both) {
      const shapes: [string, (k: number) => string][] = [
        ['word=', (k) => `word=${ch.repeat(k)}`],
        ['lead', (k) => `password:${ch.repeat(k)}x`],
        ['quote lead', (k) => `password=x= ${ch.repeat(k)}y`],
        ['quote tail', (k) => `password=x= "a${ch}=${ch.repeat(k)}b" ${ch.repeat(k)}c`],
        ['with NBSP', (k) => `password:${`\u00a0${ch}`.repeat(k)}x`],
      ];
      for (const [shape, mk] of shapes) for (const [surface, fn] of surfaces) {
        for (const k of [16, 24, 64, 256, 1024]) {
          n++;
          const ms = best(() => fn(mk(k)));
          if (ms > 10) {
            slow.push(`${surface} U+${ch.codePointAt(0)!.toString(16)} ${shape} n=${k}: ${ms.toFixed(1)} ms`);
            break;
          }
        }
      }
    }
    for (const [shape, mk] of [['only markers', (k: number) => `password=${'[REDACTED]-'.repeat(k)}x`], ['css backslashes', (k: number) => `a{content:"${'\\\\'.repeat(k)}`]] as const) {
      for (const [surface, fn] of surfaces) {
        for (const k of [16, 24, 64, 256, 1024]) {
          n++;
          const ms = best(() => fn(mk(k)));
          if (ms > 10) {
            slow.push(`${surface} ${shape} n=${k}: ${ms.toFixed(1)} ms`);
            break;
          }
        }
      }
    }
    assert.equal(n, (both.length * 5 + 2) * surfaces.length * 5);
    assert.deepEqual(slow, []);
  });

  it('the rewritten patterns keep their meaning (expectations from the backend; CSS from the pre-change web)', async () => {
    const { sanitizeCss } = await import('../../packages/web/src/experience-recording/serialize.js');
    assert.equal(scrubFreeText('password:\ufeff\u00a0\ufeffhunter2 ok', undefined, 256), 'password:\ufeff\u00a0\ufeff[REDACTED] ok');
    assert.equal(scrubFreeText('password=\ufeff"hunter 2" ok', undefined, 256), 'password=\ufeff"[REDACTED]" ok');
    assert.equal(scrubFreeText('password=x= \ufeff"a b" c', undefined, 256), 'password=[REDACTED] c');
    assert.equal(scrubFreeText('password=[REDACTED]-[REDACTED] ok', undefined, 256), 'password=[REDACTED]-[REDACTED] ok');
    assert.equal(normalizeElementKey('id/password:\ufeff/x'), 'id/password:\ufeff/:redacted');
    assert.equal(normalizeElementKey('id/token:\ufeff\ufeffabc/x'), 'id/token::redacted/x');
    assert.equal(normalizeElementKey('id/password=[REDACTED]-[REDACTED]/x'), 'id/password=[REDACTED]-[REDACTED]/x');
    assert.equal(sanitizeCss('a::before{content:"Hi \\"you\\""}b{content:\'x\'}'), 'a::before{content:"** *******"}b{content:\'*\'}');
    assert.equal(sanitizeCss('a{content:"open'), 'a{content:"open');
    assert.equal(sanitizeCss('a{content:"x\\\\"}'), 'a{content:"***"}');
  });
});

// D69 a (QA EA-34a R-3): the soft-hyphen-only skip searched the rest of the value again after every skip (web: 97 ms
// for `\u00ad＝` x 4,096 at the 8,192-unit replay-attribute cap, 6.2 s at 65,536). The pending match and each
// soft-hyphen run are now measured once, as on the backend (EA-10r).
describe('experience: D69 a soft-hyphen skips are linear', () => {
  const R = new Redactor();
  const best = (f: () => unknown): number => {
    let b = Infinity;
    for (let run = 0; run < 3; run++) {
      const t = performance.now();
      f();
      b = Math.min(b, performance.now() - t);
    }
    return b;
  };
  const units = ['\u00ad\uff1d', '\u00ad=', '\u00ad:', '\u00ad\uff1a', '\u00ad'];
  const fill = (u: string, len: number) => u.repeat(Math.ceil(len / u.length)).slice(0, len);

  it('soft-hyphen units at about 1K: at most 20 ms per value on every surface', () => {
    const surfaces: [string, (s: string) => unknown][] = [
      ['prop', (s) => scrubFreeText(s, R, 256)],
      ['replay attr', (s) => scrubFreeText(s, R, 1e5, 200_000)],
      ['label', (s) => safeLabel(s, R)],
      ['element', (s) => normalizeElementKey(`id/${s}`, R)],
      ['screen', (s) => normalizeScreenKey(`/${s}`, 'native', R)],
      ['route', (s) => normalizeScreenKey(`/a/${s}`, 'path', R)],
      ['hash route', (s) => normalizeScreenKey(`/#/a/${s}`, 'hash', R)],
    ];
    const slow: string[] = [];
    for (const s of [...units.map((u) => fill(u, 1024)), `${'\u00ad'.repeat(1020)}=x`]) for (const [surface, fn] of surfaces) {
      const ms = best(() => fn(s));
      if (ms > 20) slow.push(`${surface} ${JSON.stringify(s.slice(0, 2))} x ${s.length}: ${ms.toFixed(1)} ms`);
    }
    assert.deepEqual(slow, []);
  });

  it('replay attributes (200,000 bound) stay linear: 16,384 / 65,536 / 199,000 units at most 100 ms, 199,000 at most 25x 16,384', () => {
    const attr = (s: string) => scrubFreeText(s, R, 1e5, 200_000);
    attr(fill(units[0]!, 4096));
    const slow: string[] = [];
    for (const [name, mk] of [...units.map((u) => [JSON.stringify(u), (len: number) => fill(u, len)] as const), ['run then =', (len: number) => `${'\u00ad'.repeat(len - 2)}=x`] as const]) {
      const at: Record<number, number> = {};
      for (const len of [16_384, 65_536, 199_000]) {
        at[len] = best(() => attr(mk(len)));
        if (at[len]! > 100) slow.push(`${name} x ${len}: ${at[len]!.toFixed(1)} ms`);
      }
      if (at[199_000]! > 25 * Math.max(at[16_384]!, 1)) slow.push(`${name}: ${at[199_000]!.toFixed(1)} ms at 199,000 vs ${at[16_384]!.toFixed(1)} ms at 16,384`);
    }
    assert.deepEqual(slow, []);
  });
});

// D72 a (QA EA-36a BLK-E, R-3) and D73 d (iOS QA EA-36c shapes, backend EA-10t): adjacent quantifiers that can take the
// same unit (`\s*[:=#]?\s*` in the named-code rules, the two whitespace runs and the two quote runs of the
// Authorization heads) split a run in O(n²) ways; the email token rule rescanned `a@b` + dots for every `@`; the
// soft-hyphen pass matched the rest of a default-ignorable block once per soft-hyphen run. Web before (EA-11n, CPU):
// 76 of 1,840 values over 20 ms, up to 548 ms per 8K replay attribute. The backend's EA-10t rewrites are ported
// verbatim; these gates use the same shapes at the web caps (1,024 units keyed, 8,192 per replay attribute).
describe('experience: D72 a / D73 d adjacent quantifiers, email, Cf blocks are linear at the web caps', () => {
  const R = new Redactor();
  const cpu = (f: () => unknown, limit: number): number => {
    let b = Infinity;
    for (let run = 0; run < 3 && b > limit; run++) {
      const u0 = process.threadCpuUsage();
      f();
      const u = process.threadCpuUsage(u0);
      b = Math.min(b, (u.user + u.system) / 1000);
    }
    return b;
  };
  const F = '\ufeff';
  const shapes: [string, (n: number) => string][] = [
    ['auth FEFF^n =x', (n) => `authorization${F.repeat(n)}=x`],
    ['Auth: FEFF^n =x', (n) => `Authorization:${F.repeat(n)}=x`],
    ['auth ws^n x', (n) => `authorization${' '.repeat(n)}x`],
    ['auth "^n', (n) => `authorization${'"'.repeat(n)}`],
    ['auth \\"^n', (n) => `authorization${'\\"'.repeat(n >> 1)}`],
    ['auth sp => sp^n', (n) => `authorization${' '.repeat(n >> 1)}=>${' '.repeat(n >> 1)}x`],
    ['authHeader', (n) => `Authorization: Bearer${' '.repeat(n)}x`],
    ['quoteAhead', (n) => `"authorization"${'"'.repeat(n)}:"v"`],
    ['email a@b .^n @', (n) => `a@b${'.'.repeat(n)}@`],
    ['email a@b .x^n @', (n) => `a@b${'.x'.repeat(n >> 1)}@`],
    ...['cvv', 'otp', 'code'].flatMap((w) => [
      [`${w} FEFF^n x 123`, (n: number) => `${w}${F.repeat(n)}x 123`],
      [`${w} U+2028^n x 123`, (n: number) => `${w}${'\u2028'.repeat(n)}x 123`],
      [`${w} sp^n 123`, (n: number) => `${w}${' '.repeat(n)}123`],
      [`${w} sp^n : sp^n x`, (n: number) => `${w}${' '.repeat(n >> 1)}:${' '.repeat(n >> 1)}x`],
      [`${w} is sp^n x`, (n: number) => `${w} is${' '.repeat(n)}x`],
    ] as [string, (n: number) => string][]),
    ...['zz', 'password', 'authorization'].flatMap((h) => [
      [`${h}= shyFEFF^n`, (n: number) => `${h}=${'\u00ad\ufeff'.repeat(n >> 1)}x`],
      [`${h}: shyFEFF^n "v"`, (n: number) => `${h}:${'\u00ad\ufeff'.repeat(n >> 1)}"v"`],
    ] as [string, (n: number) => string][]),
  ];

  it('every shape x every keyed surface at 1,024 units and replay attributes at 8,192: at most 20 ms CPU per value', () => {
    const keyed: [string, (s: string) => unknown][] = [
      ['prop', (s) => scrubFreeText(s, R, 256)],
      ['label', (s) => safeLabel(s, R)],
      ['element', (s) => normalizeElementKey(`id/${s}`, R)],
      ['element raw', (s) => normalizeElementKey(s, R)],
      ['screen', (s) => normalizeScreenKey(`/${s}`, 'native', R)],
      ['route', (s) => normalizeScreenKey(`/a/${s}`, 'path', R)],
      ['hash route', (s) => normalizeScreenKey(`/#/a/${s}`, 'hash', R)],
    ];
    const slow: string[] = [];
    let n = 0;
    scrubFreeText('warm password=x', R, 256);
    for (const [name, mk] of shapes) {
      for (const [surface, fn] of keyed) {
        n++;
        const v = mk(1024).slice(0, 1024);
        const ms = cpu(() => fn(v), 20);
        if (ms > 20) slow.push(`${surface} ${name} x 1024: ${ms.toFixed(1)} ms`);
      }
      n++;
      const v = mk(8192).slice(0, 8192);
      const ms = cpu(() => scrubFreeText(v, R, 1e5, 200_000), 20);
      if (ms > 20) slow.push(`replay attr ${name} x 8192: ${ms.toFixed(1)} ms`);
    }
    assert.equal(n, shapes.length * 8);
    assert.deepEqual(slow, []);
  });

  it('a long whitespace run after a code word or Authorization stays linear in the replay-attribute bound (16K to 199K at most 25x)', () => {
    const attr = (s: string) => scrubFreeText(s, R, 1e5, 200_000);
    const slow: string[] = [];
    for (const [name, mk] of [['otp sp^n 123', (n: number) => `otp${' '.repeat(n - 6)}123`], ['auth ws^n x', (n: number) => `authorization${' '.repeat(n - 14)}x`], ['zz= shyFEFF^n', (n: number) => `zz=${'\u00ad\ufeff'.repeat((n - 4) >> 1)}x`]] as const) {
      const small = cpu(() => attr(mk(16_384)), 0);
      const big = cpu(() => attr(mk(199_000)), 0);
      if (big > 25 * Math.max(small, 1)) slow.push(`${name}: ${big.toFixed(1)} ms at 199,000 vs ${small.toFixed(1)} ms at 16,384`);
    }
    assert.deepEqual(slow, []);
  });

  it('the rewrites keep their meaning (expectations from the backend)', () => {
    const t = (s: string) => scrubFreeText(s, undefined, 256);
    assert.equal(t('otp 482913'), 'otp [REDACTED]');
    assert.equal(t('your code is 4829'), 'your code is [REDACTED]');
    assert.equal(t('pin =  1234 ok'), 'pin =  [REDACTED] ok');
    assert.equal(t('passcode#987654'), 'passcode#[REDACTED]');
    assert.equal(t('code   is   123'), 'code   is   [REDACTED]');
    assert.equal(t('otp is: 123456'), 'otp is: [REDACTED]');
    assert.equal(t('Authorization: Bearer abcdefgh12345678'), 'Authorization: [REDACTED]');
    assert.equal(t('authorization="Basic dXNlcjpwYXNzd29yZA=="'), 'authorization="[REDACTED]"');
    assert.equal(t('proxy-authorization => token abcdefgh1234'), 'proxy-authorization => [REDACTED]');
    assert.equal(t('mail a@b.co now'), 'mail [REDACTED] now');
    assert.equal(t('a@b.c@d'), 'a@b.c@d');
    assert.equal(t('password=\u00ad\ufeff\u00ad\ufeffhunter2'), 'password=\u00ad\ufeff\u00ad\ufeff[REDACTED]');
    assert.equal(normalizeElementKey('id/authorization:Bearer abcdefgh1234/x'), 'id/authorization::redacted/x');
    assert.equal(normalizeElementKey('id/authorization"]  =>  token x/y'), 'id/authorization"]  =>  :redacted/y');
    assert.equal(normalizeElementKey('id/a@b.co'), 'id/:redacted');
  });
});

// D79 d T-1 (QA EA-36d, mutants W5/R5): whitespace after the mark of a named one-time code. NAMED_CODE without `\s*`
// after `[:=#]` leaves these native screen keys as they are. The same rows and outputs as the backend
// (test/experience-unit.test.ts, "named one-time codes with spaces after the mark").
describe('experience: named one-time codes with spaces after the mark (D79 d T-1)', () => {
  const cases: [string, string, string, string][] = [
    // raw, native screen key, element key, free text
    [':otp#  1234', ':redacted', ':otp#  :id', ':otp#  [REDACTED]'],
    ['::::cvc#    123', ':redacted', '::::cvc#    123', '::::cvc#    [REDACTED]'],
    ['otp#  123456', ':redacted', 'otp#  :id', 'otp#  [REDACTED]'],
    ['otp# 1234', ':redacted', 'otp# :id', 'otp# [REDACTED]'],
    ['otp  #  1234', ':redacted', 'otp  #  :id', 'otp  #  [REDACTED]'],
    ['cvv#  123', ':redacted', 'cvv#  123', 'cvv#  [REDACTED]'],
    ['otp#1234', ':redacted', 'otp#:id', 'otp#[REDACTED]'],
  ];
  for (const [raw, screen, element, text] of cases) {
    it(JSON.stringify(raw), () => {
      assert.equal(normalizeScreenKey(raw, 'native'), screen);
      assert.equal(normalizeElementKey(raw), element);
      assert.equal(scrubFreeText(raw, undefined, 256), text);
      assert.equal(looksSensitive(raw), true);
    });
  }
});

// D79 a (QA EA-36d BLK-G; backend EA-10u, ported in EA-11r): a long run of letters or digits (any script), alone or with
// soft hyphens, after a separator, was tried as a pair name at every position, and the Redactor pair rule tried every
// start of a long run of key characters. Web before (EA-11q, CPU): `zz=` + 8K of `ж`, `中` or `٣` in a replay
// attribute 33-37 ms (16K: 66-73 ms), `"k": "` + 16K `ж` 66 ms, `zz ` + 16K `a` 25 ms; 666 of 5,824 grid values over
// 20 ms. The grid, the 199K rule and the pins are the backend's (test/experience-dos.test.ts, D79 a).
// EA-11t: the PAIR rule is not exported (an export changed the shipped code shape and cost about 12 B gzip, D91 b).
// The test reads the PAIR literal from textPairs in the shipped source; the output pins cover textPairs itself.
const PAIR = (() => {
  const src = readFileSync(fileURLToPath(new URL('../../packages/web/src/experience/normalize.ts', import.meta.url)), 'utf8');
  const m = /function textPairs\(s: string\): string \{\n  const re = \/(.+)\/gu;\n/.exec(src);
  assert.ok(m, 'the PAIR literal of textPairs');
  return new RegExp(m[1]!, 'gu');
})();

describe('experience: D79 a long name-class runs in every script, with and without soft hyphens', () => {
  const R = new Redactor();
  const S = '\u00ad';
  const UNITS = ['a', 'Z', 'ж', '中', 'ا', 'ß', '٣', '١', '߁', '๓', '᠑', '𝟏', '𑁧', '\u{20000}', `ж${S}`, `a${S}`, `${S}ж`, `жж${S}`, `${S.repeat(64)}ж`, `${'ж'.repeat(64)}${S}`, `${S.repeat(64)}＝`, `${S.repeat(512)}＝`, S, 'ж_', 'жжжж.', 'ж-'];
  const HEADS = ['zz=', 'zz:', 'zz ', 'password=', '', 'x[', '"k": "'];
  const rep = (u: string, n: number) => u.repeat(Math.ceil(n / u.length)).slice(0, n);
  const attr = (v: string) => scrubFreeText(v, R, 1e5, 200_000);
  const cpu = (f: () => unknown, limit: number, n = 3): number => {
    let b = Infinity;
    for (let run = 0; run < n && b > limit; run++) {
      const u0 = process.threadCpuUsage();
      f();
      const u = process.threadCpuUsage(u0);
      b = Math.min(b, (u.user + u.system) / 1000);
    }
    return b;
  };
  // D85 c (EA-11s): a unit that is a digit (any script, astral too) pays the digit-run checks (R-7, the class of backend
  // RES-G2; EA-11r measured `"k": "𑁧":redacted` at 16K at 20.2 ms, 20.0 ms before the port). Such a row passes at
  // 25 ms or less, or at most 2x the same unit, surface, size and tail with the `zz ` head (the text row). D90 b: the
  // text row itself passes at 30 ms or less, or at most 3x the plain `zz a` text row of the same surface, size and tail,
  // the two measured interleaved (best of 3 each). Every other row keeps 20 ms.
  const isDigit = (u: string) => /^\p{Nd}+$/u.test(u);
  const over = (u: string, h: string, ms: number, text: () => unknown, plain: () => unknown): string | null => {
    if (ms <= 20) return null;
    if (!isDigit(u)) return '';
    if (h === 'zz ') {
      if (ms <= 30) return null;
      let row = Infinity;
      let base = Infinity;
      for (let run = 0; run < 3; run++) {
        row = Math.min(row, cpu(text, 0, 1));
        base = Math.min(base, cpu(plain, 0, 1));
      }
      return row <= 3 * base ? null : ` (digit text row, limit 30 ms or 3x the zz a text: ${row.toFixed(1)} vs ${base.toFixed(1)} ms)`;
    }
    if (ms <= 25) return null;
    const ref = cpu(text, 0);
    return ms <= 2 * ref ? null : ` (digit row, limit 25 ms or 2x the zz text ${ref.toFixed(1)} ms)`;
  };

  it('26 units x 7 heads x 3 tails: keyed surfaces at 1,024 units and replay attributes at 8K and 16K, at most 20 ms CPU each (digit units: D85 c)', () => {
    const keyed: [string, (s: string) => unknown][] = [
      ['prop', (s) => scrubFreeText(s, R, 256)],
      ['label', (s) => safeLabel(s, R)],
      ['element', (s) => normalizeElementKey(s, R)],
      ['screen', (s) => normalizeScreenKey(`/${s}`, 'native', R)],
      ['route', (s) => normalizeScreenKey(`/a/${s}`, 'path', R)],
      ['hash route', (s) => normalizeScreenKey(`/#/a/${s}`, 'hash', R)],
    ];
    const slow: string[] = [];
    let n = 0;
    attr('warm password=x');
    for (const u of UNITS) for (const h of HEADS) for (const tail of ['', '=x', ':redacted']) {
      const name = `${JSON.stringify(h + u).slice(0, 20)}${tail}`;
      for (const [surface, fn] of keyed) {
        n++;
        const v = (h + rep(u, 1024)).slice(0, 1024 - tail.length) + tail;
        const ms = cpu(() => fn(v), 20);
        const t = (`zz ${rep(u, 1024)}`).slice(0, 1024 - tail.length) + tail;
        const a = (`zz ${rep('a', 1024)}`).slice(0, 1024 - tail.length) + tail;
        const why = over(u, h, ms, () => fn(t), () => fn(a));
        if (why !== null) slow.push(`${surface} ${name} 1024: ${ms.toFixed(1)} ms${why}`);
      }
      for (const len of [8192, 16_384]) {
        n++;
        const v = h + rep(u, len) + tail;
        const ms = cpu(() => attr(v), 20);
        const t = `zz ${rep(u, len)}${tail}`;
        const a = `zz ${rep('a', len)}${tail}`;
        const why = over(u, h, ms, () => attr(t), () => attr(a));
        if (why !== null) slow.push(`replay attribute ${name} ${len}: ${ms.toFixed(1)} ms${why}`);
      }
    }
    assert.equal(n, 26 * 7 * 3 * 8);
    assert.deepEqual(slow, []);
  });

  it('QA EA-36d shapes: an 8K replay attribute `zz=` + Cyrillic, Han or Arabic-Indic digits (33-37 ms before) at most 20 ms (digit units: D85 c)', () => {
    const slow: string[] = [];
    for (const u of ['ж', '中', '٣', 'ж\u00ad', 'a', '\u{1d7cf}', '\u{1d400}', 'a1']) for (const [wrap, w] of [['zz= start', (r: string) => `zz=${r}`], ['=x end', (r: string) => `${r}=x`], [':redacted', (r: string) => `zz=${r}:redacted`]] as const) {
      const v = w(rep(u, 8192));
      const ms = cpu(() => attr(v), 20);
      const why = over(u, 'zz=', ms, () => attr(v.replace(/^zz=/, '').replace(/^/, 'zz ')), () => undefined);
      if (why !== null) slow.push(`${JSON.stringify(u)} ${wrap}: ${ms.toFixed(1)} ms${why}`);
    }
    assert.deepEqual(slow, []);
  });

  it('at 199K units: `zz=` + a run within 40 ms (or 2x) of the same text with `zz ` as the head', () => {
    const slow: string[] = [];
    for (const u of UNITS) {
      const v = (`zz=${rep(u, 199_000)}`).slice(0, 199_000);
      const p = (`zz ${rep(u, 199_000)}`).slice(0, 199_000);
      let ms = Infinity;
      let base = Infinity;
      const ok = () => ms - base <= 40 || ms <= 2 * base;
      for (let i = 0; i < 4 && (i === 0 || !ok()); i++) {
        ms = Math.min(ms, cpu(() => attr(v), 0, 1));
        base = Math.min(base, cpu(() => attr(p), 0, 1));
      }
      if (!ok()) slow.push(`${JSON.stringify(u).slice(0, 12)}: ${ms.toFixed(1)} ms (plain ${base.toFixed(1)} ms)`);
    }
    assert.deepEqual(slow, []);
  });

  it('outputs pinned (the backend pins, and its kept-window rows padded past the squeeze sizes)', () => {
    const tx = (s: string) => scrubFreeText(s, R, 1000);
    assert.equal(tx(`password=${'ж'.repeat(70)} x`), 'password=[REDACTED] x');
    assert.equal(tx(`${'ж'.repeat(70)}=v`), `${'ж'.repeat(70)}=v`);
    assert.equal(tx(`${'ж'.repeat(70)}_token=v w`), `${'ж'.repeat(70)}_token=[REDACTED] w`);
    assert.equal(tx(`password${S.repeat(70)}=v w`), `password${S.repeat(70)}=[REDACTED] w`);
    assert.equal(tx(`password${S.repeat(10)}=v w`), `password${S.repeat(10)}=[REDACTED] w`);
    assert.equal(tx(`a_${S.repeat(64)}_password=v w`), `a_${S.repeat(64)}_password=[REDACTED] w`);
    const pad = 'k '.repeat(1030);
    for (const [v, want] of [
      // 9 units are kept after a segment's first letter, for `(?!:redacted|:id\b)` (backend mutant G2).
      [`password:redacted${'ж'.repeat(64)}=x`, 'password:[REDACTED]'],
      [`password:id${'ж'.repeat(130)}=x`, 'password:[REDACTED]'],
      [`password:redacted${'a'.repeat(400)}[k]=v`, 'password:[REDACTED]'],
      [`a_${rep(`ж${S}`, 131)}_x=v`, `a_${rep(`ж${S}`, 131)}_x=v`],
      // A long U+00AD run before a name keeps its last 66 (G3).
      [`_${S.repeat(67)}password=v w`, `_${S.repeat(67)}password=[REDACTED] w`],
      [`.${S.repeat(100)}token=v w`, `.${S.repeat(100)}token=[REDACTED] w`],
      [`_${S.repeat(200)}a_password[k]=v w`, `_${S.repeat(200)}a_password[k]=[REDACTED] w`],
      // A trailing U+00AD run before `[` keeps its last 66 (G10): more than 64 of them is no name.
      [`password${S.repeat(100)}[k]=v w`, `password${S.repeat(100)}[k]=v w`],
      // 33-64 astral letters (66-128 units) are a live name: starts are counted in code points (G8).
      [`password=x/${'\u{1d41a}'.repeat(40)}_token=v w`, `password=[REDACTED]/${'\u{1d41a}'.repeat(40)}_token=[REDACTED] w`],
      [`password=x/${'\u{1d41a}'.repeat(33)}token=v w`, `password=[REDACTED]/${'\u{1d41a}'.repeat(33)}token=[REDACTED] w`],
      // The pair rule's window: a key of up to 128 characters right before the separator, after a long key-character run.
      [`zz ${'a'.repeat(5000)} ${'b'.repeat(128)}_token=v w`, `zz ${'a'.repeat(5000)} ${'b'.repeat(128)}_token=[REDACTED] w`],
      [`zz ${'a'.repeat(5000)}-${'b'.repeat(127)}_token=v w`, `zz ${'a'.repeat(5000)}-${'b'.repeat(127)}_token=[REDACTED] w`],
      [`zz ${'a'.repeat(5000)}->v password=w`, `zz ${'a'.repeat(5000)}->v password=[REDACTED]`],
    ] as const) assert.equal(attr(pad + v), pad + want, v.slice(0, 24));
  });

  it('the squeezed searches return what the plain search returns, from every start position (every third in long shapes; both rules)', () => {
    // Shapes that put drops, gaps and kept windows next to each other: long segments (any script, astral too), soft-hyphen
    // runs that shrink, lead or trail a segment or fill it, key-character runs of 400+ around `-`, `->` and quotes.
    const shapes = [
      `zz=${'ж'.repeat(300)}=x password:${'a'.repeat(200)}${S.repeat(90)}[k]=v`,
      `x ${S.repeat(200)}-password=v ${S.repeat(70)}=${S.repeat(3)}＝ q${S.repeat(80)}`,
      `_${S.repeat(150)}a_password[k]=v ${'ж'.repeat(80)}${S.repeat(100)}${'ж'.repeat(10)}=v`,
      `password=x/${'\u{1d41a}'.repeat(70)}_token=v ${rep(`ж${S}`, 300)}:redacted`,
      `${rep(`${S.repeat(64)}＝`, 700)}token=v`,
      `zz ${'a'.repeat(500)}_token->v ${rep('b-', 300)}>x "${'c'.repeat(450)}": "v" ${'d'.repeat(401)}-${'e'.repeat(401)}=y`,
      `${'a'.repeat(401)}\u200b${'b'.repeat(402)}:=v`,
      // A trigger (`->`) with 200+ key characters on both sides: no FREE run may hold it.
      `zz ${'a'.repeat(450)}_token->${'v'.repeat(450)} ${'w'.repeat(300)}-->${'x'.repeat(300)}=y`,
    ];
    const bad: string[] = [];
    const squeezed = { PAIR_HEAD: 0, PAIR: 0 };
    // PAIR: since EA-24p its search is pairNext (no squeeze copy); the same check holds for it.
    for (const s of shapes) for (const [name, src] of [['PAIR_HEAD', new RegExp(PAIR_HEAD, 'gu')], ['PAIR', PAIR]] as const) {
      const plain = new RegExp(src);
      const re = new RegExp(src);
      const find = name === 'PAIR' ? pairNext(s, re) : searcher(s, re, () => squeeze(s));
      if (name === 'PAIR_HEAD' && !squeeze(s)) continue;
      squeezed[name]++;
      // Every start in short shapes, every third in the long ones (the plain search is the slow side here).
      for (let from = 0; from <= s.length; from += s.length > 800 ? 3 : 1) {
        plain.lastIndex = re.lastIndex = from;
        const want = plain.exec(s);
        const got = find();
        if (want?.index !== got?.index || want?.[0] !== got?.[0] || (want && plain.lastIndex !== re.lastIndex)) bad.push(`${name} ${JSON.stringify(s.slice(0, 16))} from ${from}`);
      }
    }
    assert.deepEqual(bad.slice(0, 5), []);
    assert.ok(squeezed.PAIR_HEAD >= 6 && squeezed.PAIR >= 2, JSON.stringify(squeezed));
  });

  it('the prefilter classes: the backend LONG_RUN_HINT exclusions hold no letter, digit or U+00AD (whole BMP)', () => {
    const excl = /[\x00-\x2f\x3a-\x40\x5b-\x60\x7b-\x7f\u00a0-\u00a9\u00ab\u00ac\u00ae-\u00b1\u00b4\u00b6-\u00b8\u00bb\u00bf\u00d7\u00f7\u2000-\u206f\u3000-\u3004\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff64]/;
    const name = /[\p{L}\p{N}\u00ad]/u;
    const both: string[] = [];
    for (let c = 0; c < 0x10000; c++) if (c < 0xd800 || c > 0xdfff) { const ch = String.fromCharCode(c); if (excl.test(ch) && name.test(ch)) both.push(c.toString(16)); }
    assert.deepEqual(both, []);
  });
});

// Last in this file: no squeezed search in any test above fell back to the plain one (a fallback keeps the output right,
// so a drop rule that removed a start that can match would otherwise go unseen). Backend twin: experience-dos.test.ts.
// D88 b (backend BLK-H, RUN/qa/EA-36f-a.md): the backend pairDeadAt kept a one-entry cache compared by content, so
// scrubbing equal content a second time cost O(n^2). The web port keeps no state between calls (the squeeze copy and
// its drop lookup live in one search), and this gate keeps it that way: a repeat or an equal copy costs what the
// first scrub costs, on secret-name heads too.
// EA-36f-b T-5 (EA-11t, D91 c): cost-only mutants that no output test can see. Q1: `piece()` as a linear scan (the
// squeeze search maps every position through it, so many dropped ranges make it quadratic). (Q3, FREE without its
// lookbehind, went with FREE in EA-24p: the PAIR search is pairNext.)
describe('experience: D91 c squeeze lookups stay linear (T-5)', () => {
  const R = new Redactor();
  const rep = (u: string, n: number) => u.repeat(Math.ceil(n / u.length)).slice(0, n);
  const cpu = (f: () => unknown): number => {
    let b = Infinity;
    for (let run = 0; run < 3; run++) {
      const u0 = process.threadCpuUsage();
      f();
      const u = process.threadCpuUsage(u0);
      b = Math.min(b, (u.user + u.system) / 1000);
    }
    return b;
  };

  it('piece(): 20,000 lookups in 10,000 pieces cost at most 10x the same lookups in 100 pieces (binary search; a scan is about 100x)', () => {
    const table = (n: number) => Array.from({ length: n }, (_, i) => [i * 10, i * 7, 5]);
    const look = (k: number[][]) => () => {
      let x = 0;
      for (let i = 0; i < 20_000; i++) x += piece(k, (i * 7919) % (k.length * 10), 0);
      return x;
    };
    const small = table(100);
    const big = table(10_000);
    assert.equal(piece(big, 99_995, 0), 9_999);
    assert.equal(piece(big, 55, 0), 5);
    assert.equal(piece(big, 7, 1), 1);
    const a = Math.max(cpu(look(small)), 1);
    const b = cpu(look(big));
    assert.ok(b <= 10 * a, `10K pieces ${b.toFixed(1)} ms vs 100 pieces ${a.toFixed(1)} ms`);
  });

  it('many dropped ranges: `password=` + ((жж U+00AD) x 30 + `==`) at 199K costs at most 15x its 16K (12x the units)', () => {
    // 91-unit segments: about two dropped ranges each, so about 4,400 pieces at 199K. Linear is about 11x; Q1 was 17x.
    const v = (n: number) => `password=${rep(`${'\u0436\u0436\u00ad'.repeat(30)}==`, n - 9)}`;
    const attr = (s: string) => scrubFreeText(s, R, 1e5, 200_000);
    const a = cpu(() => attr(v(16_384)));
    const b = cpu(() => attr(v(199_000)));
    assert.ok(b <= 15 * a, `199K ${b.toFixed(1)} ms vs 16K ${a.toFixed(1)} ms (${(b / a).toFixed(1)}x)`);
  });

});

// EA-24p (D157 b, QA EA-36i X3 and O1): a key chain before a mark and a long whitespace/Cf run
// (`authorization-authorization-…=>` + U+FEFF…) made the PAIR search try up to 128 starts, each over the whole run:
// about 35 ms per recorded 8K attribute value on the page's main thread (X3) and about 5 ms at the 1,024 cap (O1).
// pairNext tries the rest of the pattern once per key end. Its matches equal the regex's from every start.
describe('experience: EA-24p chained pair heads before a long run stay linear (D157 b)', () => {
  const R = new Redactor();
  const rep = (u: string, n: number) => u.repeat(Math.ceil(n / u.length)).slice(0, n);
  const cpu = (f: () => unknown, n = 3): number => {
    let b = Infinity;
    for (let run = 0; run < n; run++) {
      const u0 = process.threadCpuUsage();
      f();
      const u = process.threadCpuUsage(u0);
      b = Math.min(b, (u.user + u.system) / 1000);
    }
    return b;
  };
  const UNITS = ['Proxy-Authorization-', 'authorization-', 'PASSWORD-', 'a-'];
  const MARKS = ['->', '-->', ' ->', '=>', ':'];
  const RUNS = [' \u00ad', ' ', '\ufeff', '\u3000'];
  const TAILS = ['', '"', '""x'];
  const chain = (u: string, k: number, m: string, r: string, t: string, n: number) => {
    const head = u.repeat(k).slice(0, -1) + m;
    return head + rep(r, Math.max(0, n - head.length - t.length)) + t;
  };

  it('pairNext returns what the PAIR regex returns from every start, in increasing, decreasing and shuffled order', () => {
    let seed = 0x24f;
    const rnd = (n: number) => {
      seed ^= seed << 13;
      seed >>>= 0;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      seed >>>= 0;
      return seed % n;
    };
    const values: string[] = [];
    for (const len of [1, 2, 128, 129, 130]) for (const name of ['a', 'a-', '-']) for (const mark of ['->', '-->', '=>', ':', ' ->', '-\u00ad>', '"']) for (const tail of ['', 'v', '\ufeff\ufeff', '"v"']) for (const q of ['', '"', "'", '\\"']) {
      values.push(len > 2 ? `x ${q}${rep(name, len)}${q}${mark}${tail} y` : `${q}${rep(name, len)}${q}${mark}${tail}`);
    }
    for (const u of UNITS) for (const k of [1, 2, 8, 9]) for (const m of MARKS) for (const r of RUNS) for (const t of [...TAILS, ' v', '\\"v\\"']) {
      values.push(chain(u, k, m, r, t, u.length * k + 24), `"${u.repeat(k).slice(0, -1)}"${m}${r.repeat(8)}${t}`);
    }
    const TOK = ['Proxy-Authorization', 'authorization', 'password', '-', '->', '=>', '>', '=', ':', ' ', '\u00ad', '\ufeff', '"', "'", '\\', '\\"', 'x', '1', '_', '.', '\u{1d41a}', '\ud800', '\udc00', '-->', '[REDACTED]', ',', '&', 'r'];
    for (let i = 0; i < 1500; i++) values.push(Array.from({ length: 1 + rnd(16) }, () => TOK[rnd(TOK.length)]).join(''));
    // Every 31st UTF-16 unit, surrogates included, in three templates (the evidence run takes every unit).
    for (const tpl of ['ab#=>v', '"a#"=>v', 'a-#>v']) for (let c = 0; c < 0x10000; c += 31) values.push(tpl.replace('#', String.fromCharCode(c)));
    let checks = 0;
    const bad: string[] = [];
    for (const v of values) {
      const plain = new RegExp(PAIR);
      // The regex's answer from each start (computed once; the orders below only change how pairNext is driven).
      const want = Array.from({ length: v.length + 1 }, (_, from) => {
        plain.lastIndex = from;
        const a = plain.exec(v);
        return [a, plain.lastIndex] as const;
      });
      const up = Array.from({ length: v.length + 1 }, (_, i) => i);
      const shuffled = [...up];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = rnd(i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
      }
      for (const order of [up, [...up].reverse(), shuffled]) {
        const re = new RegExp(PAIR);
        const find = pairNext(v, re);
        for (const from of order) {
          re.lastIndex = from;
          const [a, end] = want[from]!;
          const b = find();
          checks++;
          const same = a === null ? b === null : b !== null && a.index === b.index && a.length === b.length && a.every((x, i) => x === b[i]) && end === re.lastIndex;
          if (!same && bad.length < 5) bad.push(`${JSON.stringify(v).slice(0, 80)} from ${from}`);
        }
      }
    }
    assert.deepEqual(bad, []);
    assert.ok(checks > 200_000, String(checks));
  });

  it('the recorder attribute scrub (8,192 units, QA EA-36i X3 shapes): at most 10 ms CPU each (D62 e iii; 35 ms before)', () => {
    const attr = (v: string) => scrubFreeText(v, R, 1e5, 200_000);
    const n = 8192;
    const shapes: [string, string][] = [
      ['auth-f8 => BOM', `${'authorization-'.repeat(Math.floor(n / 8 / 14)).slice(0, -1)}=>${'\ufeff'.repeat(n - n / 8)}`],
      ['PA-f8 -> BOM', `${'Proxy-Authorization-'.repeat(Math.floor(n / 8 / 20)).slice(0, -1)}->${'\ufeff'.repeat(n - n / 8)}`],
      ['auth-k8 => BOM', `${'authorization-'.repeat(8).slice(0, -1)}=>${'\ufeff'.repeat(n - 120)}`],
      ['PA-f8 -> SHY', `${'Proxy-Authorization-'.repeat(Math.floor(n / 8 / 20)).slice(0, -1)}->${' \u00ad'.repeat((n - n / 8) / 2)}`],
      ['auth-f8 => space', `${'authorization-'.repeat(Math.floor(n / 8 / 14)).slice(0, -1)}=>${' '.repeat(n - n / 8)}`],
      // Quoted starts are always tried in full (at most two reach one key end).
      ['"auth-k8" => BOM', `"${'authorization-'.repeat(8).slice(0, -1)}"=>${'\ufeff'.repeat(n - 122)}`],
      ['\\"auth-k8\\" => BOM', `\\"${'authorization-'.repeat(8).slice(0, -1)}\\"=>${'\ufeff'.repeat(n - 124)}`],
      ['("a" =>) x 600 + BOM', `${'"a"=>'.repeat(600)}${'\ufeff'.repeat(n - 3000)}`],
      ['(\'a\' "b" -) chain => BOM', `${'\'a\'"b"-'.repeat(300)}=>${'\ufeff'.repeat(n - 2402)}`],
    ];
    const slow: string[] = [];
    for (const [name, v] of shapes) {
      const ms = cpu(() => attr(v));
      if (ms > 10) slow.push(`${name}: ${ms.toFixed(2)} ms`);
    }
    assert.deepEqual(slow, []);
  });

  it('chained heads at the 1,024 cap (O1): per surface, the chain family costs at most 5x + 2 ms of the same runs without the chain (up to 37x before)', () => {
    const surfaces: Record<string, (s: string) => unknown> = {
      prop: (s) => cleanProps({ plan: s }, new Set(['plan']), R),
      label: (s) => safeLabel(s, R),
      scrubText: (s) => scrubFreeText(s, R),
      route: (s) => screenKeyOf(`/a/${s}/b`, R),
      screenKey: (s) => normalizeScreenName(s, undefined, R),
      element: (s) => normalizeElementKey(`id/${s}`, R),
    };
    // Sums over a family, so that sub-millisecond values do not make the ratio noisy. The space + U+00AD run is left
    // out: most of its cost is the soft-hyphen key passes, which EA-24p does not change (route: 170 -> 112 ms a family).
    const runs = RUNS.filter((r) => !r.includes('\u00ad'));
    const fam = UNITS.slice(0, 2).flatMap((u) => [1, 8, Math.floor(128 / u.length)].flatMap((k) => MARKS.flatMap((m) => runs.flatMap((r) => TAILS.map((t) => chain(u, k, m, r, t, 1024))))));
    const base = UNITS.slice(0, 2).flatMap(() => [1, 8, 0].flatMap(() => MARKS.flatMap(() => runs.flatMap((r) => TAILS.map((t) => `hello${rep(r, 1019 - t.length)}${t}`)))));
    const slow: string[] = [];
    for (const [sn, f] of Object.entries(surfaces)) {
      const a = cpu(() => fam.forEach(f));
      const b = cpu(() => base.forEach(f));
      if (a > 5 * b + 2) slow.push(`${sn}: chains ${a.toFixed(1)} ms vs no chain ${b.toFixed(1)} ms (${fam.length} values)`);
    }
    assert.deepEqual(slow, []);
  });

  it('growth: a chain an eighth of the value (under 128 starts at both sizes) from 256 to 1,024 units costs at most 6x in total per surface (linear 4x; the per-start search was 16x)', () => {
    const surfaces: Record<string, (s: string) => unknown> = {
      attr: (s) => scrubFreeText(s, R, 1e5, 200_000),
      prop: (s) => cleanProps({ plan: s }, new Set(['plan']), R),
      label: (s) => safeLabel(s, R),
      scrubText: (s) => scrubFreeText(s, R),
      route: (s) => screenKeyOf(`/a/${s}/b`, R),
      screenKey: (s) => normalizeScreenName(s, undefined, R),
    };
    const fam = (n: number) => UNITS.flatMap((u) => MARKS.flatMap((m) => RUNS.flatMap((r) => TAILS.map((t) => chain(u, Math.max(1, Math.floor(n / 8 / u.length)), m, r, t, n)))));
    const [a, b] = [fam(256), fam(1024)];
    const out: string[] = [];
    for (const [sn, f] of Object.entries(surfaces)) {
      const small = cpu(() => a.forEach(f));
      const big = cpu(() => b.forEach(f));
      if (big > 6 * Math.max(small, 1)) out.push(`${sn}: 1,024 ${big.toFixed(1)} ms vs 256 ${small.toFixed(1)} ms (${(big / small).toFixed(1)}x)`);
    }
    assert.deepEqual(out, []);
  });
});

describe('experience: D88 b scrubbing equal content again stays linear (BLK-H)', () => {
  const R = new Redactor();
  const attr = (v: string) => scrubFreeText(v, R, 1e5, 200_000);
  const rep = (u: string, n: number) => u.repeat(Math.ceil(n / u.length)).slice(0, n);
  const cpuMs = (f: () => unknown): number => {
    const u0 = process.threadCpuUsage();
    f();
    const u = process.threadCpuUsage(u0);
    return (u.user + u.system) / 1000;
  };
  const best = (f: () => unknown) => Math.min(cpuMs(f), cpuMs(f), cpuMs(f));
  // A new string with the same content (not the same string object).
  const copy = (v: string) => [...v].join('');

  it('the same value twice, two equal attributes: 8K and 16K at most 20 ms each, 199K at most 25x its 16K (as D69 a), a repeat at most 1.5x + 5 ms of the first', () => {
    const slow: string[] = [];
    const at16K = new Map<string, number>();
    for (const len of [8192, 16_384, 199_000]) for (const u of ['\u0436\u00ad', '\u00ad\u0436', '\u0436', 'a\u00ad']) {
      // Stop at the first failing size: a quadratic repeat at 199K would take minutes.
      if (slow.length) break;
      for (const h of ['password=', 'token=', 'pwd:', 'zz=']) {
        const v = h + rep(u, len - h.length);
        const twin = copy(v);
        const first = cpuMs(() => attr(v));
        const again = cpuMs(() => attr(v));
        const equal = cpuMs(() => attr(twin));
        const name = `${JSON.stringify(h + u)} ${len}: first ${first.toFixed(1)}, again ${again.toFixed(1)}, equal copy ${equal.toFixed(1)} ms`;
        assert.equal(attr(twin), attr(v), name);
        const once = Math.min(first, best(() => attr(v)));
        if (len === 16_384) at16K.set(h + u, once);
        // 199K is linear in its own 16K (12x the units; quadratic would be about 150x).
        const limit = len < 100_000 ? 20 : 25 * Math.max(at16K.get(h + u)!, 1);
        if (once > limit) slow.push(`${name} (limit ${limit.toFixed(1)})`);
        // A repeat over the bound is measured once more (a fresh copy, then the same value), against load spikes.
        if (again > 1.5 * once + 5 && cpuMs(() => attr(v)) > 1.5 * once + 5) slow.push(`${name} (same value again)`);
        if (equal > 1.5 * once + 5 && cpuMs(() => attr(copy(v))) > 1.5 * once + 5) slow.push(`${name} (equal copy)`);
      }
    }
    assert.deepEqual(slow, []);
  });
});

describe('experience: D79 a squeezed searches', () => {
  it('never fell back to the plain search on any value in this file (the drop rules are exact)', () => {
    assert.equal(squeezeFallbacks(), 0);
  });
});
