import {
  HadronboxApiError,
  HadronboxConfigError,
  HadronboxConnectionError,
  HadronboxRateLimitError,
  type ApiErrorInit,
} from './errors.js';

/**
 * Hand-written HTTP layer (docs/architecture/api-versioning.md §9.1: auth, retries, errors — no endpoint knowledge).
 * Endpoints come from the generated route table (generated/operations.ts).
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
/** `binary`: application/octet-stream answer, returned as a Uint8Array (file download). */
export type ResponseKind = 'json' | 'empty' | 'stream' | 'binary';
export type QueryValue = string | number | boolean | null | undefined;
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** One row of the generated route table. `path` is relative to the versioned base URL (`/sandboxes/{id}`). */
export interface OperationDef {
  readonly id: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly pathParams: readonly string[];
  readonly response: ResponseKind;
}

export interface RequestArgs {
  readonly pathParams?: Readonly<Record<string, string | number>>;
  /** Query object of the operation (generated `…Query` type); undefined/null values are left out. */
  readonly query?: object;
  /** JSON value, or a Uint8Array sent as application/octet-stream (file upload). */
  readonly body?: unknown;
}

export interface RequestOptions {
  /** Aborts the request; for a stream operation also ends the body at any time. */
  readonly signal?: AbortSignal;
  /**
   * Per-attempt timeout in ms; overrides the client default. JSON operations: the whole answer, body included. Stream
   * operations: connect + response headers only (the body may stay open as long as the command runs).
   */
  readonly timeoutMs?: number;
  /**
   * Stream operations only: longest wait for the next chunk in ms (`null`: no limit). Overrides the client's
   * `streamIdleTimeoutMs`. The API sends a `: ping` heartbeat comment every 15 s, so a quiet command keeps the stream
   * alive; a short value (e.g. 60 000) detects a dead connection quickly.
   */
  readonly idleTimeoutMs?: number | null;
  /** Overrides the client's `maxRetries` for this call. */
  readonly maxRetries?: number;
}

export interface Transport {
  request<T>(operation: OperationDef, args: RequestArgs, options?: RequestOptions): Promise<T>;
}

export interface TransportOptions {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly userAgent: string;
  readonly fetch: FetchLike;
  readonly timeoutMs: number;
  /** Default idle timeout of stream bodies (ms between chunks; null = none). */
  readonly streamIdleTimeoutMs: number | null;
  readonly maxRetries: number;
  readonly maxRetryDelayMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly warn: (message: string) => void;
}

/** 503 + Retry-After is retried only for these (the server answered, so it did not apply the change). */
const IDEMPOTENT: ReadonlySet<HttpMethod> = new Set(['GET', 'PUT', 'DELETE']);
/**
 * A network error (no answer) is retried only for these. DELETE is left out on purpose (REVIEW-SPR-20b-r1 m9): if the
 * first attempt reached the server, the repeat answers 404 (`SANDBOX_NOT_FOUND`, …) although the delete succeeded, so
 * the caller gets HadronboxConnectionError instead and can check the resource itself.
 */
const NETWORK_RETRY: ReadonlySet<HttpMethod> = new Set(['GET', 'PUT']);
const BASE_BACKOFF_MS = 500;

/** Normalises and checks a base URL: https only (http just for localhost), no query/fragment, no trailing slash. */
export function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HadronboxConfigError(`baseUrl is not a valid URL: ${raw}`);
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new HadronboxConfigError('baseUrl must use https (http is only allowed for localhost)');
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new HadronboxConfigError('baseUrl must not contain credentials, a query or a fragment');
  }
  return url.toString().replace(/\/+$/, '');
}

/** Fills `{name}` placeholders; each value is one encoded path segment ('', '.', '..' rejected). */
export function buildPath(operation: OperationDef, pathParams: Readonly<Record<string, string | number>> = {}): string {
  return operation.path.replace(/\{([^}]+)\}/g, (_match, name: string) => {
    const value = pathParams[name];
    const text = value === undefined ? '' : String(value);
    if (text === '' || text === '.' || text === '..') {
      throw new HadronboxConfigError(`${operation.id}: path parameter "${name}" must be a non-empty id`);
    }
    return encodeURIComponent(text);
  });
}

