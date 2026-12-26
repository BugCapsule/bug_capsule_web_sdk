import { isSensitive } from '../experience/element.js';

/**
 * Sanitized DOM serialization for session recordings (contract §8.1 `web.dom`).
 * Original implementation, no third-party replay code. Privacy rules applied
 * here, at the source:
 *
 * * all text is replaced by same-length `*` runs (whitespace kept for layout);
 * * input, textarea and select values are never read; their content is not serialized;
 * * password/OTP/card fields, `data-bugcapsule-sensitive`, the SDK's
 *   `sensitiveSelector` and project mask selectors become masked boxes (no children);
 * * scripts, `noscript`, templates, comments, event-handler attributes and
 *   every URL-bearing attribute (`src`, `srcset`, `href`, `action`, …) are dropped;
 *   links keep `href="#"`;
 * * images, iframes (any origin), canvas, video, audio, object, embed and
 *   SVG become sized placeholders (`ph`), counted as unsupported regions;
 *   open shadow roots are not traversed (counted too);
 * * CSS is kept for layout with every fetching function, `@import` and `content:`
 *   string removed; a sheet with anything resource-like left is dropped whole.
 */

export interface SNode {
  id: number;
  /** Lowercase tag; absent for text nodes. */
  tag?: string;
  attrs?: Record<string, string>;
  /** Masked text (text nodes, `<style>` contents). */
  text?: string;
  children?: SNode[];
  /** Placeholder kind: the element's content is not recorded (`img`, `iframe`, `canvas`, `video`, `svg`, `shadow`, …). */
  ph?: string;
  /** Masked sensitive element (box only). */
  masked?: true;
  w?: number;
  h?: number;
}

