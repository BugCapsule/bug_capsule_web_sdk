import { FALLBACK_KEY, isIdLike, normalizeElementKey } from './normalize.js';
import type { EaElement, EaPos } from './protocol.js';

/**
 * Element identity without text content (contract §3.6, R1-CAP-04):
 * `data-bugcapsule-id` > `data-bugcapsule-action` > `data-testid` > a
 * non-dynamic `id` > tag + role + a hash of a short structural path
 * (≤ 4 levels, nth-of-type). Values that look like ids or credentials are
 * never used as keys.
 */

const INTERACTIVE =
  'a,button,input,select,textarea,label,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=option],[data-bugcapsule-id],[data-bugcapsule-action],[data-testid]';

/** Autocomplete tokens and name/id hints of fields whose subtree is always masked. */
const SENSITIVE_AUTOCOMPLETE = /^(?:one-time-code|cc-|current-password|new-password)/i;
const SENSITIVE_NAME = /pass(?:word|wd|code)?|pwd|otp|one.?time|pin\b|cvv|cvc|csc|card.?(?:num|no)|cc.?num|iban|ssn|secret|token/i;

/** The interactive element a pointer event belongs to (nearest interactive ancestor within 6 levels). */
export function interactiveTarget(el: Element | null): Element | null {
  if (!el) return null;
  let cur: Element | null = el;
  for (let i = 0; cur && i < 6; i++) {
    try {
      if (cur.matches(INTERACTIVE)) return cur;
    } catch {
      return el;
    }
    cur = cur.parentElement;
  }
  return el;
}

/**
 * Password, OTP and card fields, `data-bugcapsule-sensitive`, the SDK's
 * `sensitiveSelector` and extra mask selectors. Their subtree is a masked box
 * in recordings and they never get an `element.label`.
 */
export function isSensitive(el: Element, selectors: readonly string[]): boolean {
  if (isSensitiveField(el)) return true;
  for (const s of selectors) {
    try {
      if (el.closest(s)) return true;
    } catch {
      // invalid selector from config: ignored
    }
  }
  return false;
}

export function isSensitiveField(el: Element): boolean {
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    const type = (el.getAttribute('type') ?? '').toLowerCase();
    if (type === 'password') return true;
    if (SENSITIVE_AUTOCOMPLETE.test(el.getAttribute('autocomplete') ?? '')) return true;
    if (SENSITIVE_NAME.test(`${el.getAttribute('name') ?? ''} ${el.id} ${el.getAttribute('inputmode') === 'numeric' && /code|otp/i.test(el.getAttribute('aria-label') ?? '') ? 'otp' : ''}`)) return true;
  }
  return false;
}

const SAFE_VALUE = /^[A-Za-z][A-Za-z0-9_.:\-/]{0,79}$/;
const usable = (v: string | null | undefined): v is string => !!v && SAFE_VALUE.test(v) && !isIdLike(v) && !/[A-Za-z0-9_-]{24,}/.test(v);

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function structuralPath(el: Element): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  for (let depth = 0; cur && depth < 4 && cur.tagName !== 'BODY' && cur.tagName !== 'HTML'; depth++) {
    const tag = cur.tagName.toLowerCase();
    let nth = 1;
    for (let sib = cur.previousElementSibling; sib; sib = sib.previousElementSibling) if (sib.tagName === cur.tagName) nth++;
    parts.unshift(`${tag}:${nth}`);
    cur = cur.parentElement;
  }
  return parts.join('>');
}

/**
 * Attribute values pass the shared element-key rule (card numbers in any spelling, secret tokens → `:redacted`, D44/D45),
 * with the app's rules when `norm` carries the device Redactor (D54: `extraKeys` pairs such as `favcolor:<v>`).
 */
export function elementKey(el: Element, norm: (raw: string) => string = normalizeElementKey): string {
  const own = (name: string) => el.getAttribute(name);
  const bc = own('data-bugcapsule-id');
  if (usable(bc)) return `bc:${norm(bc)}`;
  const action = el.closest('[data-bugcapsule-action]')?.getAttribute('data-bugcapsule-action');
  if (usable(action)) return `action:${norm(action)}`;
  const testId = own('data-testid');
  if (usable(testId)) return `testid:${norm(testId)}`;
  if (usable(el.id)) return `#${norm(el.id)}`;
  const role = own('role');
  const key = `${role && /^[a-z]{1,20}$/.test(role) ? `[${role}]` : ''}:${fnv1a(structuralPath(el))}`;
  // D53 b: the backend keeps a fallback whole only for an allow-listed tag; custom and other elements are
  // keyed as `div` (their real tag is in the path hash and in `element.tag`).
  const tagged = el.tagName.toLowerCase() + key;
  return FALLBACK_KEY.test(tagged) ? tagged : `div${key}`;
}

const r4 = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 10_000) / 10_000;

/**
 * `element` of a ui event. The label (visible text ≤ 40 chars, `safeLabel`) is
 * only included when `withText` and the element is not an input or sensitive.
 */
export function describeElement(el: Element, opts: { withText: boolean; sensitiveSelectors: readonly string[]; label: (s: string) => string | null; key?: (raw: string) => string; vw: number; vh: number }): EaElement {
  const out: EaElement = { key: elementKey(el, opts.key).substring(0, 200), tag: el.tagName.toLowerCase().substring(0, 30) };
  const role = el.getAttribute('role');
  if (role && /^[a-z]{1,30}$/.test(role)) out.role = role;
  try {
    out.interactive = el.matches(INTERACTIVE);
    if (el.closest('[data-bugcapsule-repeatable],[data-bc-repeat-ok]')) out.repeatable = true;
  } catch {
    // invalid selector support (very old engines)
  }
  try {
    const r = el.getBoundingClientRect();
    if (opts.vw > 0 && opts.vh > 0) out.box = { x: r4(r.left / opts.vw), y: r4(r.top / opts.vh), w: r4(r.width / opts.vw), h: r4(r.height / opts.vh) };
  } catch {
    // detached
  }
  if (opts.withText && !isSensitive(el, opts.sensitiveSelectors) && !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !(el as HTMLElement).isContentEditable) {
    const text = ((el as HTMLElement).innerText ?? el.textContent ?? '').trim().replace(/\s+/g, ' ');
    // Scrubbed before it is cut (D49), so a card straddling the cut never leaves partly.
    // D56 d: no label when the shared rules would redact something in it; otherwise cut whole at 40 (`safeLabel`).
    const label = text && text.length <= 8192 ? opts.label(text) : null;
    if (label) out.label = label;
  }
  return out;
}

/** Viewport-normalized position, position inside the element box and document depth. */
export function positionOf(x: number, y: number, el: Element | null, vw: number, vh: number, scrollY: number, docH: number): EaPos {
  const pos: EaPos = { x: r4(vw > 0 ? x / vw : 0), y: r4(vh > 0 ? y / vh : 0) };
  if (el) {
    try {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        pos.relX = r4((x - r.left) / r.width);
        pos.relY = r4((y - r.top) / r.height);
      }
    } catch {
      // detached
    }
  }
  if (docH > 0) pos.docY = r4((y + scrollY) / docH);
  return pos;
}