export function buildQuery(query: object | undefined): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query as Record<string, QueryValue>)) {
    if (value === undefined || value === null) continue;
    params.append(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

/** `Retry-After` as delta seconds or HTTP-date → milliseconds (undefined when absent or unparsable). */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

/** A positive integer number of milliseconds (or throws HadronboxConfigError). */
export function positiveMs(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) throw new HadronboxConfigError(`${name} must be a positive integer (ms)`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const ACCEPT: Readonly<Record<ResponseKind, string>> = {
  json: 'application/json',
  empty: 'application/json',
  stream: 'text/event-stream',
  binary: 'application/octet-stream',
};

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** `message` of the envelope: a string, or (VALIDATION) a list of strings joined with "; ". */
function envelopeMessage(value: unknown): string | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value;
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')) return value.join('; ');
  return undefined;
}

/**
 * Wraps a stream body: each read waits at most `idleMs` (null: no limit) for the next chunk, and every failure while
 * reading (idle timeout, network error, the caller's abort) errors the body with HadronboxConnectionError. Nothing is
 * retried here: part of the output may already have been consumed.
 */
function streamWithIdleTimeout(
  operationId: string,
  response: Response,
  idleMs: number | null,
  abort: (reason: unknown) => void,
): Response {
  const source = response.body;
  if (source === null) return response;
  const reader = source.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const next = reader.read();
          const result =
            idleMs === null
              ? await next
              : await Promise.race([
                  next,
                  new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(
                      () =>
                        reject(
                          new HadronboxConnectionError(
                            `${operationId}: no data for ${idleMs} ms (idle timeout)`,
                            operationId,
                            undefined,
                          ),
                        ),
                      idleMs,
                    );
                  }),
                ]);
          if (result.done) controller.close();
          else controller.enqueue(result.value);
        } catch (error) {
          const wrapped =
            error instanceof HadronboxConnectionError
              ? error
              : new HadronboxConnectionError(
                  `${operationId}: stream failed: ${error instanceof Error ? error.message : String(error)}`,
                  operationId,
                  error,
                );
          abort(wrapped);
          reader.cancel(wrapped).catch(() => undefined);
          controller.error(wrapped);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      },
      // The caller stopped reading: release the source, then tear the request down (closes the socket).
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } catch {
          // The source may already have errored; cancelling is best effort.
        } finally {
          abort(reason);
        }
      },
    },
    // Pull only when the caller reads: the idle timer measures the wait for data, not a slow consumer.
    { highWaterMark: 0 },
  );
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function toApiError(
  operationId: string,
  response: Response,
  body: unknown,
  retryAfterMs: number | undefined,
): HadronboxApiError {
  const envelope = isRecord(body) ? body : {};
  const details = isRecord(envelope['details']) ? envelope['details'] : undefined;
  const detailRetry =
    details && typeof details['retryAfterSeconds'] === 'number' ? details['retryAfterSeconds'] : undefined;
  const init: ApiErrorInit = {
    status: response.status,
    operationId,
    code: typeof envelope['code'] === 'string' ? envelope['code'] : undefined,
    message: envelopeMessage(envelope['message']) ?? `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`,
    error: typeof envelope['error'] === 'string' ? envelope['error'] : undefined,
    details,
    retryAfterSeconds: retryAfterMs !== undefined ? Math.ceil(retryAfterMs / 1000) : detailRetry,
    requestId: response.headers.get('x-request-id') ?? undefined,
    body,
  };
  return response.status === 429 ? new HadronboxRateLimitError(init) : new HadronboxApiError(init);
}

export class HttpTransport implements Transport {
  readonly #options: TransportOptions;
  readonly #warned = new Set<string>();

  constructor(options: TransportOptions) {
    this.#options = options;
  }

