import { luhn, Redactor } from '../core/redaction.js';
import { LIMITS, type EaDevice, type Props, type PropValue, type RouteMode } from './protocol.js';

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const HEX_ID = /^(?=.*\d)[0-9a-f]{8,}$/i;
const EMAIL = /^[^@\s]+@(?=[^@\s]*$)[^@\s]+\.[^@\s]+$/;

/** Id-like attribute values (element keys): numbers, UUIDs, hashes, long tokens, emails, mixed ids like `ord_8f3a91`. */
const ID_SEGMENT = [
  /^\d+$/,
  UUID,
  HEX_ID,
  /^(?=.*\d)(?=.*[a-z])[A-Za-z0-9_-]{16,}$/i,
  /@/,
  /^[A-Za-z]{1,6}[_-](?=.*\d)[A-Za-z0-9]{4,}$/,
  /^(?=.*\d)[A-Za-z0-9]{10,}$/,
  /^[A-Za-z0-9_-]{32,}$/,
];

export const isIdLike = (segment: string): boolean => ID_SEGMENT.some((r) => r.test(segment));

// ---------------------------------------------------------------------------
// Shared privacy and screen-key rules (D40, D44, D45, D46). The backend
// (`bug_capsule_backend/src/experience/privacy.ts`) is the canonical
// normalizer; this is the same contract applied on the device so that secrets
// never leave the browser and the backend stores exactly what it would store
// for the raw value. Vectors: `test/fixtures/experience/privacy-vectors.json`.

/** The device Redactor as Experience uses it: its rules, and the app's `extraKeys` for the pair rule (D54). */
type Scrub = Pick<Redactor, 'scrubText'> & { readonly extraKeys?: readonly string[] };
let plain: Redactor | undefined;
const base = (): Redactor => (plain ??= new Redactor());
const REDACTED = '[REDACTED]';

/** Whitespace, including no-break, thin and ideographic spaces and zero-width separators. */
const SPACES = /[\s\u00a0\u1680\u180e\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]+/gu;

/** Every run of (Unicode) whitespace becomes one ASCII space; trimmed. */
export const collapseSpaces = (value: string): string => value.replace(SPACES, ' ').trim();

/** Percent-decodes every valid UTF-8 sequence; invalid ones stay as sent; `%2F` (or what `keep` matches) stays encoded. */
export function percentDecode(value: string, keep = /%2f/gi): string {
  if (!value.includes('%')) return value;
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run.replace(keep, (e) => `%25${e.slice(1).toUpperCase()}`));
    } catch {
      return run;
    }
  });
}

/** Leading or trailing (Unicode) whitespace (backend `EDGE_SPACES`). */
const EDGE_SPACES = new RegExp(`^${SPACES.source}|${SPACES.source}$`, 'gu');


const ND = /\p{Nd}/u;
/**
 * Card numbers in any spelling (D44): digit groups joined by 1-3 characters
 * that are not letters or digits (any space, tab, dot, `+`, `/`, dashes);
 * consecutive whole groups with 13-19 digits passing Luhn. Any Unicode
 * decimal digit counts as its ASCII value (D49). [start, end) spans.
 */
export function cardSpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  // An HTML or JS whitespace escape (`&nbsp;` `&#32;` `\u0020` …) is one separator character; its digits are no group (D58 g).
  const esc = String.raw`&nbsp;|&#32;|&#160;|&#[xX]20;|&#[xX][aA]0;|\\u0020|\\u00[aA]0|\\[xX]20`;
  for (const m of text.matchAll(new RegExp(String.raw`\p{Nd}+(?:(?:${esc}|[^\p{L}\p{N}]){1,3}\p{Nd}+)*`, 'gu'))) {
    // Even before stripping separators, fewer than 13 UTF-16 units cannot make a card.
    if (m[0].length < 13) continue;
    // A change of digit script is a group boundary (D56 a): `456٤١١١ ١١١١ …` holds the card `٤١١١ ١١١١ …`.
    // Keep offsets packed. A long separated number can have 100K groups.
    const starts: number[] = [], ends: number[] = [], groups: string[] = [];
    let index = -1;
    for (const g of m[0].matchAll(new RegExp(esc + String.raw`|\p{Nd}+`, 'gu'))) {
      if (!/^\p{Nd}/u.test(g[0])) continue;
      let zero = -1, at = m.index! + g.index!;
      for (const digit of g[0]) {
        const cp = digit.codePointAt(0)!;
        let d = cp - 48;
        if (cp > 57) {
          let start = cp;
          while (ND.test(String.fromCodePoint(start - 1))) start--;
          d = (cp - start) % 10;
        }
        if (cp - d !== zero) {
          starts[++index] = at;
          groups[index] = '';
        }
        zero = cp - d;
        ends[index] = at += digit.length;
        groups[index] = groups[index]! + d;
      }
    }
    for (let i = 0; i < groups.length; i++) {
      let digits = '';
      for (let j = i; j < groups.length; j++) {
        digits += groups[j]!;
        if (digits.length > 19) break;
        if (digits.length >= 13 && luhn(digits)) {
          spans.push([starts[i]!, ends[j]!]);
          i = j;
          break;
        }
      }
    }
  }
  return spans;
}

const hasCard = (text: string): boolean => cardSpans(text).length > 0;

function replaceSpans(text: string, spans: [number, number][], by: string): string {
  let out = '';
  let at = 0;
  for (const [a, b] of spans) {
    out += text.slice(at, a) + by;
    at = b;
  }
  return out + text.slice(at);
}

/**
 * D51, D56 b: a secret name (backend `isSecretName`): the whole name or its last `-`/`_`/`.` part, after dropping
 * `_ - .`, contains password, token, secret… or is pin, otp, cvv…; or (as typed) is pwd, pass, code, auth, session,
 * sid, card, refresh, access, sig or key; or contains csrf, xsrf or signature.
 */
export const isSecretName = (name: string): boolean =>
  [name, name.split(/[-_.]/).filter(Boolean).pop() ?? ''].some((n) => {
    const k = n.toLowerCase().replace(/[\s_.-]/g, '');
    return (
      (!!k && (/password|passwd|token|secret|apikey|authorization|cookie|cardnumber|creditcard|privatekey|sessionid|credential|accesskey|clientsecret/.test(k) || /^(?:pin|pan|otp|ssn|cvv|cvc|passcode|iban|jwt)$/.test(k))) ||
      /^(?:pwd|pass|code|auth|session|sid|card|refresh|access|sig|key)$/i.test(n) ||
      /csrf|xsrf|signature/i.test(n)
    );
  });

/** An encoded `=` or `:` (`&#61;` `&#x3d;` `&equals;` `\u003d` `\x3d` `&#58;` `&#x3a;` `&colon;` `\u003a`) is a mark (D58 c). */
const ENCODED_MARK = String.raw`&#(?:61|[xX]3[dDaA]|58);|&(?:equals|colon);|\\u003[dDaA]|\\[xX]3[dD]`;

/** Auth scheme words (D57 b, any casing). */
const SCHEME_WORD = /^(?:bearer|basic|token|digest|apikey|negotiate|ntlm|dpop|hawk)$/i;

/**
 * D57 (backend `redactSecretPairs`): a secret by position, not by spelling. A name (letters, digits, `_ . -`, NFKC;
 * soft hyphens ignored), optional `[…]` index groups, then a separator run of 1-6 characters without letters or digits
 * that holds a mark (`:` `=` `：` `＝` `->` `=>`): when the name or an index group is a secret name, what follows the
 * last mark is the value. Keys: the rest of the segment (up to `/` or `>` in element keys). Text: a quoted string, or
 * the next token (with the next one after an Authorization name or a scheme word). A bare name is kept (D45); a value
 * that is only markers is kept; in keys a semantic prefix before a tight `:` is not a secret name (`key:checkout`).
 */
