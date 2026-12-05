import type { ErrorCode } from './generated/schema.js';

/**
 * Error code of an API answer. Published codes never change meaning, but new ones may be added at any time, so an
 * unknown string is possible: handle it by `status` (HTTP class).
 */
export type ApiErrorCode = ErrorCode | (string & {});

/** Base class of every error the SDK throws. */
export class HadronboxError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'HadronboxError';
  }
}

/** Invalid client configuration (missing API key, bad base URL) or an invalid argument (empty path segment). */
export class HadronboxConfigError extends HadronboxError {
  constructor(message: string) {
    super(message);
    this.name = 'HadronboxConfigError';
  }
}

/** The request did not produce an HTTP answer: network failure, DNS, TLS, timeout or abort. */
export class HadronboxConnectionError extends HadronboxError {
  readonly operationId: string;

  constructor(message: string, operationId: string, cause: unknown) {
    super(message, { cause });
    this.name = 'HadronboxConnectionError';
    this.operationId = operationId;
  }
}

export interface ApiErrorInit {
  readonly status: number;
  readonly operationId: string;
  readonly code?: ApiErrorCode;
  readonly message: string;
  readonly error?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly retryAfterSeconds?: number;
  readonly requestId?: string;
  readonly body?: unknown;
}

/**
 * Non-2xx answer. Maps the public error envelope `{ statusCode, error, code, message, details? }`; `message` is
 * human-readable and not a contract, `code` is.
 */
export class HadronboxApiError extends HadronboxError {
  readonly status: number;
  readonly operationId: string;
  readonly code: ApiErrorCode | undefined;
  /** HTTP reason phrase from the envelope (`error`). */
  readonly error: string | undefined;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  /** From `Retry-After` (or `details.retryAfterSeconds`), when the server sent one. */
  readonly retryAfterSeconds: number | undefined;
  /** `X-Request-Id` answer header; quote it to support. */
  readonly requestId: string | undefined;
  /** Parsed JSON body (or text) as received. */
  readonly body: unknown;

  constructor(init: ApiErrorInit) {
    super(init.message);
    this.name = 'HadronboxApiError';
    this.status = init.status;
    this.operationId = init.operationId;
    this.code = init.code;
    this.error = init.error;
    this.details = init.details;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.requestId = init.requestId;
    this.body = init.body;
  }
}

/** 429 (RATE_LIMITED, SANDBOX_HOST_BUSY, …) after the SDK's own retries were used up or the wait was too long. */
export class HadronboxRateLimitError extends HadronboxApiError {
  constructor(init: ApiErrorInit) {
    super(init);
    this.name = 'HadronboxRateLimitError';
  }
}
