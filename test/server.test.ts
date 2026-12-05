import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseArgs } from '../src/config.js';
import { readEvents, runCommand } from '../src/exec.js';
import { main } from '../src/main.js';
import { HadronboxClient } from '../src/sdk.js';
import { LATEST_PROTOCOL_VERSION } from '../src/server.js';
import { FakeApi, mcp, ok, TEST_API_KEY } from './helpers.js';

/** F6: the MCP stdio protocol layer (JSON-RPC 2.0, initialize negotiation, tools/list, cancellation). */

const api = new FakeApi();
beforeAll(() => api.start());
afterAll(() => api.stop());
beforeEach(() => api.reset());

describe('initialize and protocol versions', () => {
  it('answers with the client version it knows, else the newest; server info and tools capability', async () => {
    const known = mcp(api.baseUrl);
    const reply = await known.init('2025-03-26');
    expect(reply).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'hadronbox', version: '0.1.0' },
      },
    });
    expect((reply.result as { instructions: string }).instructions).toContain('list_machines');
    const unknown = mcp(api.baseUrl);
    expect(((await unknown.init('2099-01-01')).result as { protocolVersion: string }).protocolVersion).toBe(
      LATEST_PROTOCOL_VERSION,
    );
  });

  it('ping, unknown methods, parse errors, invalid requests and notifications', async () => {
    const { server, sent, request } = mcp(api.baseUrl);
    expect(await request('ping')).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    expect(await request('resources/list')).toMatchObject({ id: 2, error: { code: -32601 } });
    await server.handleLine('{not json');
    expect(sent.at(-1)).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    await server.handleLine(JSON.stringify({ id: 9, method: 'ping' }));
    expect(sent.at(-1)).toMatchObject({ id: null, error: { code: -32600 } });
    await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }));
    expect(sent.at(-1)).toMatchObject({ id: null, error: { code: -32600 } });
    const before = sent.length;
    await server.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 5, result: {} }));
    await server.handleLine('   ');
    expect(sent.length).toBe(before);
  });

  it('a batch gets one array answer', async () => {
    const { server, sent } = mcp(api.baseUrl);
    await server.handleLine(
      JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'nope' },
      ]),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual([
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'Method not found: nope' } },
    ]);
  });
});

describe('tools/list and tools/call', () => {
  it('delete_machine is listed only with --allow-delete; titles and annotations from 2025-06-18', async () => {
    const plain = mcp(api.baseUrl);
    await plain.init();
    const list = (await plain.request('tools/list')).result as { tools: Record<string, unknown>[] };
    expect(list.tools.map((t) => t.name)).toEqual([
      'create_machine',
      'list_machines',
      'exec',
      'read_file',
      'write_file',
      'pause_machine',
      'resume_machine',
      'list_snapshots',
      'create_from_snapshot',
      'expose_port',
    ]);
    expect(list.tools[2]).toMatchObject({ title: 'Run command', annotations: { destructiveHint: true } });

    const withDelete = mcp(api.baseUrl, { allowDelete: true });
    await withDelete.init();
    const names = ((await withDelete.request('tools/list')).result as { tools: { name: string }[] }).tools.map(
      (t) => t.name,
    );
    expect(names).toContain('delete_machine');
    const hidden = await plain.request('tools/call', { name: 'delete_machine', arguments: { machine_id: 'm-1' } });
    expect(hidden).toMatchObject({ error: { code: -32602, message: 'Unknown tool: delete_machine' } });
    expect(api.seen).toHaveLength(0);
  });

  it('protocol 2024-11-05: no annotations or title, and tool results carry text only', async () => {
    api.on('GET', '/v1/sandboxes', (_req, res) => ok(res, [], { pagination: {}, quota: {} }));
    const old = mcp(api.baseUrl);
    await old.init('2024-11-05');
    const tool = ((await old.request('tools/list')).result as { tools: Record<string, unknown>[] }).tools[0]!;
    expect(Object.keys(tool).sort()).toEqual(['description', 'inputSchema', 'name']);
    const result = await old.call('list_machines');
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ machines: [] });
  });

  it('notifications/cancelled stops a running exec in the machine and the request gets no answer', async () => {
    let cancelled = false;
    api.on('POST', '/v1/sandboxes/m-1/exec', (_req, res) => ok(res, { executionId: 'e-9' }, {}, 202));
    api.on('GET', '/v1/sandboxes/m-1/executions/e-9/output', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': ping\n\n');
    });
    api.on('POST', '/v1/sandboxes/m-1/executions/e-9/cancel', (_req, res) => {
      cancelled = true;
      ok(res, { cancelled: true });
    });
    const { server, sent, init } = mcp(api.baseUrl);
    await init();
    const call = server.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'x',
        method: 'tools/call',
        params: { name: 'exec', arguments: { machine_id: 'm-1', command: 'sleep 100' } },
      }),
    );
    while (!api.seen.some((r) => r.path.endsWith('/output'))) await new Promise((r) => setTimeout(r, 10));
    expect(server.pending).toBe(1);
    await server.handleLine(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'x' } }),
    );
    await call;
    expect(cancelled).toBe(true);
    expect(sent.some((m) => m.id === 'x')).toBe(false);
  });
});

