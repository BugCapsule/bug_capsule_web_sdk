import { streamGzip } from '../core/codec.js';
import { retryAfterMs } from '../remote-config.js';

/**
 * How an upload ended (contract §2):
 * `ok` stored (the response JSON is passed on);
 * `rejected` final 4xx (400/409 `chunk_conflict`/413/422…): never retried;
 * `disabled` 403 `capture_disabled`: stop Experience Analytics and purge;
 * `unsupported` 404: this backend has no Experience Analytics, disable for the page;
 * `retry` network error, 401/408/429/5xx (not 507), 409 `session_unknown`: keep and back off.
 */
export type EaSendResult =
  | { status: 'ok'; json: Record<string, unknown> | null }
  | { status: 'rejected' | 'disabled' | 'unsupported'; code: string }
  | { status: 'retry'; code: string; retryAfterMs?: number };

export interface EaTransport {
  /** `POST /v1/experience/batch` with the batch JSON. `keepalive` for page hide. */
  sendBatch(json: string, options: { keepalive?: boolean; signal?: AbortSignal }): Promise<EaSendResult>;
  /** `POST /v1/experience/recording` with a gzip JSON chunk. */
  sendChunk(gzipped: Uint8Array, options: { signal?: AbortSignal }): Promise<EaSendResult>;
}


export async function classify(res: Response): Promise<EaSendResult> {
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(await res.text());
    json = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    json = null;
  }
  if (res.status >= 200 && res.status < 300) return { status: 'ok', json };
  const code = typeof json?.code === 'string' ? json.code : typeof json?.reason === 'string' ? json.reason : `HTTP ${res.status}`;
  if (res.status === 403) return { status: 'disabled', code };
  if (res.status === 404) return { status: 'unsupported', code };
  // 507: the project's recording storage budget is used up; retrying cannot help.
  if (res.status === 507) return { status: 'rejected', code: 'quota_exceeded' };
  // 409 `session_unknown`: a recording chunk overtook its session's first batch; try again shortly.
  const sessionUnknown = res.status === 409 && json?.reason === 'session_unknown';
  if (sessionUnknown || res.status >= 500 || res.status === 401 || res.status === 408 || res.status === 429) {
    const ra = retryAfterMs(res) ?? (sessionUnknown ? 30_000 : undefined);
    return { status: 'retry', code: sessionUnknown ? 'session_unknown' : code, ...(ra === undefined ? {} : { retryAfterMs: ra }) };
  }
  return { status: 'rejected', code };
}

/** The real transport: the SDK's unwrapped `fetch`, the project credential, no cookies. */
export class FetchEaTransport implements EaTransport {
  constructor(
    private readonly baseUrl: string,
    private readonly credential: string,
    private readonly nativeFetch: typeof fetch,
    private readonly timeoutMs = 20_000,
  ) {}

  private signal(extra?: AbortSignal): AbortSignal | undefined {
    const timeout = typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(this.timeoutMs) : undefined;
    if (!extra) return timeout;
    if (!timeout) return extra;
    return 'any' in AbortSignal ? (AbortSignal as unknown as { any(s: AbortSignal[]): AbortSignal }).any([extra, timeout]) : extra;
  }

  private async post(path: string, body: Uint8Array, gzip: boolean, opts: { keepalive?: boolean; signal?: AbortSignal }): Promise<EaSendResult> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.credential}`, 'Content-Type': 'application/json' };
    if (gzip) headers['Content-Encoding'] = 'gzip';
    try {
      const res = await this.nativeFetch.call(globalThis, `${this.baseUrl.replace(/\/+$/, '')}${path}`, {
        method: 'POST',
        headers,
        body: body as BodyInit,
        credentials: 'omit',
        ...(opts.keepalive ? { keepalive: true, ...(opts.signal ? { signal: opts.signal } : {}) } : { signal: this.signal(opts.signal) }),
      });
      return await classify(res);
    } catch (e) {
      return { status: 'retry', code: String(e).substring(0, 200) };
    }
  }

  async sendBatch(json: string, opts: { keepalive?: boolean; signal?: AbortSignal }): Promise<EaSendResult> {
    const raw = new TextEncoder().encode(json);
    // Keepalive bodies go uncompressed (compression is async and may not finish while the page hides).
    if (!opts.keepalive && raw.length > 1024 && typeof CompressionStream !== 'undefined') {
      try {
        return await this.post('/v1/experience/batch', await streamGzip.gzip(raw), true, opts);
      } catch {
        // fall through to an uncompressed body
      }
    }
    return this.post('/v1/experience/batch', raw, false, opts);
  }

  sendChunk(gzipped: Uint8Array, opts: { signal?: AbortSignal }): Promise<EaSendResult> {
    return this.post('/v1/experience/recording', gzipped, true, opts);
  }
}