// D68 b (backend `PAIR_NAME`): a name never ends on a soft hyphen (U+00AD) unless `[` follows, and a name of soft
// hyphens only is not matched; trailing soft hyphens fall to the separator run's `\p{Cf}*`. The leading lookahead only
// fails fast inside a long soft-hyphen run. With `nameLength` and `shyOnlySkip` below the output is unchanged; the
// old name class retried every length inside a run (1,022 units: seconds).
export const PAIR_HEAD = String.raw`((?=\u00ad{0,64}[\p{L}\p{N}_.\-[])[\p{L}\p{N}_.\-\u00ad]{1,64}(?:(?<!\u00ad)|(?=\[)))((?:\[(?!REDACTED\])[^\][\s=:：＝]{0,64}\])*)((?:\p{Cf}*(?:->|=>|${ENCODED_MARK}|(?!:redacted|:id\b)[^\p{L}\p{N}\p{Cf}/>\n[\]])){1,6}\p{Cf}*)`;
const SHY = '\u00ad';
/** PAIR_HEAD's separator run, sticky (D68 b). */
const RUN_AT = new RegExp(String.raw`(?:\p{Cf}*(?:->|=>|${ENCODED_MARK}|(?!:redacted|:id\b)[^\p{L}\p{N}\p{Cf}/>\n[\]])){1,6}\p{Cf}*`, 'uy');
/** The length of the soft-hyphen run at `at`. */
const shyLen = (t: string, at: number): number => ((SHY_RUN.lastIndex = at), SHY_RUN.exec(t)![0].length);
const SHY_RUN = /\u00ad*/y;
const CF_RUN = /\p{Cf}*/uy;
const MARK = new RegExp(String.raw`=>|->|${ENCODED_MARK}|[:=：＝]`, 'g');
/** The end of the last mark in a separator run, or -1. */
const markEnd = (run: string): number => {
  let end = -1;
  // The failed final global match resets lastIndex. No callbacks run inside this loop.
  while (MARK.test(run)) end = MARK.lastIndex;
  return end;
};
/** A text value character (D58 a): a default-ignorable never ends a value. */
const VALUE_CHAR = /\p{Cf}|[^\s,;&)\]}"']/u;
/**
 * D60, D62 h: the length (1 or 2 UTF-16 units) of the boundary character at `i` (`/ = : > ; | + # ?`, tab, or any
 * `\p{Cf}` code point, astral ones included), or 0.
 */