const SKIP = new Set(['SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'META', 'BASE', 'OBJECT_PARAM', 'PARAM', 'SOURCE', 'TRACK']);
const PLACEHOLDER = new Set(['IMG', 'PICTURE', 'IFRAME', 'FRAME', 'FRAMESET', 'CANVAS', 'VIDEO', 'AUDIO', 'OBJECT', 'EMBED', 'SVG', 'MATH', 'PORTAL']);
const VALUE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const TEXT_ATTRS = new Set(['alt', 'title', 'placeholder', 'aria-label', 'aria-valuetext', 'aria-placeholder', 'aria-description', 'aria-roledescription', 'label']);
const KEEP_ATTRS = new Set(['class', 'id', 'role', 'dir', 'lang', 'width', 'height', 'colspan', 'rowspan', 'hidden', 'disabled', 'open', 'start', 'reversed', 'span']);
const INPUT_TYPES = new Set(['text', 'email', 'search', 'tel', 'url', 'number', 'password', 'checkbox', 'radio', 'button', 'submit', 'reset', 'date', 'time', 'datetime-local', 'month', 'week', 'color', 'range', 'file', 'hidden']);

/** Below the server's 50 000 nodes per chunk (snapshot plus added subtrees since it). */
export const MAX_NODES = 45_000;
/** The server refuses trees deeper than 200. */
export const MAX_DEPTH = 150;
const TAG_NAME = /^[a-z][a-z0-9-]{0,29}$/;
const MAX_CSS_CHARS = 512 * 1024;

export const maskText = (s: string): string => s.replace(/\S/g, '*');

/**
 * CSS escapes decoded as a browser tokenizer does (`\72 ` → `r`, `\(` → `(`,
 * backslash-newline removed), so `u\72l(…)` or `@\69mport` cannot hide a
 * URL or an import from the patterns below.
 */
export function decodeCssEscapes(css: string): string {
  return css.replace(/\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|(\r\n|[\n\r\f])|([\s\S]))/g, (_m, hex: string | undefined, nl: string | undefined, ch: string | undefined) => {
    if (hex) {
      const cp = Number.parseInt(hex, 16);
      return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? '\ufffd' : String.fromCodePoint(cp);
    }
    if (nl) return '';
    return ch ?? '';
  });
}

/** Functions that fetch or embed a resource; an unterminated call (closed at EOF by browsers) is matched too. */
const CSS_FETCHING = /\b(?:url|image-set|-webkit-image-set|image|cross-fade|-webkit-cross-fade|element|-moz-element|src)\s*\((?:[^()"']|"[^"]*"|'[^']*'|\([^()]*\))*\)?/gi;
/**
 * Anything resource-like left after stripping: the whole sheet is dropped (fail closed, as the server does). A scheme is
 * `[a-z0-9+.-]:\/\/`, a linear superset of `\b[a-z][a-z0-9+.-]*:\/\/` (D62 f″: the old form was quadratic on `b-b-…`).
 */
const CSS_RESIDUE = /(?:\b(?:url|image-set|image|cross-fade|element|expression|src)\s*\(|@import|\\|-moz-binding|\bbehavior\s*:|[a-z0-9+.-]:\/\/|\/\/[a-z0-9.-]+\.[a-z]{2,})/i;
const CSS_COMMENT = /\/\*[\s\S]*?(?:\*\/|$)/g;

/**
 * CSS for layout only: no URLs, imports, behaviours or generated text.
 * Comments are dropped and escapes decoded first. Every fetching function
 * (terminated or not), `@import` and `@namespace` is removed; if anything
 * resource-like survives (`ur l(https://…)`, `u\0rl(…)`, a bare
 * `//host.tld`), the whole sheet becomes `''`, as the backend does. A sheet
 * with nothing to remove keeps its original escapes (selectors still match).
 */
export function sanitizeCss(css: string): string {
  const raw = css.substring(0, MAX_CSS_CHARS).replace(CSS_COMMENT, ' ');
  const decoded = raw.includes('\\') ? decodeCssEscapes(raw) : raw;
  const clean = stripCss(decoded);
  if (CSS_RESIDUE.test(clean)) return '';
  return decoded !== raw && clean === maskContent(decoded) ? maskContent(raw) : clean;
}

function stripCss(css: string): string {
  return maskContent(
    css
      .replace(/@import\b[^;{}]*;?/gi, '')
      .replace(/@namespace\b[^;{}]*;?/gi, '')
      .replace(CSS_FETCHING, 'none')
      .replace(/expression\s*\(/gi, 'x(')
      .replace(/(?:-moz-binding|\bbehavior)\s*:[^;}]*/gi, ''),
  );
}

/**
 * Masks the text of every `content: "…"` string. Same result as the regex `/(content\s*:\s*)(["'])((?:\\.|(?!\2).)*)\2/gi`,
 * which backtracks exponentially on an unterminated string of backslashes (D70 c: its two branches both take `\`).
 * Where the string closes is found as the regex would find it (a `\x` pair first, then one character, then the quote;
 * `.` never crosses a line break), computed right to left once per quote character: linear in the sheet.
 */
function maskContent(css: string): string {
  const n = css.length;
  const ends: Record<string, Int32Array> = {};
  const endFrom = (q: string, at: number): number => {
    let f = ends[q];
    if (!f) {
      f = ends[q] = new Int32Array(n + 2).fill(-1);
      for (let p = n - 1; p >= 0; p--) {
        const c = css[p]!;
        if (/[\n\r\u2028\u2029]/.test(c)) continue;
        let r = c === '\\' && p + 1 < n && !/[\n\r\u2028\u2029]/.test(css[p + 1]!) ? f[p + 2]! : -1;
        if (r < 0) r = c !== q ? f[p + 1]! : p;
        f[p] = r;
      }
    }
    return f[at]!;
  };
  const re = /(content\s*:\s*)(["'])/gi;
  let out = '';
  let last = 0;
  for (let m; (m = re.exec(css)); ) {
    const from = m.index + m[0].length;
    const end = endFrom(m[2]!, from);
    if (end < 0) {
      re.lastIndex = m.index + 1;
      continue;
    }
    out += `${css.slice(last, m.index)}${m[1]}${m[2]}${maskText(css.slice(from, end))}${m[2]}`;
    last = re.lastIndex = end + 1;
  }
  return out + css.slice(last);
}

export interface SerializerOptions {
  maskSelectors: readonly string[];
  scrub: (s: string) => string;
}

/** Keeps node ids stable across snapshots and mutations of one recording. */
export class Mirror {
  private readonly ids = new WeakMap<Node, number>();
  private next = 1;
  /** Nodes whose subtree is not recorded (masked or placeholder): mutations inside them are ignored. */
  readonly opaque = new WeakSet<Node>();
  unsupported = 0;
  nodes = 0;
  truncated = false;

  constructor(private readonly o: SerializerOptions) {}

  idOf(n: Node): number | undefined {
    return this.ids.get(n);
  }

  private assign(n: Node): number {
    let id = this.ids.get(n);
    if (id === undefined) {
      id = this.next++;
      this.ids.set(n, id);
    }
    return id;
  }

  forget(n: Node): void {
    this.ids.delete(n);
  }

  sensitive(el: Element): boolean {
    return isSensitive(el, this.o.maskSelectors);
  }

  /** Inside a masked/placeholder subtree, or not attached under a recorded parent. */
  ignored(n: Node): boolean {
    for (let p: Node | null = n; p; p = p.parentNode) if (this.opaque.has(p)) return true;
    return false;
  }

  attrs(el: Element): Record<string, string> {
    const out: Record<string, string> = {};
    for (const a of Array.from(el.attributes)) {
      const v = this.attr(el, a.name, a.value);
      if (v !== null) out[a.name] = v;
    }
    if (el.tagName === 'A' || el.tagName === 'AREA') out.href = '#';
    return out;
  }

  /** The recorded value of an attribute, or null when it is never recorded. */
  /** Scrubbed before it is cut (D49); values over 8192 characters are not recorded. */
  attr(el: Element, rawName: string, value: string): string | null {
    const name = rawName.toLowerCase();
    if (name.startsWith('on') || name === 'value' || name === 'checked' || name === 'selected' || name === 'srcdoc') return null;
    if (name === 'style') return sanitizeCss(value);
    if (TEXT_ATTRS.has(name)) return maskText(value);
    if (name === 'type') return INPUT_TYPES.has(value.toLowerCase()) ? value.toLowerCase() : 'text';
    if (KEEP_ATTRS.has(name)) return value.length > 8192 ? null : this.o.scrub(value).substring(0, 1000);
    if (name.startsWith('aria-')) return /^[A-Za-z0-9 _-]{0,40}$/.test(value) ? value : null;
    if (name.startsWith('data-bugcapsule-')) return value.length > 8192 ? null : this.o.scrub(value).substring(0, 200);
    if (name === 'href' && (el.tagName === 'A' || el.tagName === 'AREA')) return '#';
    return null;
  }

  private box(el: Element): { w: number; h: number } {
    try {
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    } catch {
      return { w: 0, h: 0 };
    }
  }

  private layoutAttrs(el: Element): Record<string, string> | undefined {
    const out: Record<string, string> = {};
    for (const k of ['class', 'id', 'style']) {
      const v = el.getAttribute(k);
      const clean = v === null ? null : this.attr(el, k, v);
      if (clean !== null) out[k] = clean;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  /** Serializes a node and its recordable subtree; null for nodes that are never recorded. */
  serialize(n: Node, depth = 0): SNode | null {
    if (this.nodes >= MAX_NODES) {
      this.truncated = true;
      return null;
    }
    if (n.nodeType === 3) {
      const parent = n.parentElement;
      if (parent && (parent.tagName === 'STYLE' || parent.tagName === 'SCRIPT' || parent.tagName === 'NOSCRIPT')) return null;
      this.nodes++;
      return { id: this.assign(n), text: maskText(n.textContent ?? '') };
    }
    if (n.nodeType !== 1) return null;
    const el = n as Element;
    const tag = el.tagName.toUpperCase();
    if (SKIP.has(tag)) return null;
    if (tag === 'LINK') return this.stylesheetOf(el);
    this.nodes++;
    const id = this.assign(el);
    // Custom element names the server's tag check refuses (long, `.`/`_`, non-ASCII) are drawn as a div.
    const raw = el.tagName.toLowerCase();
    const lower = TAG_NAME.test(raw) ? raw : 'div';
    if (tag === 'STYLE') return { id, tag: 'style', text: sanitizeCss(this.styleText(el)) };
    if (this.sensitive(el)) {
      this.opaque.add(el);
      const la = this.layoutAttrs(el);
      const b = this.box(el);
      return { id, tag: lower, masked: true, ...b, attrs: { ...la, width: String(b.w), height: String(b.h) } };
    }
    if (PLACEHOLDER.has(tag) || el.namespaceURI === 'http://www.w3.org/2000/svg' || el.namespaceURI === 'http://www.w3.org/1998/Math/MathML') {
      this.opaque.add(el);
      this.unsupported++;
      const la = this.layoutAttrs(el);
      const b = this.box(el);
      // Sizes as width/height attributes too: the server keeps those on placeholders.
      return { id, tag: lower === 'svg' || el.namespaceURI !== 'http://www.w3.org/1999/xhtml' ? 'div' : lower, ph: tag.toLowerCase(), ...b, attrs: { ...la, width: String(b.w), height: String(b.h) } };
    }
    const node: SNode = { id, tag: lower };
    const attrs = this.attrs(el);
    if (Object.keys(attrs).length > 0) node.attrs = attrs;
    if (VALUE_TAGS.has(tag)) {
      // Values and option texts are never recorded; the player draws an empty field.
      this.opaque.add(el);
      return node;
    }
    if ((el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot) {
      this.unsupported++;
      node.ph = 'shadow';
    }
    if (depth >= MAX_DEPTH) {
      this.truncated = true;
      return node;
    }
    const children: SNode[] = [];
    for (let c = el.firstChild; c; c = c.nextSibling) {
      const s = this.serialize(c, depth + 1);
      if (s) children.push(s);
    }
    if (children.length > 0) node.children = children;
    return node;
  }

  private styleText(el: Element): string {
    const text = el.textContent ?? '';
    if (text.trim()) return text;
    // CSS-in-JS inserts rules through the CSSOM: the element has no text.
    try {
      const rules = (el as HTMLStyleElement).sheet?.cssRules;
      return rules ? Array.from(rules, (r) => r.cssText).join('\n') : '';
    } catch {
      return '';
    }
  }

  /** `<link rel=stylesheet>`: same-origin rules inlined (URLs removed); cross-origin sheets cannot be read. */
  private stylesheetOf(el: Element): SNode | null {
    if (!/\bstylesheet\b/i.test(el.getAttribute('rel') ?? '')) return null;
    this.nodes++;
    const id = this.assign(el);
    let css = '';
    try {
      const rules = (el as HTMLLinkElement).sheet?.cssRules;
      css = rules ? Array.from(rules, (r) => r.cssText).join('\n') : '';
    } catch {
      this.unsupported++;
      return { id, tag: 'style', text: '', ph: 'stylesheet' };
    }
    return { id, tag: 'style', text: sanitizeCss(css) };
  }
}
