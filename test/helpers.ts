import { randomBytes } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from '../src/main.js';
import type { McpServer } from '../src/server.js';

/** Fake API key of the test run (random, never a real credential). */
export const TEST_API_KEY = randomBytes(16).toString('hex');

/** A request the fake API received. */
export interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: IncomingMessage['headers'];
  readonly body: unknown;
}

export type Handler = (req: SeenRequest, res: ServerResponse) => void | Promise<void>;

/** Fake hadronbox API on 127.0.0.1: routes are "METHOD /v1/path" (path params as regex groups). */
export class FakeApi {
  readonly seen: SeenRequest[] = [];
  readonly #routes: { method: string; pattern: RegExp; handler: Handler }[] = [];
  readonly #server = createHttpServer((req, res) => void this.#handle(req, res));
  baseUrl = '';

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    const { port } = this.#server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}/v1`;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  reset(): void {
    this.seen.length = 0;
    this.#routes.length = 0;
  }

  on(method: string, path: string, handler: Handler): void {
    const pattern = new RegExp(`^${path.replace(/:\w+/g, '[^/]+')}$`);
    this.#routes.push({ method, pattern, handler });
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const seen: SeenRequest = {
      method: req.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      headers: req.headers,
      body: raw === '' ? undefined : (JSON.parse(raw) as unknown),
    };
    this.seen.push(seen);
    const route = this.#routes.find((r) => r.method === seen.method && r.pattern.test(seen.path));
    if (!route) {
      json(res, 404, { statusCode: 404, error: 'Not Found', code: 'NOT_FOUND', message: `no fake route ${seen.path}` });
      return;
    }
    await route.handler(seen, res);
  }
}

export function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req-test', ...headers });
  res.end(JSON.stringify(body));
}

export const ok = (res: ServerResponse, data: unknown, extra: Record<string, unknown> = {}, status = 200) =>
  json(res, status, { data, meta: { requestId: 'req-test' }, ...extra });

export function apiError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): void {
  json(res, status, { statusCode: status, error: 'Error', code, message, ...(details ? { details } : {}) });
}

/** SSE answer: `events` as [type, data]; `encoding` json = data as JSON strings (and the confirming header). */
export function sse(res: ServerResponse, events: readonly (readonly [string, string])[], encoding: 'json' | 'escaped') {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    ...(encoding === 'json' ? { 'x-sse-data-encoding': 'json' } : {}),
  });
  res.write(': ping\n\n');
  for (const [type, data] of events) {
    const encoded = encoding === 'json' ? JSON.stringify(data) : data.replace(/\n/g, '\\n');
    res.write(`event: ${type}\ndata: ${encoded}\n\n`);
  }
  res.end();
}

export function machine(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sandboxId: 'm-1',
    name: 'agent-1',
    status: 'running',
    statusReason: null,
    pausedReason: null,
    size: 'small',
    templateCode: 'ubuntu-24.04',
    workspace: 'ephemeral',
    createdAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:00:00.000Z',
    autoPause: true,
    deletedAt: null,
    diskMib: 10240,
    displayGeometry: null,
    goldenImage: 'ubuntu',
    idleTimeoutMinutes: 15,
    imageKind: 'terminal',
    imageTag: null,
    lastActiveAt: null,
    memoryMib: 2048,
    organizationId: 'org-1',
    ownerUserId: 'u-1',
    runningSince: null,
    source: { type: 'template' },
    sourceSnapshotId: null,
    vcpuCount: 2,
    workspaceRequestedSizeMib: null,
    workspaceSizeMib: null,
    ...overrides,
  };
}

export type Sent = Readonly<Record<string, unknown>>;

/** An MCP server wired to the fake API, collecting what it sends. */
export function mcp(
  baseUrl: string,
  options: { apiKey?: string | undefined; allowDelete?: boolean; now?: () => number } = {},
) {
  const sent: Sent[] = [];
  const logs: string[] = [];
  const server: McpServer = createServer(
    {
      apiKey: 'apiKey' in options ? options.apiKey : TEST_API_KEY,
      baseUrl,
      allowDelete: options.allowDelete ?? false,
    },
    {
      send: (message) => sent.push(message),
      log: (line) => logs.push(line),
      sleep: async () => undefined,
      ...(options.now ? { now: options.now } : {}),
    },
  );
  let nextId = 1;
  const request = async (method: string, params?: Record<string, unknown>) => {
    const id = nextId++;
    await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }));
    return sent.find((m) => m.id === id) as Sent;
  };
  const init = (protocolVersion = '2025-06-18') =>
    request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  /** tools/call → its result object. */
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await request('tools/call', { name, arguments: args });
    return reply.result as {
      content: { type: string; text: string }[];
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
  };
  return { server, sent, logs, request, init, call };
}