const boundaryAt = (s: string, i: number): number => {
  const ch = s.codePointAt(i)! > 0xffff ? s.slice(i, i + 2) : s[i]!;
  return /^(?:[/=:>;|+#?\t]|\p{Cf})$/u.test(ch) ? ch.length : 0;
};
type At = (s: string, i: number, from: number) => number | boolean;
/**
 * D60 (backend `valueToken`, `scanValue`, `pairBoundary`): scan `s` from `i` while `ch` holds; at each run of `run`
 * characters (by code point), stop at the run's start when `pair` says a secret pair starts right after it. [end, cut].
 */
const cutAt = (s: string, ch: At, run: At, pair: At, i = 0): [number, boolean] => {
  while (i < s.length && ch(s, i, i)) {
    if (!run(s, i, i)) {
      i++;
      continue;
    }
    let j = i;
    for (let w; j < s.length && (w = run(s, j, i) as number); ) j += w;
    if (pair(s, j, i)) return [i, true];
    i = j;
  }
  return [i, false];
};
/** D62 a: a token that is, or ends in, an auth scheme word after a non-alphanumeric (`Bearer`, `mode=Bearer`). */
const SCHEME_END = /(?:^|[^A-Za-z0-9])(?:bearer|basic|token|digest|apikey|negotiate|ntlm|dpop|hawk)$/i;
/** D62 b': up to 3 punctuation characters, or up to 2 and an r/u/b/f string prefix letter, right before a quote. */
const QUOTE_PREFIX = /^(?:[^\w\s"'\\,;&]{1,3}|[^\w\s"'\\,;&]{0,2}[rubfRUBF])(?=\\?["'])/u;

/**
 * D79 a (backend EA-10u `squeeze`, `segmentDrops`, `shyRunShrinks`, `pairNext`, `pairDeadAt`; QA EA-36d BLK-G): a
 * PAIR_HEAD name is at most 64 code points of `[\p{L}\p{N}_.\-\u00ad]` and is followed by `[`, a default-ignorable or
 * a separator, none of them a letter, digit or U+00AD. In a "segment" (a maximal run of letters, digits and U+00AD,
 * `t` where its trailing U+00AD run starts) a start more than 64 code points before `t`, or in that run with more than
 * 64 of them left, never matches, yet the search tried each one (`zz=` + 8K of `ж`: 33-37 ms). The search runs on a
 * copy without those starts that keeps what any match can see (9 units after the first letter or digit, the last 65
 * code points before `t`, the last 66 U+00AD of a leading or trailing run; a U+00AD run that no start, name or index
 * group can use becomes one), then takes the match from the original text at the same start (sticky), so the groups
 * and the output are unchanged. The drop rules and numbers are the backend's; for size, rules (i), (ii) and (iv) run
 * in the U+00AD pass, `pairDeadAt` is a lookup in the drops (a dropped start cannot match), and LONG_RUN_HINT is left
 * out (see `squeeze`). The outputs are byte-identical to the backend's (EA-11r equality runs, fallback count 0).
 */
export type Sq = [copy: string, pieces: number[][]];
let fallbacks = 0;
/** Tests only: times a squeezed search fell back to the plain one (never, if the drop rules are exact). */
export const squeezeFallbacks = (): number => fallbacks;
/** True when `i` falls inside a surrogate pair. */
const splits = (t: string, i: number): boolean => (t.charCodeAt(i) & 0xfc00) === 0xdc00 && (t.charCodeAt(i - 1) & 0xfc00) === 0xd800;
/** `t` without the ranges `d`; kept pieces as [original start, copy start, length]. */
export const squeezeOut = (t: string, d: number[][]): Sq | null => {
  if (!d.length) return null;
  const k: number[][] = [];
  let c = '';
  let from = 0;
  for (const [x, y] of [...d.sort((p, q) => p[0]! - q[0]!), [t.length, t.length]]) {
    if (x! > from) k.push([from, c.length, x! - from]), (c += t.slice(from, x));
    from = y!;
  }
  return [c, k];
};
/** The last piece whose field `f` (0 original, 1 copy start) is at most `v`. */
export const piece = (k: number[][], v: number, f: number): number => {
  let lo = 0;
  for (let hi = k.length - 1; lo < hi; ) {
    const mid = (lo + hi + 1) >> 1;
    k[mid]![f]! <= v ? (lo = mid) : (hi = mid - 1);
  }
  return lo;
};
/**
 * `re`'s next match in `t` from `re.lastIndex` (`re.lastIndex` is then its end), searched on the copy `mk` makes
 * (once). The match itself is taken from `t` at the same start (sticky), so its groups and end are the ones the plain
 * search finds; if that fails (never, when the drops are exact) the plain search runs and is counted. No drop starts
 * or ends inside a surrogate pair, so a search from inside one starts where the plain search starts, on any engine
 * (the backend steps back one unit there, which is what V8's /u search does anyway).
 */
export const searcher = (t: string, re: RegExp, mk: () => Sq | null) => {
  const re2 = new RegExp(re);
  const at = new RegExp(re.source, 'uy');
  let sq: Sq | null | undefined;
  return (): RegExpExecArray | null => {
    if (sq === undefined) sq = mk();
    if (sq) {
      const [c, k] = sq;
      const pos = re.lastIndex;
      let p = piece(k, pos, 0);
      if (pos >= k[p]![0]! + k[p]![2]!) p++;
      if (p >= k.length) return null;
      re2.lastIndex = k[p]![1]! + Math.max(0, pos - k[p]![0]!);
      const m = re2.exec(c);
      if (!m) return null;
      p = piece(k, m.index, 1);
      at.lastIndex = k[p]![0]! + m.index - k[p]![1]!;
      const r = at.exec(t);
      if (r) return (re.lastIndex = at.lastIndex), r;
      fallbacks++;
    }
    return re.exec(t);
  };
};
/** May the U+00AD run [s, e) become one U+00AD (no start, name or index group can use it)? */
const shrinks = (t: string, s: number, e: number): boolean =>
  !/^[\p{L}\p{N}_.\-[]/u.test(t.slice(e, e + 2)) && (e >= t.length || !s || /[\s=:：＝]/.test(t[e]!) || /[\]\s=:：＝]/.test(t[s - 1]!));
export const squeeze = (t: string): Sq | null => {
  const d: number[][] = [];
  // Rule (iii) of each segment: drop [x, y), x 9 units after its first letter or digit (`lead`), y 65 code points
  // before its trailing U+00AD run (`e`). (A segment of U+00AD only gets none: then x = y = its start.)
  // (The backend first tests LONG_RUN_HINT, a cheap necessary condition; left out here for size: the segment search
  // costs about 1 ms per 199K units of ASCII text and 11-12 ms of Cyrillic or Han prose, CPU.)
  for (const m of t.matchAll(/(?<![\p{L}\p{N}\u00ad])[\p{L}\p{N}\u00ad]{66,}/gu)) {
    const b = m.index! + m[0].length;
    let lead = m.index!;
    while (lead < b && t[lead] === SHY) lead++;
    let e = b;
    while (t[e - 1] === SHY) e--;
    let x = Math.min(lead + 9, e);
    x += +splits(t, x);
    let y = e;
    // (`lead` starts a code point: a pair never straddles it.)
    for (let n = 0; n < 65 && y > lead; n++) y -= splits(t, y - 1) ? 2 : 1;
    if (y > x) d.push([x, y]);
  }
  // Each U+00AD run: one U+00AD when it shrinks; else, over 66 units and at a segment's start or end (rules i, ii and
  // iv: a segment of U+00AD only, a leading run, a trailing run), its last 66.
  // The lookbehind tests Unicode categories at every position even without a run.
  if (t.includes(SHY + SHY)) for (const m of t.matchAll(/(?<=([\p{L}\p{N}])?)\u00ad{2,}(?=([\p{L}\p{N}])?)/gu)) {
    const s = m.index!;
    const e = s + m[0].length;
    if (shrinks(t, s, e)) d.push([s + 1, e]);
    else if (e - s > 66 && !(m[1] && m[2])) d.push([s, e - 66]);
  }
  return squeezeOut(t, d);
};
function redactSecretPairs(text: string, marker: string, mode: 'text' | 'segment' | 'element' = 'text', extra?: (name: string) => boolean): string {
  if (!/[=:：＝>&\\]/.test(text)) return text;
  // PAIR_HEAD requires this lookahead after any leading soft hyphens, even for custom keys.
  if (!/[\p{L}\p{N}_.\-[]/u.test(text)) return text;
  const re = new RegExp(PAIR_HEAD, 'gu');
  const at = new RegExp(PAIR_HEAD, 'uy');
  let sq: Sq | null = null;
  const find = searcher(text, re, () => (sq = text.length > 66 ? squeeze(text) : null));
  let off = 0;
  // D58 h: digits glued to the end of a name (`pin1234`, `password2`, `otp_1`, `token-３`) do not hide it.
  const secret = (n: string) => ((c) => isSecretName(c) || !!extra?.(c))(n.normalize('NFKC').replace(/\u00ad/g, '').replace(/[-_]?\p{Nd}+$/u, ''));
  const head = (name: string, index: string) => secret(name) || (index.match(/[^[\]]+/g) ?? []).some(secret);
  // D60: a secret name and a separator run holding a mark start exactly at `i` (a bounded sticky match).
  // `s` is the text from `off` on. D79 a (backend `pairDeadAt`): a start the squeeze dropped cannot match (every drop
  // rule only drops such starts, and a match at a start reads only the text after it).
  const pairAt = (s: string, i: number) => {
    const k = sq?.[1];
    const q = k ? piece(k, off + i, 0) : 0;
    if (k && !(off + i >= k[q]![0]! && off + i < k[q]![0]! + k[q]![2]!)) return false;
    at.lastIndex = i;
    const m = at.exec(s);
    return !!m && markEnd(m[3]!) >= 0 && head(m[1]!, m[2]!);
  };
  // D60: the unquoted value token, never past a boundary run that a secret pair follows (`x/token="v"` → `x`).
  const valueToken = (s: string, from = 0): [string, boolean] => {
    const [i, cut] = cutAt(s, (t, k) => VALUE_CHAR.test(t[k]!), (t, k) => (VALUE_CHAR.test(t[k]!) ? boundaryAt(t, k) : 0), pairAt, from);
    return [s.slice(from, i), cut];
  };
  let out = '';
  let last = 0;
  // D68 b: a forward-only cursor on the next soft hyphen keeps the soft-hyphen-only skips linear.
  let shy = text.indexOf(SHY);
  // D68 b, D69 a (backend `ShyRun`, `shyRunAt`, `shyOnlySkip`): the pre-D68 name also matched soft hyphens only (never a
  // secret) and the scan resumed after it, when a separator run follows the first min(64, rest of run) soft hyphens at
  // `shy`: after that run's last mark, or one past those soft hyphens. The separator run is the same from every start
  // in one soft-hyphen run (its `\p{Cf}*` takes the rest), so each run is measured once: `r` = [end, absolute
  // mark end, 0 with no mark, or -1 with no separator run, end of the Cf block] (its start is not kept: see
  // below).
  let r: number[] = [];
  // D69 a: the first match at or after the last search (null: none to the end) stays the first match from any later
  // scan position up to its index, so soft-hyphen skips do not search the rest of the value again (linear). A used
  // match is never reused: the scan always resumes after its index.
  let m: RegExpExecArray | null | undefined;
  for (;;) {
    const from = re.lastIndex;
    // D79 a: searched on the squeezed text.
    if (m !== null && !(m?.index! >= from)) m = find();
    const stop = m ? m.index : text.length;
    if (shy >= 0 && shy < from) shy = text.indexOf(SHY, from);
    let skip = -1;
    for (; shy >= 0 && shy < stop; shy = text.indexOf(SHY, r[0])) {
      // `shy` only moves forward, so a run that ends after it starts at or before it.
      if (!(shy < r[0]!)) {
        const end = shy + shyLen(text, shy);
        // D73 d (backend `ShyRun.cfFrom/cfEnd`): no mark starts with a `\p{Cf}` unit, so the separator run from any point
        // of the default-ignorable block it was matched from is the same match (same absolute end and last mark): a
        // later run ending inside that block reuses it (`zz=` + (U+00AD U+FEFF)×n matched the block once per run). A
        // later run always ends after the block's start (`shy` only moves forward), so only its end is kept.
        if (end <= r[2]!) r[0] = end;
        else {
          RUN_AT.lastIndex = CF_RUN.lastIndex = end;
          const run = RUN_AT.exec(text);
          const mark = run ? markEnd(run[0]) : -1;
          r = [end, run ? (mark >= 0 ? end + mark : 0) : -1, end + CF_RUN.exec(text)![0].length];
        }
      }
      if (r[1]! >= 0) {
        skip = r[1] || Math.min(shy + 64, r[0]!) + 1;
        break;
      }
    }
    if (skip >= 0) {
      re.lastIndex = skip;
      continue;
    }
    if (!m) break;
    const [, name, index, run] = m as unknown as string[];
    const end = markEnd(run!);
    // Without a mark the scan resumes after the old name length: the name plus the soft hyphens leading the run (≤ 64).
    re.lastIndex = m.index + index!.length + (end >= 0 ? name!.length + end : (index ? name!.length : Math.min(64, name!.length + shyLen(run!, 0))) + 1);
    if (end < 0 || (mode !== 'text' && run === ':' && !index && /^(?:testid|bc|action|key|id|type|role)$/.test(name!))) continue;
    if (!head(name!, index!)) continue;
    const start = m.index + name!.length + index!.length + end;
    const rest = text.slice(start);
    let len: number;
    let lead = '';
    let trail = '';
    if (mode !== 'text') {
      // `password:/x` (D58 b): a value that starts at a `/` is the next segment; the `/` stays.
      if (mode === 'element') lead = /^(?:(?!\n)[\s\p{Cf}])*\//u.exec(rest)?.[0] ?? '';
      // A `>` that is part of a `=>` or `->` mark does not end an element-key value (D60).
      len = lead.length + rest.slice(lead.length).search(mode === 'element' ? /\/|(?<![=-])>|$/ : /$/);
    } else {
      // Spaces and default-ignorables are never the value (D58 a); D62 b': punctuation or a string prefix before the
      // opening quote stays (`password=("x")`, `password=r"x"`); an escaped quote's backslash stays around the marker.
      lead = /^(?:(?!\n)[\s\p{Cf}])*/u.exec(rest)![0];
      lead += QUOTE_PREFIX.exec(rest.slice(lead.length))?.[0] ?? '';
      lead += /^\\(?=["'])/.exec(rest.slice(lead.length))?.[0] ?? '';
      const q = rest[lead.length];
      const after = rest.slice(lead.length);
      const close = q === '"' || q === "'" ? after.indexOf(q, 1) : -1;
      if (close > 0) {
        len = lead.length + close + 1;
        trail = (close > 1 && after[close - 1] === '\\' ? '\\' : '') + q;
        lead += q;
      } else {
        // An unclosed quote opens a plain value: it stays, and the value is the next token.
        if (q === '"' || q === "'") lead += q;
        const tail = rest.slice(lead.length);
        off = start + lead.length;
        // D60: the value stops before the next secret pair inside it; that pair is scanned on its own.
        const [word, cut] = tail.startsWith(REDACTED) ? [REDACTED, false] : valueToken(tail);
        // After a scheme word or an Authorization name the next token goes too, with the same stop, chaining while the
        // token taken ends in a scheme word (D62 a: `Authorization=x mode=Bearer t`); after an Authorization name the
        // first next token is never a secret pair itself (`Authorization=x token=Bearer y`).
        let n = word.length;
        let cut2 = false;
        for (let taken = word, first = true; !cut && !cut2 && taken !== REDACTED; first = false) {
          const scheme = SCHEME_END.test(taken);
          if (!scheme && !(first && /authorization/i.test(name!))) break;
          const sp = /[^\S\n]+/y;
          sp.lastIndex = n;
          const gap = sp.exec(tail);
          if (!gap || (!scheme && pairAt(tail, n + gap[0].length))) break;
          const [next, c] = valueToken(tail, n + gap[0].length);
          if (!next) break;
          n += gap[0].length + next.length;
          cut2 = c;
          taken = next;
        }
        // D60, fail closed: a value that ends in a mark right before a closed quote takes the quoted string too, unless
        // that string is a secret name keying the next pair, or the quote follows a mark (it opens the next value).
        const q2 = !cut && !cut2 && word !== REDACTED && new RegExp(String.raw`(?:=>|->|${ENCODED_MARK}|[:=：＝])\p{Cf}*$`, 'u').test(tail.slice(0, n)) ? /^(?:(?!\n)[\s\p{Cf}])*(\\?)(["'])/u.exec(tail.slice(n)) : null;
        const shut = q2 ? tail.indexOf(q2[1]! + q2[2]!, n + q2[0].length) : -1;
        const close = shut + (q2?.[1]!.length ?? 0) + 1;
        if (q2 && shut > 0 && !/[:=>：＝][\s\p{Cf}]*$/u.test(tail.slice(Math.max(0, shut - 32), shut)) && !(/^[\s\p{Cf}]*(?:=>|->|[:=：＝])/u.test(tail.slice(close, close + 32)) && head(tail.slice(n + q2[0].length, shut), ''))) n = close;
        len = lead.length + n;
      }
    }
    if (/^[^\p{L}\p{N}]*(?:(?::redacted|REDACTED)[^\p{L}\p{N}]*)*$/u.test(rest.slice(lead.length, len - trail.length))) continue;
    out += text.slice(last, start) + lead + marker + trail;
    last = re.lastIndex = start + len;
  }
  return out + text.slice(last);
}

/** A token-shaped value after a scheme (D53 e): 8+ characters with a digit, `+ / = _ -`, a lower-then-upper pair, or 20+. */
const tokenShaped = (v: string): boolean => v.length >= 8 && (/[\d+/=_-]|[a-z][A-Z]/.test(v) || v.length >= 20);

/**
 * Backend `redactKeySchemes` (D57 b, c): in a key, an Authorization name in any code spelling takes the rest of the
 * segment (with no separator only before a known scheme word), and a scheme word before a token-shaped value.
 */
const redactKeySchemes = (key: string): string =>
  key
    .replace(/\b((?:proxy-)?authorization(?:["'\\\]]*(?!["'\\\]])[^\S\n]*(?:(?:[:=,](?!redacted)|=>|->)[^\S\n]*)?["'\\[]*|["'\\\]]*))(?![^A-Za-z0-9/>]*:redacted)([^/>]+)/gi, (m, head: string, v: string) =>
      !/[:=,>]/.test(head) && !/^(?:bearer|basic|token|digest|apikey|negotiate|ntlm|dpop|hawk)\b/i.test(v) ? m : `${head}:redacted`,
    )
    .replace(/\b(bearer|basic|token|digest|apikey)([^\S\n]+)([A-Za-z0-9._~+=-]{8,})/gi, (m, w: string, sp: string, v: string) => (tokenShaped(v) ? `${w}${sp}:redacted` : m));

/**
 * Backend `Redactor.text` pairs (`src/agents/redaction.ts` `redactPairs`): `key=value`, `key: value`, `key := value`,
 * `key => value` and `"key": "value"` with a sensitive key, in one linear pass. A key that is not sensitive resumes the
 * scan at its value; a value that is already a marker (also after the pair's own extra `=`) is left as is.
 */
function textPairs(s: string): string {
  const re = /((?:\\?["'])?)([A-Za-z0-9_.-]{1,128})\1([\s\p{Cf}]*(?:-\p{Cf}*>|[:=](?:\p{Cf}*[=>])*)[\s\p{Cf}]*)((?:[^\w\s\p{Cf}"'\\,;&]{1,3}|[^\w\s\p{Cf}"'\\,;&]{0,2}[rubfRUBF])(?=\\?["']))?((?:\\?["'])?)(?=[^\s\p{Cf}"'&,;}=>])/gu;
  if (!/[:=>]/.test(s) || !TEXT_KEY.test(s)) return s;
  // EA-24p (D157 b): `pairNext` skips the starts that cannot match (it replaces the D79 a FREE squeeze here).
  const exec = pairNext(s, re);
  let out = '';
  let last = 0;
  for (let m; (m = exec()); ) {
    if (!TEXT_KEY.test(m[2]!.replace(/[-_]?\p{Nd}+$/u, ''))) continue;
    const pre = m[4] ?? '';
    const q2 = m[5]!;
    let end = re.lastIndex;
    // D60: a value that is exactly a marker is that marker; an unquoted value stops before a sensitive pair inside it.
    const mk = [REDACTED, ':redacted'].find((k) => s.startsWith(k, end));
    const after = mk ? s[end + mk.length] : undefined;
    if (!q2 && mk && (after === undefined || !TEXT_CHAR.test(after) || boundaryAt(s, end + mk.length) > 0)) {
      re.lastIndex = end + mk.length;
      continue;
    }
    const v0 = end;
    // At the very start of a value a run of only `: = >` belongs to the separator (`access_token::x`, D62 a).
    const scan = (from: number, first: boolean) =>
      cutAt(s, (t, k) => TEXT_CHAR.test(t[k]!) && !(q2.length > 1 && t.startsWith(q2, k)), q2 ? () => 0 : boundaryAt, (t, j, i) => keyAt(t, j) && !(first && i === from && /^[:=>]+$/.test(t.slice(i, j))), from);
    let cut: boolean;
    [end, cut] = scan(end, true);
    // D62 a: a value that is, or ends in, a scheme word takes the next token too, while the token taken ends in one.
    if (!q2) {
      for (let from = v0; !cut && end > from && SCHEME_END.test(s.slice(Math.max(from, end - 16), end)); ) {
        const sp = /[^\S\n]+/y;
        sp.lastIndex = end;
        const gap = sp.exec(s);
        if (!gap) break;
        const [e2, c2] = scan(end + gap[0].length, false);
        if (e2 === end + gap[0].length) break;
        from = end + gap[0].length;
        end = e2;
        cut = c2;
      }
      // D62 a, fail closed: a value that is itself a sensitive key before a spaced mark takes that mark and its value.
      if (!cut && end > v0 && TEXT_KEY.test(s.slice(v0, end))) {
        const nv = /[\s\p{Cf}]{1,16}(?:-\p{Cf}*>|[:=](?:\p{Cf}*[=>])*)[\s\p{Cf}]{0,16}(?:(?:[^\w\s\p{Cf}"'\\,;&]{1,3}|[^\w\s\p{Cf}"'\\,;&]{0,2}[rubfRUBF])?(?:"[^"\n]{0,256}"|'[^'\n]{0,256}')|[^\s"'&,;}]{1,256})/uy;
        nv.lastIndex = end;
        end += nv.exec(s)?.[0].length ?? 0;
      }
    }
    if (end === re.lastIndex && !q2) continue;
    // D60, fail closed: a value ending in a mark right before a closed quote takes the quoted string too.
    if (!q2 && /[:=>]\p{Cf}*$/u.test(s.slice(re.lastIndex, end))) {
      const q = /^[\s\p{Cf}]*(\\?)(["'])/u.exec(s.slice(end, end + 64));
      const shut = q ? s.indexOf(q[1]! + q[2]!, end + q[0].length) : -1;
      const close = shut + (q?.[1]!.length ?? 0) + 1;
      if (q && shut > 0 && !/[:=>：＝][\s\p{Cf}]*$/u.test(s.slice(Math.max(0, shut - 32), shut)) && !tailIsKey(s.slice(end, close), s.slice(close, close + 32))) end = close;
    }
    if (/^[^\p{L}\p{N}]*(?:(?:\[REDACTED\]|:redacted)[^\p{L}\p{N}]*)+$/u.test(s.slice(re.lastIndex, end))) re.lastIndex = end;
    else {
      const close = q2 && s.startsWith(q2, end) ? q2 : '';
      out += s.slice(last, m.index) + m[1] + m[2] + m[1] + m[3] + pre + q2 + REDACTED + close;
      last = re.lastIndex = end + close.length;
    }
  }
  return out + s.slice(last);
}

/**
 * EA-24p (D157 b, as Android EA-20p `PairStarts`): `re`'s (PAIR's) next match in `s` from `re.lastIndex` (then its end),
 * trying the full pattern only at starts that can match. An unquoted start is a key character; its key, in a run of key
 * characters ending at `e`, can end only at `e`, or at `e - 1` when that is the `-` of `->` (any other end is followed
 * by a key character, and no mark starts with one). Group 1 and `\1` are then empty, so whether the rest matches depends
 * only on where the key ends: that is tried once per end (`dead`), not once per start (`authorization-` x 8 + `=>` + an
 * 8K run of U+FEFF tried 128 starts, each over the whole run: 35 ms). A quote or a backslash is always tried: a quoted
 * key must close right before the rest, so at most two quoted starts reach any one end.
 */
export const pairNext = (s: string, re: RegExp) => {
  const at = new RegExp(re.source, 'uy');
  const rest = new RegExp(re.source.slice(re.source.indexOf('\\1') + 2), 'uy');
  const dead: boolean[] = [];
  // The key ends at `q` and is `n` long (1-128): can the rest match there?
  const ok = (q: number, n: number) => n > 0 && n < 129 && !(dead[q] ??= ((rest.lastIndex = q), !rest.test(s)));
  const start = /[\w."'\\-]/g;
  let r0 = 0;
  let e = 0;
  return (): RegExpExecArray | null => {
    start.lastIndex = re.lastIndex;
    while (start.test(s)) {
      const p = start.lastIndex - 1;
      // `e`: the end of the key-character run from `p` (kept while `p` stays in the run `[r0, e)`).
      if (p < r0 || p >= e) for (r0 = e = p; /[\w.-]/.test(s[e] ?? ' '); ) e++;
      if (/["'\\]/.test(s[p]!) || ok(e, e - p) || (s[e - 1] === '-' && ok(e - 1, e - 1 - p))) {
        at.lastIndex = p;
        const m = at.exec(s);
        if (m) return (re.lastIndex = at.lastIndex), m;
      }
    }
    return null;
  };
};
/** Backend `Redactor` helpers (D60): its key list, value characters, the sticky key test and the boundary search. */
const TEXT_KEY = /password|passwd|secret|token|api[_-]?key|authorization|cookie|session[_-]?id|private[_-]?key|credential/i;
const TEXT_CHAR = /[^\s"'&,;}]/;
const PAIR_AT = /(["']?)([A-Za-z0-9_.-]{1,128})\1[\s\p{Cf}]{0,16}(?:->|[:=])/uy;
/** D62 a: the sensitive word starts the name or a word in it (`x_token`, `accessToken`), not glued text. */
const keyAt = (s: string, i: number): boolean => {
  PAIR_AT.lastIndex = i;
  const m = PAIR_AT.exec(s);
  const n = m?.[2]!.replace(/[-_]?\p{Nd}+$/u, '') ?? '';
  return !!m && (/(?:^|[_.-])(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|session[_-]?id|private[_-]?key|credential)/i.test(n) || /[a-z0-9](?:Password|Passwd|Secret|Token|Api[_-]?Key|Authorization|Cookie|Session[_-]?Id|Private[_-]?Key|Credential)/.test(n));
};
/** A quoted tail is the next pair's key (left for it) only before a separator and when its text is a sensitive name. */
const tailIsKey = (quoted: string, after: string): boolean =>
  /^[\s\p{Cf}]*(?:->|[:=])/u.test(after) && TEXT_KEY.test(quoted.replace(/^[\s\p{Cf}]*\\?["']|\\?["']$/gu, '').replace(/[-_]?\p{Nd}+$/u, ''));
/** Where a token must end because a sensitive pair starts inside it after a boundary run; else -1. */
const pairBoundary = (v: string): number => ((r) => (r[1] ? r[0] : -1))(cutAt(v, () => true, boundaryAt, keyAt));
/** D60, fail closed: a token ending in `=` takes a closed quoted string after it (not one that opens a next value). */
const NOT_OPENER = String.raw`(?<![:=>：＝][\s\p{Cf}]*)`;
const QUOTE_TAIL = String.raw`((?<==)[\s\p{Cf}]*(?:\\"[^"\n]{0,256}?${NOT_OPENER}\\"|\\'[^'\n]{0,256}?${NOT_OPENER}\\'|"[^"\n]{0,256}${NOT_OPENER}"|'[^'\n]{0,256}${NOT_OPENER}'))?`;
/** The quoted tail stays when the token was cut or the tail is a key. */
const keepTail = (b: number, tail: string | undefined, all: string, end: number): string => (b >= 0 || (tail && tailIsKey(tail, all.slice(end, end + 32))) ? (tail ?? '') : '');

/**
 * The backend `Redactor.text` rules (D57; `src/agents/redaction.ts`), applied to Experience text before the device
 * Redactor: cards first, the Authorization context in any code spelling, auth schemes in any casing before a
 * token-shaped value, JWTs, known key formats, URL user info, then sensitive pairs.
 */
function serverText(s: string): string {
  // Server rules below all require an ASCII digit or letter. The app's
  // redactor still runs on every value, including punctuation-only inputs.
  if (!/[a-z0-9]/i.test(s)) return s;
  return textPairs(
    s
      .replace(/\b\d(?:[ -]?\d){12,18}\b/g, (m) => (luhn(m) ? REDACTED : m))
      // D62 a: the scheme rule first, as at HEAD, so a scheme word inside a value never hides its token.
      .replace(new RegExp(String.raw`\b(bearer|basic|token|digest|apikey)\s+([A-Za-z0-9._~+/=-]{8,})${QUOTE_TAIL}`, 'giu'), (m, w: string, v: string, tail: string | undefined, at: number, all: string) => {
        const b = pairBoundary(v);
        return tokenShaped(b >= 0 ? v.slice(0, b) : v) ? `${w} ${REDACTED}${b >= 0 ? v.slice(b) : ''}${keepTail(b, tail, all, at + m.length)}` : m;
      })
      .replace(
        new RegExp(String.raw`\b((?:proxy-)?authorization(?:["'\\\]]*(?!["'\\\]])\s*(?:(?:[:=,]|=>|->)\s*)?["'\\[]*|["'\\\]]*))(?!REDACTED\])(?:([A-Za-z][A-Za-z0-9-]*)\s+)?(?!REDACTED\]|=|(?:bearer|basic|token|digest|apikey|(?:proxy-)?authorization)\b)([A-Za-z0-9._~+/=-]+[^\s"'&,;}]*)${QUOTE_TAIL}`, 'giu'),
        (m, head: string, scheme: string | undefined, tok: string, tail: string | undefined, at: number, all: string) => {
          // With no separator only a known scheme word counts (`Authorization was granted` stays); a scheme already
          // followed by a marker is not a token, so a second pass changes nothing.
          if ((!/[:=,>]/.test(head) && !SCHEME_WORD.test(scheme ?? '')) || (!scheme && /^\s+\[REDACTED\]/.test(all.slice(at + m.length)))) return m;
          // D60: the token stops before a sensitive pair inside it; that pair is redacted later.
          const b = pairBoundary(tok);
          return b === 0 ? m : `${head}${scheme ? `${scheme} ` : ''}${REDACTED}${b > 0 ? tok.slice(b) : ''}${keepTail(b, tail, all, at + m.length)}`;
        },
      )
      .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, REDACTED)
      .replace(
        /\b(?:bc(?:[isawpvt]|pd)_[A-Za-z0-9_-]{20,}|bcsdk\.v\d+\.[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g,
        REDACTED,
      )
      .replace(/\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${REDACTED}@`),
  );
}

/** Whitespace-free tokens that are credentials on their own. */
const STRONG_TOKENS: RegExp[] = [
  /^(?:otp|pin|cvv|cvc|code|passcode|verification|verify|2fa|mfa)[-_ =:]?\d{3,8}$/i,
  EMAIL,
  /^\+\d[\d -]{7,}$/,
  /^eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*$/,
  /^(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}$|^(?:ghp|gho|ghs|github_pat|xox[abpr]|bct|bcs|bci|AKIA)[A-Za-z0-9_-]{8,}$/,
];
const NAMED_CODE = /\b(?:otp|pin|cvv|cvc|code|passcode)\s*(?:[:=#]\s*)?\d{3,8}\b/i;
const phoneSpans = (text: string): [number, number][] =>
  [...text.matchAll(/\+\d{1,3}(?:[ .\-]{1,2}\(?\d{2,4}\)?){2,5}/g)].filter((m) => m[0].replace(/\D/g, '').length >= 9).map((m) => [m.index!, m.index! + m[0].length]);

/** Password-like (D45): one token of 8+ characters with a letter, a digit and a symbol (not `- _ . ~ / :`). */
export const isPasswordLikeToken = (token: string): boolean =>
  (token.length >= 15 || [...token].length >= 8) && /\p{L}/u.test(token) && /\p{N}/u.test(token) && /[^\p{L}\p{N}\-_.~/:]/u.test(token);

/** One whitespace-free token that is a secret by itself; a spelled password only when decorated (`Pa55word`). */
export const isSecretToken = (token: string): boolean =>
  !!token && (STRONG_TOKENS.some((re) => re.test(token)) || (/p[a@4][s5$]{2}w[o0]rd|passwd/i.test(token) && /[0-9@$]/.test(token)) || isPasswordLikeToken(token));

/**
 * A route segment or screen name that carries a secret (D40, D44, D45): a
 * card number in any spelling anywhere in it, a named one-time code, an
 * international phone number, or a token that is a secret by itself. Plain
 * words (`password`, `Reset password`, `Step 2: Payment`) are kept.
 */
export function isSecretSegment(segment: string): boolean {
  const s = collapseSpaces(segment);
  return !!s && (hasCard(s) || NAMED_CODE.test(s) || phoneSpans(s).length > 0 || s.split(' ').some(isSecretToken));
}

/**
 * Free-text rules the backend applies on top of the core redactor: emails,
 * secret-named tokens (`CANARY-SECRET-7f3a`), named one-time codes and PINs.
 */
const EXTRA_TEXT_RULES: [RegExp, RegExp][] = [
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/y, /[A-Za-z0-9._%+-]/],
  [/\b[A-Za-z0-9_-]*(?:secret|passwd|password|passcode|token|apikey|api_key|privatekey)[-_:=][A-Za-z0-9_-]{3,}\b/iy, /[A-Za-z0-9_-]/],
];
/**
 * D62 c (backend `replaceByRun`): each rule above starts with a run of `run` characters and matches from a word boundary
 * in it if and only if it matches from the first one, so it is tried once per run: linear, same matches as /g.
 */
function replaceByRun(s: string, re: RegExp, run: RegExp): string {
  let out = '';
  let last = 0;
  for (let i = 0; i < s.length; ) {
    if (!run.test(s[i]!) || (i > 0 && /\w/.test(s[i - 1]!)) === /\w/.test(s[i]!)) {
      i++;
      continue;
    }
    re.lastIndex = i;
    const m = re.exec(s);
    if (m) {
      out += s.slice(last, i) + REDACTED;
      i = last = i + m[0].length;
      continue;
    }
    while (i < s.length && run.test(s[i]!)) i++;
  }
  return out + s.slice(last);
}

/**
 * Free text (property values, labels), as the backend `scrubText`: card
 * numbers in any spelling (also percent-encoded), phone numbers, the core
 * redactor, the extra rules, then password-like and secret tokens.
 */
export function scrubFreeText(text: string, redactor: Scrub = base(), max = 1e5, cap = MAX_TEXT_UNITS): string {
  // D62 f: a value longer than the cap is replaced whole before any rule runs (bounded cost, fail closed).
  if (text.length > cap) return REDACTED;
  let cut = false;
  const once = (v: string) => {
    const full = merge(scrubOnce(v, redactor)[1]);
    cut = full.length > max;
    return cutWhole(full, max);
  };
  // A cut can leave a fragment that is a match by itself: scrubbed again until stable (D53 c); without a cut one pass is
  // already stable (D62 f'').
  let out = once(text);
  for (let i = 0, next; i < 3 && cut && out.length >= max - 10 && (next = once(out)) !== out; i++) out = next;
  return out;
}

/** D62 f: free text (props, labels, URL props) longer than this is `[REDACTED]` whole; keys are cut to it first. */
export const MAX_TEXT_UNITS = 1024;
/** `s` cut to at most `max` UTF-16 units without splitting a surrogate pair. */
const cutUnits = (s: string, max: number): string => (s.length <= max ? s : s.slice(0, /[\ud800-\udbff]/.test(s[max - 1]!) ? max - 1 : max));

/** D54: the app's `extraKeys` as pair names (whole name or its last `-_.` part; case and `_ - . space` ignored). */
function appNames(redactor: Scrub): ((name: string) => boolean) | undefined {
  const norm = (k: string) => k.toLowerCase().replace(/[\s_.-]/g, '');
  const keys = new Set((redactor.extraKeys ?? []).map(norm).filter(Boolean));
  return keys.size ? (n) => [n, n.split(/[-_.]/).filter(Boolean).pop() ?? ''].some((p) => keys.has(norm(p))) : undefined;
}

/** [the value as the rules saw it (decoded when that shows a secret), the scrubbed value]. */
function scrubOnce(text: string, redactor: Scrub): [string, string] {
  let out = text;
  // D54: a pair named by an app `extraKeys` entry (whole name or its last `-_.` part, case and `_ - .` ignored) is
  // secret too, with the same pair and value grammar (the built-in capsule pair rules are skipped in Experience mode).
  const extra = appNames(redactor);
  if (/%[0-9a-f]{2}/i.test(out)) {
    // D49: up to two decodings (`%2520` is a space encoded twice); the deeper one shows the most.
    const once = percentDecode(out);
    const twice = percentDecode(once);
    const hides = (t: string) => hasCard(t) || phoneSpans(t).length > 0 || redactSecretPairs(t, REDACTED, 'text', extra) !== t || t.split(SPACES).some((tok) => tok.split(REDACTED).some(isSecretToken));
    // A third decoding only for a pair (D58 c': `%25253D`).
    const thrice = percentDecode(twice);
    if (thrice !== twice && redactSecretPairs(thrice, REDACTED, 'text', extra) !== thrice) out = thrice;
    else if (twice !== once && hides(twice)) out = twice;
    else if (hides(once)) out = once;
  }
  const seen = out;
  out = redactSecretPairs(replaceSpans(out, cardSpans(out), REDACTED), REDACTED, 'text', extra);
  out = replaceSpans(out, phoneSpans(out), REDACTED);
  // The backend's text rules, then the device and app rules without the capsule auth-scheme and pair rules (D54, D57 e).
  out = redactor.scrubText(serverText(out), true);
  // Avoid a per-code-unit scan when a required part of the rule is absent.
  if (out.includes('@')) out = replaceByRun(out, ...EXTRA_TEXT_RULES[0]!);
  // Every key in the second rule contains e (secret, token, *key) or s (pass*).
  if (/[se]/i.test(out)) out = replaceByRun(out, ...EXTRA_TEXT_RULES[1]!);
  out = out.replace(/\b(otp|pin|cvv|cvc|code|passcode)((?:\s+(?:is|was|are))?\s*(?:[:=#]\s*)?)\d{3,8}\b/gi, `$1$2${REDACTED}`);
  // Each part of a token between markers is judged on its own; the quote closing a quoted marker stays. Tokens end at
  // whitespace and at `/` (D56 c: `…/otp-482913` is judged as `otp-482913`).
  out = out.replace(/[^\s\u00a0\u2000-\u200b\u202f\u3000/]+/gu, (tok) =>
    // The quote closing a quoted marker stays, escaped or not (`\\"[REDACTED]\\"`, D60).
    tok.split(REDACTED).map((p, i) => (!p || !isSecretToken(p) ? p : i && /^\\?["']/.test(p) ? /^\\?["']/.exec(p)![0] + REDACTED : REDACTED)).join(REDACTED),
  );
  return [seen, out];
}

/** Adjacent markers are one (`[REDACTED][REDACTED]` would read as a new value next time). */
const merge = (text: string): string => text.replace(/(?:\[REDACTED\]){2,}/g, REDACTED);

/**
 * True when the free-text rules would redact something (custom/outcome names that carry a secret are never
 * sent), as the backend counts it: decoding and merging adjacent markers are not redactions, so the rules' output is
 * compared with their (decoded) input, before the merge.
 */
export const looksSensitive = (value: string, redactor: Scrub = base()): boolean => {
  // D62 f: a value over the cap is replaced whole, which counts as a redaction.
  if (value.length > MAX_TEXT_UNITS) return true;
  const [seen, out] = scrubOnce(value, redactor);
  return out !== seen;
};

/**
 * The element label (D56 d, backend `safeLabel`): none when the rules would redact something in it, or when it already
 * holds a marker followed by more text; otherwise cut at 40 UTF-16 units without splitting a pair or a marker.
 */
export const safeLabel = (label: string, redactor: Scrub = base()): string | null =>
  label.length > MAX_TEXT_UNITS ? REDACTED : looksSensitive(label, redactor) || /(?:\[REDACTED\]|:redacted)[^\S\n]*[^\s"'\])}]/.test(label) ? null : cutWhole(label, 40);

/** Screen-key ids (backend `isIdLike`): UUID, number, hex, email, date, opaque token (long, 3+ digits, not words). */
function isKeyId(seg: string): boolean {
  if (UUID.test(seg) || /^\p{Nd}+$/u.test(seg) || HEX_ID.test(seg) || EMAIL.test(seg) || /^\d{4}-\d{2}-\d{2}/.test(seg)) return true;
  if (seg.length < 16 || !/^[A-Za-z0-9_-]+$/.test(seg) || (seg.match(/\d/g) ?? []).length < 3 || !/[A-Za-z]/.test(seg)) return false;
  return !seg.split(/[-_]/).every((p) => /^[A-Za-z]+$/.test(p) || /^\d{1,4}$/.test(p));
}

function normalizeSegment(raw: string, r: Scrub, urlShaped: boolean): string {
  // In a URL-shaped key an encoded `#` or `?` stays encoded: decoded it would read as URL syntax next time (D53 c).
  const seg = redactSecretPairs(collapseSpaces(percentDecode(raw, urlShaped ? /%2f|%23|%3f/gi : undefined).normalize('NFC')), ':redacted', 'segment');
  if (seg === '') return seg;
  if (UUID.test(seg) || /^(?=.*\d)(?=.*[a-f])[0-9a-f]{8,}$/i.test(seg)) return ':id';
  if (isSecretSegment(seg) || isSecretSegment(collapseSpaces(percentDecode(seg)))) return ':redacted';
  if (seg.startsWith(':')) return seg;
  if (isKeyId(seg)) return ':id';
  return looksSensitive(seg, r) ? ':redacted' : seg;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** URL-shaped (`/`, `#/`, `#!/` or a scheme): only then are `?` and `#` URL syntax (D46). */
export const isUrlShaped = (raw: string): boolean => SCHEME.test(raw) || /^(?:\/|#!?\/)/.test(raw);

/** The route path of a URL-shaped value: query goes; a hash router's fragment is the path; other fragments go. */
function routeOf(raw: string, mode?: RouteMode): string {
  let path = raw;
  let frag = '';
  if (SCHEME.test(raw)) {
    try {
      const u = new URL(raw);
      path = u.pathname;
      frag = u.hash.slice(1);
    } catch {
      path = raw.replace(SCHEME, '/').replace(/^\/[^/]*/, '');
    }
  }
  const hashAt = path.indexOf('#');
  if (hashAt >= 0) {
    frag = path.slice(hashAt + 1);
    path = path.slice(0, hashAt);
  }
  path = path.split('?', 1)[0]!;
  if (frag && (mode === 'hash' || (mode === undefined && /^!?\//.test(frag)))) {
    // A further `#` is an in-route anchor and goes like the query (D56 c).
    const r = frag.replace(/^!/, '').split(/[?#]/, 1)[0]!;
    return r.startsWith('/') ? r : `/${r}`;
  }
  return path;
}

/** `hash` when the location's fragment is a hash-router route (`#/…`, `#!/…`), else `path` (D46). */
export function routeModeOf(location: string): RouteMode {
  const h = location.indexOf('#');
  return h >= 0 && /^#!?\//.test(location.slice(h)) ? 'hash' : 'path';
}

/**
 * The canonical screen key (D46, backend `normalizeScreenKey`): URL-shaped
 * values keep their route path only (a hash router's fragment is the path);
 * plain screen names keep `#` and `?` as text. Each `/` segment is
 * percent-decoded, NFC, whitespace collapsed to one space (never `-`), case
 * kept; secrets become `:redacted` (D40, D44, D45), ids `:id`. ≤ 200
 * characters. A URL-shaped key keeps a decoded `#`/`?` encoded, so the
 * backend stores the same key whatever the route mode.
 */
export const normalizeScreenKey = (raw: string, routeMode?: RouteMode, redactor: Scrub = base()): string =>
  fixedPoint(cutUnits(raw, MAX_TEXT_UNITS), (k) => screenKeyOnce(k, routeMode, redactor));

/** D53 c: passes repeat until the key stops changing (at most 4; each only shortens or masks). */
function fixedPoint(raw: string, once: (k: string) => string): string {
  let key = once(raw);
  for (let i = 0, next; i < 3 && (next = once(key)) !== key; i++) key = next;
  return key;
}

function screenKeyOnce(raw: string, routeMode: RouteMode | undefined, redactor: Scrub): string {
  let s = raw.normalize('NFC').trim();
  const url = isUrlShaped(s);
  if (url) s = routeOf(s, routeMode);
  // D62 c: a run of 4+ slashes acts exactly like 4 (cards bridge at most 3 separators, the pair rule looks at the next
  // non-empty segment, `//` collapses), so it is shortened first.
  const parts = s.replace(/\/{5,}/g, '////').split('/');
  // A card number spread over segments (`4111/1111/1111/1111`) redacts every segment it touches (D44). D62 c: spans
  // come in order, so one walk over the segment offsets serves them all.
  const decoded = parts.map((p) => collapseSpaces(percentDecode(percentDecode(p)).normalize('NFC')));
  const cardSegs = new Set<number>();
  const spans = cardSpans(decoded.join('/'));
  for (let i = 0, at = 0, k = 0; i < decoded.length && k < spans.length; at += decoded[i]!.length + 1, i++) {
    while (k < spans.length && spans[k]![1] <= at) k++;
    for (let j = k; j < spans.length && spans[j]![0] < at + decoded[i]!.length; j++)
      if (spans[j]![1] > at) {
        cardSegs.add(i);
        break;
      }
  }
  const segs = parts.map((p, i) => (cardSegs.has(i) ? ':redacted' : normalizeSegment(p, redactor, url)));
  // `password:/x` (D58 b): a segment ending in a secret name and its separator run makes the next segment the value.
  // D62 c: each segment's next non-empty segment is computed once, from the right.
  const extra = appNames(redactor);
  const nextOf: number[] = [];
  for (let i = segs.length - 2, n = segs[segs.length - 1] !== '' ? segs.length - 1 : -1; i >= 0; i--) {
    nextOf[i] = n;
    if (segs[i] !== '') n = i;
  }
  segs.forEach((p, i) => {
    const next = nextOf[i] ?? -1;
    if (next >= 0 && p !== '' && redactSecretPairs(`${p}/v`, ':redacted', 'element', extra) !== `${p}/v`) segs[next] = ':redacted';
  });
  s = segs.join('/').replace(/\/{2,}/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  // A plain name that decoding made URL-shaped (`%23/x` → `#/x`) keeps that character encoded, so it stays a name (D56 c).
  if (!url && isUrlShaped(s)) s = s.replace(/^#/, '%23').replace(/^([a-z][a-z0-9+.-]*):/i, '$1%3A');
  return cutKey(s || '/', true);
}

/**
 * The last step of both key normalizers (backend `cutKey`, EA-10h): at most
 * 200 UTF-16 units, never splitting a surrogate pair, then the trailing
 * spaces (and for screen keys a trailing `/`) the cut exposes are dropped, so
 * the backend stores the key as sent.
 */
function cutKey(key: string, screen: boolean): string {
  if (key.length <= LIMITS.maxScreenKey) return key;
  // Then the exposed trailing spaces (and `/`) go. Element keys are edge-trimmed by the caller.
  const out = cutWhole(key, LIMITS.maxScreenKey).replace(screen ? /[ /]+$/ : / +$/, '');
  return out || (screen ? '/' : out);
}

/**
 * Backend `cutWhole` (D53 c): at most `max` UTF-16 units, never splitting a
 * surrogate pair or a marker: a `:redacted`, `[REDACTED]` or `:id` the cut
 * would split goes whole, so a cut never leaves `:redact` or `[REDAC`.
 */
function cutWhole(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - (text.charCodeAt(max - 1) >> 10 === 54 ? 1 : 0);
  for (const m of [':redacted', REDACTED, ':id']) for (let i = text.indexOf(m); i >= 0 && i < end; i = text.indexOf(m, i + 1)) if (i + m.length > end) end = i;
  return text.slice(0, end);
}

/** Screen key of a location (`location.href`): routeMode from its fragment. */
export const screenKeyOf = (location: string, redactor?: Scrub): string => normalizeScreenKey(location, routeModeOf(location), redactor);

/** An app-supplied screen name or route pattern: the canonical key, or null when empty. */
export const normalizeScreenName = (name: string, routeMode?: RouteMode, redactor?: Scrub): string | null =>
  collapseSpaces(name) ? normalizeScreenKey(name, routeMode, redactor) : null;

/**
 * Element-key parts (backend `normalizeElementKey`): card numbers in any
 * spelling become `:redacted`, then id tokens `:id` (a word glued to an id
 * keeps the word) and secret tokens `:redacted`.
 */
export const normalizeElementKey = (raw: string, redactor: Scrub = base()): string => fixedPoint(cutUnits(raw, MAX_TEXT_UNITS), (k) => elementKeyOnce(k, redactor));

/**
 * The structural fallback key (EA-10h, D53 b): an allow-listed HTML/SVG tag,
 * an optional `[role]`, `:` and an 8-hex position hash. It never holds a card
 * (at most 9 digits). element.ts only sends allow-listed tags.
 */
export const FALLBACK_KEY =
  /^(?:a|abbr|area|article|aside|audio|b|button|canvas|caption|circle|dd|details|dialog|div|dl|dt|em|figure|footer|form|g|h[1-6]|header|i|img|input|label|li|main|nav|ol|option|p|path|picture|rect|section|select|small|span|strong|summary|svg|td|textarea|th|tr|ul|use|video)(?:\[[a-z]{1,20}\])?:[0-9a-f]{8}$/;

function elementKeyOnce(raw: string, redactor: Scrub): string {
  // The structural fallback (`button:1a2b3c4d`, `a[link]:0f3e9b21`) is a position bucket, kept whole (EA-10h).
  const trimmed = raw.replace(EDGE_SPACES, '');
  if (FALLBACK_KEY.test(trimmed)) return trimmed;
  // Trimmed again after decoding and after the cut (D53 c).
  let key = percentDecode(trimmed).normalize('NFC').replace(EDGE_SPACES, '');
  // A card or pair behind more encodings: the deepest of the twice- (D49) and thrice-decoded (D58 c') keys that shows one.
  // App `extraKeys` are pair names too (D54).
  const extra = appNames(redactor);
  const reveals = (t: string) => hasCard(t) || redactKeySchemes(redactSecretPairs(t, ':redacted', 'element', extra)) !== t;
  const twice = percentDecode(key);
  const thrice = percentDecode(twice);
  if (thrice !== twice && reveals(thrice)) key = thrice;
  else if (twice !== key && reveals(twice)) key = twice;
  const out = redactKeySchemes(redactSecretPairs(replaceSpans(key, cardSpans(key), ':redacted'), ':redacted', 'element', extra)).replace(/[A-Za-z0-9@._%+-]{4,}/g, (tok) => {
    // A secret first (`otp-482913` is a code, not an id, D56 c); then ids glued to a word keep the word.
    if (isSecretSegment(tok)) return ':redacted';
    const m = /^([A-Za-z]+[-_])([0-9a-f]{6,}|\d{3,})$/i.exec(tok);
    if (m && (/\d/.test(m[2]!) || m[2]!.length >= 8)) return `${m[1]}:id`;
    if (isKeyId(tok)) return ':id';
    return looksSensitive(tok, redactor) ? ':redacted' : tok;
  });
  return cutKey(out, false).replace(EDGE_SPACES, '');
}

/** Longest free-text value scrubbed whole (D49: redact, then truncate); longer ones are dropped. */
export const MAX_SCRUB = 8192;

const PROP_KEY = /^[A-Za-z_][A-Za-z0-9_.]{0,63}$/;
const EVENT_NAME = /^[A-Za-z0-9_.:\- ]{1,100}$/;
const OUTCOME_NAME = /^[A-Za-z0-9_.:-]{1,100}$/;
export const RESERVED_PROP_KEYS = new Set(['value', 'currency', 'step']);

export const isEventName = (name: unknown): name is string => typeof name === 'string' && EVENT_NAME.test(name) && name.trim() === name;
export const isOutcomeName = (name: unknown): name is string => typeof name === 'string' && OUTCOME_NAME.test(name);

/**
 * Typed custom properties (contract §3.5): ≤ 50 keys matching the key rule,
 * values string (≤ 256, scrubbed), finite number, boolean or null; keys
 * that are sensitive or not on the allowlist are dropped (never replaced).
 * Returns the kept props and the dropped key names (for dev warnings).
 */
export function cleanProps(
  input: unknown,
  allowlist: ReadonlySet<string>,
  redactor: Pick<Redactor, 'scrubText' | 'isSensitiveKey'>,
): { props: Props; dropped: string[] } {
  const props: Props = {};
  const dropped: string[] = [];
  if (input === undefined || input === null) return { props, dropped };
  if (typeof input !== 'object' || Array.isArray(input)) return { props, dropped: ['<not an object>'] };
  let n = 0;
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!PROP_KEY.test(key) || redactor.isSensitiveKey(key) || (!RESERVED_PROP_KEYS.has(key) && !allowlist.has(key)) || n >= LIMITS.maxPropKeys) {
      dropped.push(key);
      continue;
    }
    const value = cleanValue(raw, redactor);
    if (value === undefined) {
      dropped.push(key);
      continue;
    }
    props[key] = value;
    n++;
  }
  return { props, dropped };
}

function cleanValue(v: unknown, redactor: Pick<Redactor, 'scrubText'>): PropValue | undefined {
  if (v === null) return null;
  if (typeof v === 'boolean') return v;
  // D49: an integer that is a card number (13-19 digits, Luhn) becomes `[REDACTED]`.
  if (typeof v === 'number') return !Number.isFinite(v) ? undefined : Number.isInteger(v) && hasCard(BigInt(Math.abs(v)).toString()) ? REDACTED : v;
  // D49: redacted before it is cut, so a card straddling the cut never leaves partly; huge values are dropped.
  if (typeof v === 'string') return v.length > MAX_SCRUB ? undefined : scrubFreeText(v, redactor, LIMITS.maxPropString);
  return undefined;
}

/** Allowlisted attribution of the landing URL (utm_* and the referrer host only). */
export function attributionOf(href: string, referrer: string, allow: readonly string[], scrub: (s: string) => string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  try {
    const u = new URL(href);
    for (const k of allow) {
      if (k === 'referrer_host') continue;
      const v = u.searchParams.get(k);
      if (v && v.length <= MAX_SCRUB) out[k] = scrub(v).substring(0, 200);
    }
    if (allow.includes('referrer_host') && referrer) {
      const r = new URL(referrer);
      if (r.host && r.host !== u.host) out.referrer_host = r.host.substring(0, 200);
    }
  } catch {
    // unparsable URL: no attribution
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** `<layoutVersion>:<direction>:<orientation>:<widthBucket>` (contract §3.6). */
export function layoutRevOf(version: string, direction: string, w: number, h: number): string {
  const bucket = w < 480 ? '<480' : w < 768 ? '<768' : w < 1024 ? '<1024' : w < 1440 ? '<1440' : '>=1440';
  return `${version.substring(0, 40)}:${direction}:${h >= w ? 'portrait' : 'landscape'}:${bucket}`.substring(0, 64);
}

interface NavLike {
  userAgent?: string;
  language?: string;
  maxTouchPoints?: number;
  userAgentData?: { brands?: { brand: string; version: string }[]; mobile?: boolean; platform?: string };
}

/** Safe device context: OS, browser major version, device class, locale, timezone. No UA string. */
export function deviceOf(nav: NavLike | undefined, screenW: number, appVersion?: string, appBuild?: string, direction?: 'ltr' | 'rtl'): EaDevice {
  const ua = nav?.userAgent ?? '';
  let browser = 'unknown';
  let browserVersion = 'unknown';
  const brands = nav?.userAgentData?.brands?.filter((b) => !/not.?a.?brand/i.test(b.brand) && b.brand !== 'Chromium');
  if (brands && brands.length > 0) {
    browser = brands[0]!.brand;
    browserVersion = String(brands[0]!.version).split('.')[0]!;
  } else {
    const m = /(Edg|OPR|Firefox|FxiOS|CriOS|Chrome|Version)\/(\d+)/.exec(ua);
    if (m) {
      browser = { Edg: 'Edge', OPR: 'Opera', FxiOS: 'Firefox', CriOS: 'Chrome', Version: 'Safari' }[m[1]!] ?? m[1]!;
      browserVersion = m[2]!;
    }
  }
  let os = 'unknown';
  let osVersion = 'unknown';
  const iosV = /(?:iPhone|iPad|iPod).*? OS (\d+)/.exec(ua);
  const andV = /Android (\d+)/.exec(ua);
  const macV = /Mac OS X (\d+)/.exec(ua);
  const winV = /Windows NT (\d+\.\d+)/.exec(ua);
  if (iosV) [os, osVersion] = [/iPad/.test(ua) ? 'iPadOS' : 'iOS', iosV[1]!];
  else if (andV) [os, osVersion] = ['Android', andV[1]!];
  else if (winV) [os, osVersion] = ['Windows', winV[1]!];
  else if (macV) [os, osVersion] = ['macOS', macV[1]!];
  else if (/CrOS/.test(ua)) os = 'ChromeOS';
  else if (/Linux/.test(ua)) os = 'Linux';
  else if (nav?.userAgentData?.platform) os = nav.userAgentData.platform.substring(0, 50);
  const mobileHint = nav?.userAgentData?.mobile ?? /Mobi|iPhone|iPod|Android.*Mobile/.test(ua);
  const tablet = /iPad|Tablet|Android(?!.*Mobile)/.test(ua) || (os === 'macOS' && (nav?.maxTouchPoints ?? 0) > 1);
  const tv = /SMART-TV|SmartTV|Tizen|Web0S|AppleTV|CrKey/.test(ua);
  const deviceClass: EaDevice['deviceClass'] = tv ? 'tv' : tablet ? 'tablet' : mobileHint ? 'mobile' : screenW > 0 ? 'desktop' : 'unknown';
  let timezone: string | undefined;
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone?.substring(0, 64);
  } catch {
    timezone = undefined;
  }
  const locale = nav?.language && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$/.test(nav.language) ? nav.language.substring(0, 35) : undefined;
  return {
    // Required non-empty by the batch validator.
    os: os.trim().substring(0, 50) || 'unknown',
    osVersion: osVersion.trim().substring(0, 50) || 'unknown',
    browser: browser.trim().substring(0, 50) || 'unknown',
    browserVersion: browserVersion.trim().substring(0, 50) || 'unknown',
    deviceClass,
    ...(locale ? { locale } : {}),
    ...(timezone ? { timezone } : {}),
    ...(appVersion ? { appVersion: appVersion.substring(0, 100) } : {}),
    ...(appBuild ? { appBuild: appBuild.substring(0, 100) } : {}),
    ...(direction ? { direction } : {}),
  };
}
