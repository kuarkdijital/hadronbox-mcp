import type { HadronboxClient } from './sdk.js';

/**
 * Request header for exact output (every SSE `data` is a JSON string). An API that does not know it ignores it and
 * does not echo it back; the reader then decodes the older `escaped` form (line breaks written as the two characters
 * `\n`). Same contract as the CLI (`hb exec`).
 */
export const SSE_DATA_ENCODING_HEADER = 'x-sse-data-encoding';
type Encoding = 'escaped' | 'json';

export interface ExecEvent {
  readonly type: string;
  readonly data: string;
}

function decodeData(raw: string, encoding: Encoding): string {
  if (encoding === 'escaped') return raw.replace(/\\n/g, '\n');
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'string' ? value : raw;
  } catch {
    return raw;
  }
}

/** `text/event-stream` body → events; comment lines (the 15 s `: ping` heartbeat) are skipped. */
export async function* readEvents(
  body: ReadableStream<Uint8Array> | null,
  encoding: Encoding,
): AsyncGenerator<ExecEvent> {
  if (body === null) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let type = 'message';
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line === '') {
          if (data.length > 0) yield { type, data: decodeData(data.join('\n'), encoding) };
          type = 'message';
          data = [];
        } else if (line.startsWith('event:')) {
          type = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
        newline = buffer.indexOf('\n');
      }
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * Keeps the start and the end of a long output (the end usually holds the error) and counts what was dropped, so a
 * tool result never floods the model's context.
 */
export class OutputBuffer {
  readonly #headLimit: number;
  readonly #tailLimit: number;
  #head = '';
  #tail = '';
  #dropped = 0;

  constructor(maxChars: number) {
    this.#headLimit = Math.floor(maxChars / 4);
    this.#tailLimit = maxChars - this.#headLimit;
  }

  push(chunk: string): void {
    if (this.#head.length < this.#headLimit) {
      const room = this.#headLimit - this.#head.length;
      this.#head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    if (chunk === '') return;
    this.#tail += chunk;
    if (this.#tail.length > this.#tailLimit * 2) this.#trim();
  }

  #trim(): void {
    const extra = this.#tail.length - this.#tailLimit;
    if (extra > 0) {
      this.#tail = this.#tail.slice(extra);
      this.#dropped += extra;
    }
  }

  get truncated(): boolean {
    this.#trim();
    return this.#dropped > 0;
  }

  toString(): string {
    this.#trim();
    if (this.#dropped === 0) return this.#head + this.#tail;
    return `${this.#head}\n[... ${this.#dropped} characters omitted ...]\n${this.#tail}`;
  }
}

export interface ExecOutcome {
  readonly executionId: string;
  /** null when the command did not finish within the timeout (it was cancelled in the machine). */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

export interface ExecOptions {
  readonly timeoutSeconds: number;
  readonly maxOutputChars: number;
  /** Aborted when the MCP client cancels the call: the command is then stopped in the machine too. */
  readonly signal?: AbortSignal;
  /** Extra wait on top of the server-side timeout before the client gives up (tests shorten it). */
  readonly graceMs?: number;
}

export class ExecStreamLostError extends Error {
  constructor(readonly executionId: string) {
    super(
      `the output stream ended before the command reported an exit code (execution ${executionId}); the command may still be running`,
    );
    this.name = 'ExecStreamLostError';
  }
}

const DEFAULT_GRACE_MS = 15_000;

/** Runs a command, collects its output and exit code; on timeout or cancel it stops the command in the machine. */
export async function runCommand(
  client: HadronboxClient,
  machineId: string,
  command: string,
  options: ExecOptions,
): Promise<ExecOutcome> {
  const { data: started } = await client.sandboxes.exec(
    machineId,
    { command, timeoutMs: options.timeoutSeconds * 1000 },
    { signal: options.signal },
  );
  const executionId = started.executionId;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    options.timeoutSeconds * 1000 + (options.graceMs ?? DEFAULT_GRACE_MS),
  );
  const onCancel = () => controller.abort();
  options.signal?.addEventListener('abort', onCancel, { once: true });

  const stdout = new OutputBuffer(options.maxOutputChars);
  const stderr = new OutputBuffer(options.maxOutputChars);
  let exitCode: number | null = null;
  let finished = false;
  try {
    const response = await client.sandboxes.streamOutput(machineId, executionId, { signal: controller.signal });
    const encoding: Encoding =
      response.headers.get(SSE_DATA_ENCODING_HEADER)?.trim().toLowerCase() === 'json' ? 'json' : 'escaped';
    for await (const event of readEvents(response.body, encoding)) {
      if (event.type === 'stdout') stdout.push(event.data);
      else if (event.type === 'stderr') stderr.push(event.data);
      else if (event.type === 'exit') {
        const parsed = Number(event.data.trim());
        exitCode = event.data.trim() !== '' && Number.isInteger(parsed) ? parsed : null;
        finished = true;
        break;
      } else if (event.type === 'error') break;
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onCancel);
  }

  if (!finished) {
    if (controller.signal.aborted) {
      // Timeout or client cancel: stop the process group in the machine (idempotent; best effort).
      await client.sandboxes.cancelExecution(machineId, executionId).catch(() => undefined);
      if (!timedOut) throw options.signal?.reason ?? new Error('cancelled');
    } else {
      throw new ExecStreamLostError(executionId);
    }
  }
  return {
    executionId,
    exitCode,
    timedOut: !finished,
    stdout: stdout.toString(),
    stderr: stderr.toString(),
    truncated: stdout.truncated || stderr.truncated,
  };
}