  async request<T>(operation: OperationDef, args: RequestArgs, options: RequestOptions = {}): Promise<T> {
    const url = `${this.#options.baseUrl}${buildPath(operation, args.pathParams)}${buildQuery(args.query)}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#options.apiKey}`,
      Accept: ACCEPT[operation.response],
      'User-Agent': this.#options.userAgent,
    };
    let payload: string | Uint8Array<ArrayBuffer> | undefined;
    if (args.body instanceof Uint8Array) {
      headers['Content-Type'] = 'application/octet-stream';
      payload = new Uint8Array(args.body);
    } else if (args.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(args.body);
    }
    const maxRetries = Math.max(0, options.maxRetries ?? this.#options.maxRetries);
    const timeoutMs = positiveMs('timeoutMs', options.timeoutMs ?? this.#options.timeoutMs);
    const stream = operation.response === 'stream';
    const idleMs =
      options.idleTimeoutMs === undefined
        ? this.#options.streamIdleTimeoutMs
        : options.idleTimeoutMs === null
          ? null
          : positiveMs('idleTimeoutMs', options.idleTimeoutMs);

    for (let attempt = 0; ; attempt++) {
      let response: Response;
      const streamAbort = new AbortController();
      try {
        response = await this.#send(
          url,
          { method: operation.method, headers, body: payload, redirect: 'manual' },
          options,
          timeoutMs,
          stream ? streamAbort : undefined,
        );
      } catch (error) {
        if (options.signal?.aborted) {
          throw new HadronboxConnectionError(`${operation.id}: request aborted`, operation.id, error);
        }
        // A request that may have reached the server is retried only when repeating it is harmless.
        if (NETWORK_RETRY.has(operation.method) && attempt < maxRetries) {
          await this.#options.sleep(this.#backoff(attempt));
          continue;
        }
        const reason = error instanceof Error ? error.message : String(error);
        throw new HadronboxConnectionError(`${operation.id}: ${reason}`, operation.id, error);
      }

      if (response.ok) {
        this.#warnDeprecation(operation, response);
        // Headers are in: from here on nothing is retried (the caller may already be consuming output).
        if (stream) return streamWithIdleTimeout(operation.id, response, idleMs, (reason) => streamAbort.abort(reason)) as T;
        if (operation.response === 'binary') return new Uint8Array(await response.arrayBuffer()) as T;
        const body = await readBody(response);
        return (operation.response === 'empty' ? undefined : body) as T;
      }

      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
      const body = await readBody(response);
      const error = toApiError(operation.id, response, body, retryAfterMs);
      // 429 = not processed, safe to repeat for every method. 503 with Retry-After only for idempotent methods.
      const retryable =
        response.status === 429 ||
        (response.status === 503 && retryAfterMs !== undefined && IDEMPOTENT.has(operation.method));
      if (!retryable || attempt >= maxRetries) throw error;
      const delay = retryAfterMs ?? this.#backoff(attempt);
      if (delay > this.#options.maxRetryDelayMs) throw error;
      await this.#options.sleep(delay);
    }
  }

  /**
   * JSON operations: one timeout over the whole answer (body included). Stream operations (`streamAbort` given): the
   * timeout is cleared once the headers have arrived, so the body is bound only to the caller's signal, the idle
   * timeout and `streamAbort` (REVIEW-SPR-20b-r1 M4: a 30 s total timeout cut every longer command off).
   */
  async #send(
    url: string,
    init: RequestInit,
    options: RequestOptions,
    timeoutMs: number,
    streamAbort: AbortController | undefined,
  ): Promise<Response> {
    if (!streamAbort) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      return this.#options.fetch(url, { ...init, signal });
    }
    const timer = setTimeout(
      () => streamAbort.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      timeoutMs,
    );
    const signal = options.signal ? AbortSignal.any([options.signal, streamAbort.signal]) : streamAbort.signal;
    try {
      return await this.#options.fetch(url, { ...init, signal });
    } finally {
      clearTimeout(timer);
    }
  }

  #backoff(attempt: number): number {
    return Math.min(BASE_BACKOFF_MS * 2 ** attempt, this.#options.maxRetryDelayMs);
  }

  /** §9.6: warn once per operation when the server marks it deprecated. */
  #warnDeprecation(operation: OperationDef, response: Response): void {
    const deprecation = response.headers.get('deprecation');
    if (deprecation === null || this.#warned.has(operation.id)) return;
    this.#warned.add(operation.id);
    const sunset = response.headers.get('sunset');
    const link = response.headers.get('link');
    this.#options.warn(
      `[hadronbox] ${operation.method} ${operation.path} (${operation.id}) is deprecated (Deprecation: ${deprecation})` +
        `${sunset ? `; sunset ${sunset}` : ''}${link ? `; see ${link}` : ''}`,
    );
  }
}
