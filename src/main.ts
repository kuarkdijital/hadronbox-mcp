import { HELP_TEXT, parseArgs, type ServerConfig } from './config.js';
import { SSE_DATA_ENCODING_HEADER } from './exec.js';
import { ToolInputError } from './result.js';
import { HadronboxClient, type FetchLike } from './sdk.js';
import { McpServer } from './server.js';
import { availableTools } from './tools.js';
import { MCP_VERSION } from './version.js';

/**
 * Adds the two request headers the MCP server needs on top of the SDK: English error messages (the model reads them)
 * and exact SSE output for exec. Everything else (auth, retries, timeouts) stays the SDK's.
 */
export function withServerHeaders(fetchImpl: FetchLike): FetchLike {
  return (input, init) => {
    const headers = new Headers(init.headers);
    headers.set('accept-language', 'en');
    if (/\/executions\/[^/]+\/output$/.test(new URL(input).pathname)) headers.set(SSE_DATA_ENCODING_HEADER, 'json');
    return fetchImpl(input, { ...init, headers });
  };
}

export interface ServerDeps {
  readonly fetch?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly send: (message: Readonly<Record<string, unknown>>) => void;
  readonly log: (line: string) => void;
}

/** The MCP server for a configuration; the API client is created on first use so a missing key is a tool error. */
export function createServer(config: ServerConfig, deps: ServerDeps): McpServer {
  let client: HadronboxClient | undefined;
  const getClient = (): HadronboxClient => {
    if (!config.apiKey) {
      throw new ToolInputError(
        'HADRONBOX_API_KEY is not set for the hadronbox MCP server. Ask the user to add it to the MCP server configuration (env).',
      );
    }
    client ??= new HadronboxClient({
      apiKey: config.apiKey,
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      fetch: withServerHeaders(deps.fetch ?? ((input, init) => fetch(input, init))),
      userAgentSuffix: `hadronbox-mcp/${MCP_VERSION}`,
      onWarning: deps.log,
    });
    return client;
  };
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  return new McpServer({
    tools: availableTools(config.allowDelete),
    context: (signal) => ({ client: getClient, signal, sleep, now }),
    send: deps.send,
    log: deps.log,
  });
}

export interface Io {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin: AsyncIterable<string>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** Runs until stdin ends; returns the process exit code. */
export async function main(io: Io): Promise<number> {
  const parsed = parseArgs(io.argv, io.env);
  if (parsed.kind === 'help') {
    io.stderr(HELP_TEXT);
    return 0;
  }
  if (parsed.kind === 'version') {
    io.stderr(`${MCP_VERSION}\n`);
    return 0;
  }
  if (parsed.kind === 'error') {
    io.stderr(`hadronbox-mcp: ${parsed.message}\n`);
    return 2;
  }
  const log = (line: string) => io.stderr(`hadronbox-mcp: ${line}\n`);
  if (!parsed.config.apiKey) log('HADRONBOX_API_KEY is not set; every tool call will return an error until it is.');
  const server = createServer(parsed.config, { send: (message) => io.stdout(`${JSON.stringify(message)}\n`), log });
  const running = new Set<Promise<void>>();
  for await (const line of io.stdin) {
    const task = server.handleLine(line).finally(() => running.delete(task));
    running.add(task);
  }
  await Promise.all(running);
  return 0;
}
