import { errorResult, type ToolResult } from './result.js';
import { validateArgs } from './schema.js';
import type { ToolContext, ToolDefinition } from './tools.js';
import { MCP_VERSION } from './version.js';

/**
 * A minimal MCP server over newline-delimited JSON-RPC 2.0 (the stdio transport): initialize, ping, tools/list,
 * tools/call and notifications/cancelled. No runtime dependency (the published package is one bundled file).
 */

/** Newest first; the server answers with the client's version when it knows it, else with the newest. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;

type Id = string | number;
type Message = Readonly<Record<string, unknown>>;

export const SERVER_INSTRUCTIONS =
  'hadronbox gives you remote Linux sandbox machines. Typical flow: list_machines (reuse a running machine) or ' +
  'create_machine, then write_file / exec / read_file with its machine_id; files live under /workspace. ' +
  'Machines use credits while running: pause_machine when you are done for now. If a tool returns an error with a ' +
  'hint, follow the hint; errors marked "Do not retry" need the user.';

export interface ServerOptions {
  readonly tools: readonly ToolDefinition[];
  /** Builds the per-call context (the abort signal belongs to that call). */
  readonly context: (signal: AbortSignal) => ToolContext;
  readonly send: (message: Message) => void;
  readonly log?: (line: string) => void;
}

const isId = (value: unknown): value is Id =>
  typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));

function versionAtLeast(version: string, minimum: string): boolean {
  return version >= minimum;
}

export class McpServer {
  readonly #options: ServerOptions;
  readonly #byName: ReadonlyMap<string, ToolDefinition>;
  readonly #inFlight = new Map<Id, AbortController>();
  #protocolVersion: string = LATEST_PROTOCOL_VERSION;

  constructor(options: ServerOptions) {
    this.#options = options;
    this.#byName = new Map(options.tools.map((tool) => [tool.name, tool]));
  }

  /** Requests still running (bin.ts waits for them when stdin closes). */
  get pending(): number {
    return this.#inFlight.size;
  }

  /** One line from stdin. Never throws; every request gets exactly one answer. */
  async handleLine(line: string): Promise<void> {
    if (line.trim() === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.#error(null, JSONRPC_PARSE_ERROR, 'Parse error');
      return;
    }
    if (Array.isArray(parsed)) {
      // JSON-RPC batch (protocol 2025-03-26 allowed it): answered as one array.
      if (parsed.length === 0) {
        this.#error(null, JSONRPC_INVALID_REQUEST, 'Invalid Request: empty batch');
        return;
      }
      const replies: Message[] = [];
      await Promise.all(parsed.map((item) => this.#dispatch(item, (reply) => replies.push(reply))));
      if (replies.length > 0) this.#options.send(replies as unknown as Message);
      return;
    }
    await this.#dispatch(parsed, (reply) => this.#options.send(reply));
  }

  async #dispatch(raw: unknown, reply: (message: Message) => void): Promise<void> {
    if (raw === null || typeof raw !== 'object' || (raw as Message).jsonrpc !== '2.0') {
      reply(this.#errorMessage(null, JSONRPC_INVALID_REQUEST, 'Invalid Request'));
      return;
    }
    const message = raw as Message;
    const method = message.method;
    // A response from the client (we send no requests) is ignored.
    if (typeof method !== 'string') return;
    const hasId = 'id' in message;
    if (!hasId) {
      this.#notification(method, message.params);
      return;
    }
    const id = message.id;
    if (!isId(id)) {
      reply(this.#errorMessage(null, JSONRPC_INVALID_REQUEST, 'Invalid Request: id must be a string or a number'));
      return;
    }
    const params = (message.params ?? {}) as Message;
    if (typeof params !== 'object' || params === null || Array.isArray(params)) {
      reply(this.#errorMessage(id, JSONRPC_INVALID_PARAMS, 'Invalid params'));
      return;
    }
    try {
      switch (method) {
        case 'initialize':
          reply(this.#result(id, this.#initialize(params)));
          return;
        case 'ping':
          reply(this.#result(id, {}));
          return;
        case 'tools/list':
          reply(this.#result(id, { tools: this.#options.tools.map((tool) => this.#describe(tool)) }));
          return;
        case 'tools/call':
          await this.#call(id, params, reply);
          return;
        default:
          reply(this.#errorMessage(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`));
      }
    } catch (error) {
      this.#options.log?.(`internal error in ${method}: ${error instanceof Error ? error.message : String(error)}`);
      reply(this.#errorMessage(id, -32603, 'Internal error'));
    }
  }

  #notification(method: string, params: unknown): void {
    if (method === 'notifications/cancelled') {
      const requestId = (params as Message | undefined)?.requestId;
      if (isId(requestId)) this.#inFlight.get(requestId)?.abort(new Error('cancelled by the client'));
    }
    // notifications/initialized and anything else: nothing to do.
  }

  #initialize(params: Message): Message {
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    this.#protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : LATEST_PROTOCOL_VERSION;
    return {
      protocolVersion: this.#protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'hadronbox', title: 'hadronbox sandboxes', version: MCP_VERSION },
      instructions: SERVER_INSTRUCTIONS,
    };
  }

  #describe(tool: ToolDefinition): Message {
    const base: Record<string, unknown> = {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    };
    if (versionAtLeast(this.#protocolVersion, '2025-03-26')) base.annotations = tool.annotations;
    if (versionAtLeast(this.#protocolVersion, '2025-06-18')) base.title = tool.annotations.title;
    return base;
  }

  async #call(id: Id, params: Message, reply: (message: Message) => void): Promise<void> {
    const name = params.name;
    const tool = typeof name === 'string' ? this.#byName.get(name) : undefined;
    if (!tool) {
      reply(this.#errorMessage(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${String(name)}`));
      return;
    }
    const controller = new AbortController();
    this.#inFlight.set(id, controller);
    let result: ToolResult;
    try {
      const args = validateArgs(tool.inputSchema, params.arguments);
      result = await tool.handler(args, this.#options.context(controller.signal));
    } catch (error) {
      result = errorResult(error, tool.name);
    } finally {
      this.#inFlight.delete(id);
    }
    // A cancelled request gets no answer (MCP cancellation: the client has forgotten it).
    if (controller.signal.aborted) return;
    reply(this.#result(id, this.#shape(result)));
  }

  /** structuredContent exists from protocol 2025-06-18; older clients get the text only. */
  #shape(result: ToolResult): Message {
    if (versionAtLeast(this.#protocolVersion, '2025-06-18') || result.structuredContent === undefined)
      return { ...result };
    const { structuredContent: _omit, ...rest } = result;
    return rest;
  }

  #result(id: Id, result: Message): Message {
    return { jsonrpc: '2.0', id, result };
  }

  #errorMessage(id: Id | null, code: number, message: string): Message {
    return { jsonrpc: '2.0', id, error: { code, message } };
  }

  #error(id: Id | null, code: number, message: string): void {
    this.#options.send(this.#errorMessage(id, code, message));
  }
}