describe('exec timeout', () => {
  it('a command that outlives timeout + grace is cancelled in the machine and reported as timed out', async () => {
    let cancelled = 0;
    api.on('POST', '/v1/sandboxes/m-1/exec', (_req, res) => ok(res, { executionId: 'e-t' }, {}, 202));
    api.on('GET', '/v1/sandboxes/m-1/executions/e-t/output', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: stdout\ndata: started\n\n');
    });
    api.on('POST', '/v1/sandboxes/m-1/executions/e-t/cancel', (_req, res) => {
      cancelled += 1;
      ok(res, { cancelled: true });
    });
    const client = new HadronboxClient({ apiKey: TEST_API_KEY, baseUrl: api.baseUrl });
    const outcome = await runCommand(client, 'm-1', 'sleep 100', {
      timeoutSeconds: 1,
      maxOutputChars: 1000,
      graceMs: 50,
    });
    expect(outcome).toMatchObject({ executionId: 'e-t', exitCode: null, timedOut: true, stdout: 'started' });
    expect(cancelled).toBe(1);
  });

  it('readEvents: CRLF lines, multi-line data, comments and a missing body', async () => {
    const body = new Response('event: stdout\r\ndata: a\r\ndata: b\r\n\r\n: ping\n\nevent: exit\ndata: 0\n\n').body;
    const events = [];
    for await (const e of readEvents(body, 'escaped')) events.push(e);
    expect(events).toEqual([
      { type: 'stdout', data: 'a\nb' },
      { type: 'exit', data: '0' },
    ]);
    const none = [];
    for await (const e of readEvents(null, 'json')) none.push(e);
    expect(none).toEqual([]);
  });
});

describe('command line and stdio', () => {
  it('parseArgs: flags, env switch, unknown arguments', () => {
    expect(parseArgs([], { HADRONBOX_API_KEY: ` ${TEST_API_KEY} ` })).toEqual({
      kind: 'run',
      config: { apiKey: TEST_API_KEY, baseUrl: undefined, allowDelete: false },
    });
    expect(parseArgs([], { HADRONBOX_MCP_ALLOW_DELETE: 'true' })).toMatchObject({ config: { allowDelete: true } });
    expect(parseArgs(['--allow-delete'], {})).toMatchObject({ config: { allowDelete: true } });
    expect(parseArgs(['--help'], {})).toEqual({ kind: 'help' });
    expect(parseArgs(['-v'], {})).toEqual({ kind: 'version' });
    expect(parseArgs(['--nope'], {})).toEqual({ kind: 'error', message: 'unknown argument: --nope (see --help)' });
  });

  it('main: JSON-RPC on stdout only, logs on stderr, waits for running calls when stdin ends', async () => {
    api.on('GET', '/v1/sandboxes', (_req, res) => ok(res, [], { pagination: {}, quota: {} }));
    const input = new PassThrough();
    const out: string[] = [];
    const err: string[] = [];
    const done = main({
      argv: [],
      env: { HADRONBOX_API_KEY: TEST_API_KEY, HADRONBOX_BASE_URL: api.baseUrl },
      stdin: createInterface({ input }),
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
    });
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })}\n`,
    );
    input.end(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_machines' } })}\n`,
    );
    expect(await done).toBe(0);
    const messages = out
      .join('')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { id: number });
    expect(messages.map((m) => m.id).sort()).toEqual([1, 2]);
    expect(err).toEqual([]);
  });

  it('main: --help and bad arguments print to stderr; a missing key is a warning', async () => {
    const run = async (argv: string[], env: Record<string, string> = {}) => {
      const err: string[] = [];
      const code = await main({
        argv,
        env,
        stdin: (async function* () {})(),
        stdout: () => undefined,
        stderr: (t) => err.push(t),
      });
      return { code, err: err.join('') };
    };
    expect(await run(['--help'])).toMatchObject({ code: 0, err: expect.stringContaining('HADRONBOX_API_KEY') });
    expect(await run(['--version'])).toEqual({ code: 0, err: '0.1.0\n' });
    expect(await run(['--x'])).toMatchObject({ code: 2 });
    expect((await run([])).err).toContain('HADRONBOX_API_KEY is not set');
  });
});
