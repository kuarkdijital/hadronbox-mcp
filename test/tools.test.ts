import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiError, FakeApi, machine, mcp, ok, sse, TEST_API_KEY } from './helpers.js';

/** F6: every MCP tool against a fake hadronbox API (real HTTP on 127.0.0.1, the bundled SDK in between). */

const api = new FakeApi();
beforeAll(() => api.start());
afterAll(() => api.stop());
beforeEach(() => api.reset());

describe('requests the SDK sends for the MCP server', () => {
  it('bearer key, English error messages, an hadronbox-mcp User-Agent suffix', async () => {
    api.on('GET', '/v1/sandboxes', (_req, res) =>
      ok(res, [machine()], {
        pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
        quota: { used: 1, limit: 2 },
      }),
    );
    const { init, call } = mcp(api.baseUrl);
    await init();
    const result = await call('list_machines', { status: 'running', limit: 5 });
    expect(result.isError).toBeUndefined();
    const [req] = api.seen;
    expect(req!.headers.authorization).toBe(`Bearer ${TEST_API_KEY}`);
    expect(req!.headers['accept-language']).toBe('en');
    expect(req!.headers['user-agent']).toMatch(/^hadronbox-sdk-ts\/\S+ hadronbox-mcp\/0\.1\.0$/);
    expect(req!.query.get('status')).toBe('running');
    expect(req!.query.get('limit')).toBe('5');
    expect(result.structuredContent).toEqual({
      machines: [
        {
          machine_id: 'm-1',
          name: 'agent-1',
          status: 'running',
          size: 'small',
          template: 'ubuntu-24.04',
          workspace: 'ephemeral',
          created_at: '2026-12-05T10:00:00.000Z',
        },
      ],
      pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
      quota: { used: 1, limit: 2 },
    });
    expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
  });

  it('without HADRONBOX_API_KEY every call is a tool error that names the variable (no request)', async () => {
    const { init, call } = mcp(api.baseUrl, { apiKey: undefined });
    await init();
    const result = await call('list_machines');
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('HADRONBOX_API_KEY is not set');
    expect(api.seen).toHaveLength(0);
  });
});

describe('create_machine / create_from_snapshot', () => {
  it('maps the arguments to POST /v1/sandboxes and waits while the machine is creating', async () => {
    api.on('POST', '/v1/sandboxes', (_req, res) => ok(res, machine({ status: 'creating' }), {}, 201));
    let polls = 0;
    api.on('GET', '/v1/sandboxes/m-1', (_req, res) => {
      polls += 1;
      ok(res, machine({ status: polls < 2 ? 'creating' : 'running' }));
    });
    const { init, call } = mcp(api.baseUrl);
    await init();
    const result = await call('create_machine', {
      name: 'agent-1',
      size: 'medium',
      template: 'ubuntu-24.04',
      tools: ['node', 'python'],
    });
    expect(result.isError).toBeUndefined();
    expect(api.seen[0]!.body).toEqual({
      name: 'agent-1',
      size: 'medium',
      templateCode: 'ubuntu-24.04',
      tools: ['node', 'python'],
    });
    expect(polls).toBe(2);
    expect(result.structuredContent).toMatchObject({ machine: { machine_id: 'm-1', status: 'running' } });
    expect(result.content[0]!.text).toContain('The machine is running');
  });

  it('wait_until_running false returns at once; a machine still creating after the wait is reported as such', async () => {
    api.on('POST', '/v1/sandboxes', (_req, res) => ok(res, machine({ status: 'creating' }), {}, 201));
    api.on('GET', '/v1/sandboxes/m-1', (_req, res) => ok(res, machine({ status: 'creating' })));
    const { init, call } = mcp(api.baseUrl);
    await init();
    const quick = await call('create_machine', { name: 'agent-1', wait_until_running: false });
    expect(api.seen.filter((r) => r.method === 'GET')).toHaveLength(0);
    expect(quick.content[0]!.text).toContain('still starting');

    let clock = 0;
    const slow = mcp(api.baseUrl, { now: () => (clock += 60_000) });
    await slow.init();
    const waited = await slow.call('create_machine', { name: 'agent-1' });
    expect(waited.content[0]!.text).toContain('still starting');
  });

  it('create_from_snapshot sends snapshotId and no template', async () => {
    api.on('POST', '/v1/sandboxes', (_req, res) => ok(res, machine({ sourceSnapshotId: 's-1' }), {}, 201));
    const { init, call } = mcp(api.baseUrl);
    await init();
    const result = await call('create_from_snapshot', { snapshot_id: 's-1', name: 'from-snap', size: 'large' });
    expect(result.isError).toBeUndefined();
    expect(api.seen[0]!.body).toEqual({ name: 'from-snap', snapshotId: 's-1', size: 'large' });
  });
});

describe('exec', () => {
  it('runs the command with the timeout, asks for exact output and returns exit code, stdout and stderr', async () => {
    api.on('POST', '/v1/sandboxes/m-1/exec', (_req, res) => ok(res, { executionId: 'e-1', pid: 7 }, {}, 202));
    api.on('GET', '/v1/sandboxes/m-1/executions/e-1/output', (_req, res) =>
      sse(
        res,
        [
          ['stdout', 'line 1\n'],
          ['stderr', 'warn: a literal \\n stays\n'],
          ['stdout', 'line 2\n'],
          ['exit', '3'],
        ],
        'json',
      ),
    );
    const { init, call } = mcp(api.baseUrl);
    await init();
    const result = await call('exec', { machine_id: 'm-1', command: 'npm test', timeout_seconds: 30 });
    expect(api.seen[0]!.body).toEqual({ command: 'npm test', timeoutMs: 30_000 });
    expect(api.seen[1]!.headers['x-sse-data-encoding']).toBe('json');
    expect(api.seen[0]!.headers['x-sse-data-encoding']).toBeUndefined();
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      execution_id: 'e-1',
      exit_code: 3,
      timed_out: false,
      stdout: 'line 1\nline 2\n',
      stderr: 'warn: a literal \\n stays\n',
      truncated: false,
    });
    expect(result.content[0]!.text).toMatch(/^exit_code: 3\n--- stdout ---\nline 1\nline 2\n/);
  });

  it('reads the older escaped stream form when the API does not confirm json; default timeout 120 s', async () => {
    api.on('POST', '/v1/sandboxes/m-1/exec', (_req, res) => ok(res, { executionId: 'e-2' }, {}, 202));
    api.on('GET', '/v1/sandboxes/m-1/executions/e-2/output', (_req, res) =>
      sse(
        res,
        [
          ['stdout', 'a\nb'],
          ['exit', '0'],
        ],
        'escaped',
      ),
    );
    const { init, call } = mcp(api.baseUrl);
    await init();
    const result = await call('exec', { machine_id: 'm-1', command: 'printf "a\\nb"' });
    expect(api.seen[0]!.body).toEqual({ command: 'printf "a\\nb"', timeoutMs: 120_000 });
    expect(result.structuredContent).toMatchObject({ exit_code: 0, stdout: 'a\nb', stderr: '' });
    expect(result.content[0]!.text).toContain('--- stderr ---\n(empty)');
  });

  it('shortens long output in the middle and says how much was left out', async () => {
    const big = `${'A'.repeat(5000)}${'B'.repeat(20_000)}${'C'.repeat(5000)}`;
    api.on('POST', '/v1/sandboxes/m-1/exec', (_req, res) => ok(res, { executionId: 'e-3' }, {}, 202));
    api.on('GET', '/v1/sandboxes/m-1/executions/e-3/output', (_req, res) =>
      sse(
        res,
        [
          ['stdout', big],
          ['exit', '0'],
        ],
        'json',
      ),
    );
    const { init, call } = mcp(api.baseUrl);
    await init();
    const result = await call('exec', { machine_id: 'm-1', command: 'cat big', max_output_chars: 4000 });
    const stdout = result.structuredContent!.stdout as string;
    expect(result.structuredContent!.truncated).toBe(true);
    expect(stdout.startsWith('A'.repeat(1000))).toBe(true);
    expect(stdout.endsWith('C'.repeat(3000))).toBe(true);
    expect(stdout).toContain('[... 26000 characters omitted ...]');
  });

  it('a stream that ends without an exit event is an error that keeps the execution id', async () => {
    api.on('POST', '/v1/sandboxes/m-1/exec', (_req, res) => ok(res, { executionId: 'e-4' }, {}, 202));
    api.on('GET', '/v1/sandboxes/m-1/executions/e-4/output', (_req, res) => sse(res, [['stdout', 'x']], 'json'));
    const { init, call } = mcp(api.baseUrl);
    await init();
    const result = await call('exec', { machine_id: 'm-1', command: 'sleep 1' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('execution e-4');
  });
});

describe('files, lifecycle, snapshots, ports', () => {
  it('read_file and write_file use the workspace-relative path', async () => {
    api.on('GET', '/v1/sandboxes/m-1/files', (req, res) => ok(res, { path: req.query.get('path'), content: 'hello' }));
    api.on('PUT', '/v1/sandboxes/m-1/files', (req, res) =>
      ok(res, { path: req.query.get('path'), bytesWritten: (req.body as { content: string }).content.length }),
    );
    const { init, call } = mcp(api.baseUrl);
    await init();
    const read = await call('read_file', { machine_id: 'm-1', path: 'src/a.ts' });
    expect(read.content[0]!.text).toBe('hello');
    expect(read.structuredContent).toEqual({ path: 'src/a.ts', content: 'hello', truncated: false });
    const write = await call('write_file', { machine_id: 'm-1', path: 'run.sh', content: 'echo hi\n' });
    expect(api.seen[1]!.body).toEqual({ content: 'echo hi\n' });
    expect(write.content[0]!.text).toBe('Wrote 8 bytes to run.sh.');
  });

  it('pause_machine, resume_machine and (with --allow-delete) delete_machine', async () => {
    api.on('POST', '/v1/sandboxes/m-1/pause', (_req, res) =>
      ok(res, machine({ status: 'paused', pausedReason: 'user' })),
    );
    api.on('POST', '/v1/sandboxes/m-1/resume', (_req, res) => ok(res, machine()));
    api.on('POST', '/v1/sandboxes/m-1/destroy', (_req, res) => ok(res, machine({ status: 'stopped' })));
    const { init, call } = mcp(api.baseUrl, { allowDelete: true });
    await init();
    expect((await call('pause_machine', { machine_id: 'm-1' })).structuredContent).toMatchObject({
      machine: { status: 'paused', paused_reason: 'user' },
    });
    expect((await call('resume_machine', { machine_id: 'm-1' })).structuredContent).toMatchObject({
      machine: { status: 'running' },
    });
    const deleted = await call('delete_machine', { machine_id: 'm-1' });
    expect(deleted.content[0]!.text).toBe('Deleted machine agent-1 (m-1).');
    expect(api.seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /v1/sandboxes/m-1/pause',
      'POST /v1/sandboxes/m-1/resume',
      'POST /v1/sandboxes/m-1/destroy',
    ]);
  });

  it('list_snapshots and expose_port', async () => {
    api.on('GET', '/v1/snapshots', (_req, res) =>
      ok(
        res,
        [
          {
            snapshotId: 's-1',
            name: 'base',
            status: 'ready',
            templateCode: 'ubuntu-24.04',
            createdAt: '2026-12-01T00:00:00.000Z',
            readyAt: '2026-12-01T00:01:00.000Z',
          },
        ],
        { pagination: { page: 1, limit: 20, total: 1, totalPages: 1 } },
      ),
    );
    api.on('POST', '/v1/sandboxes/m-1/ports', (req, res) =>
      ok(
        res,
        {
          id: 'p-1',
          port: (req.body as { port: number }).port,
          url: 'https://3000-abc.hbox.tr',
          access: 'private',
          autoWake: true,
          blocked: false,
          label: null,
          sandboxId: 'm-1',
          createdAt: '2026-12-05T10:00:00.000Z',
        },
        {},
        201,
      ),
    );
    const { init, call } = mcp(api.baseUrl);
    await init();
    const snaps = await call('list_snapshots', { status: 'ready' });
    expect(api.seen[0]!.query.get('status')).toBe('ready');
    expect(snaps.structuredContent).toMatchObject({ snapshots: [{ snapshot_id: 's-1', status: 'ready' }] });
    const port = await call('expose_port', { machine_id: 'm-1', port: 3000 });
    expect(api.seen[1]!.body).toEqual({ port: 3000 });
    expect(port.content[0]!.text).toContain('Preview URL: https://3000-abc.hbox.tr');
  });
});

describe('error mapping (the model gets an actionable tool error, never a protocol error)', () => {
  async function failing(status: number, code: string, details?: Record<string, unknown>, headers = {}) {
    api.on('GET', '/v1/sandboxes', (_req, res) => {
      res.setHeader('x-request-id', 'req-err');
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v as string);
      apiError(res, status, code, 'server message', details);
    });
    const { init, call } = mcp(api.baseUrl);
    await init();
    return call('list_machines');
  }

  it('403 INSUFFICIENT_SCOPE names the missing scope and says not to retry', async () => {
    const result = await failing(403, 'INSUFFICIENT_SCOPE', { requiredScope: 'machines:read' });
    expect(result.isError).toBe(true);
    const text = result.content[0]!.text;
    expect(text).toContain('Error INSUFFICIENT_SCOPE (HTTP 403): server message');
    expect(text).toContain('missing the scope "machines:read" (tool list_machines)');
    expect(text).toContain('Do not retry');
    expect(result.structuredContent).toMatchObject({
      error: { code: 'INSUFFICIENT_SCOPE', status: 403, details: { requiredScope: 'machines:read' } },
    });
  });

  it('402 CREDIT_INSUFFICIENT shows balance and need in TL', async () => {
    const result = await failing(402, 'CREDIT_INSUFFICIENT', {
      balanceKurus: 120,
      requiredKurus: '250',
      reason: 'machine_create',
    });
    expect(result.content[0]!.text).toContain('Balance 1.20 TL, needed 2.50 TL. Do not retry');
  });

  it('401 INVALID_API_KEY, 404 SANDBOX_NOT_FOUND, 409 INVALID_STATE, 429, 5xx and unknown codes', async () => {
    expect((await failing(401, 'INVALID_API_KEY')).content[0]!.text).toContain('invalid, expired or revoked');
    api.reset();
    expect((await failing(404, 'SANDBOX_NOT_FOUND')).content[0]!.text).toContain('Call list_machines');
    api.reset();
    expect((await failing(409, 'INVALID_STATE')).content[0]!.text).toContain('resume_machine');
    api.reset();
    expect((await failing(429, 'RATE_LIMITED', undefined, { 'retry-after': '120' })).content[0]!.text).toContain(
      'Wait 120 seconds',
    );
    api.reset();
    const unknown = await failing(400, 'SOMETHING_NEW');
    expect(unknown.content[0]!.text).toBe('Error SOMETHING_NEW (HTTP 400): server message\nRequest id: req-test');
  });

  it('COMMAND_BLOCKED: a false positive suggests a script, a real block says not to work around it', async () => {
    const blocked = (hint: string, target: Record<string, unknown>) => {
      api.reset();
      api.on('POST', '/v1/sandboxes/m-1/exec', (_req, res) =>
        apiError(res, 400, 'COMMAND_BLOCKED', 'blocked', { reason: 'not_allowlisted', target, hint }),
      );
    };
    const { init, call } = mcp(api.baseUrl);
    await init();
    blocked('use_shell_or_script', { text: '12:00' });
    const fp = await call('exec', { machine_id: 'm-1', command: 'echo 12:00' });
    expect(fp.isError).toBe(true);
    expect(fp.content[0]!.text).toContain('Blocked part: "12:00". Reason: not_allowlisted.');
    expect(fp.content[0]!.text).toContain('write the command into a script with write_file');
    expect(fp.structuredContent).toMatchObject({
      error: {
        code: 'COMMAND_BLOCKED',
        details: { reason: 'not_allowlisted', target: { text: '12:00' }, hint: 'use_shell_or_script' },
      },
    });

    blocked('not_allowed', { text: '169.254.169.254', host: '169.254.169.254' });
    const real = await call('exec', { machine_id: 'm-1', command: 'curl http://169.254.169.254' });
    expect(real.content[0]!.text).toContain('(host 169.254.169.254)');
    expect(real.content[0]!.text).toContain('do not try to reach it another way');
    expect(real.content[0]!.text).not.toContain('write_file');
  });

  it('a connection failure is a tool error', async () => {
    const { init, call } = mcp('http://127.0.0.1:1/v1');
    await init();
    const result = await call('pause_machine', { machine_id: 'm-1' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^Could not reach the hadronbox API/);
  });

  it('invalid arguments are rejected before any request, with a message the model can fix', async () => {
    const { init, call } = mcp(api.baseUrl);
    await init();
    const cases: [string, Record<string, unknown>, string][] = [
      ['exec', { machine_id: 'm-1' }, 'command is required'],
      ['exec', { machine_id: 'm-1', command: 'ls', timeout_seconds: 4000 }, 'timeout_seconds must be at most 3600'],
      ['exec', { machine_id: 'm-1', command: 'ls', extra: 1 }, 'unknown argument "extra"'],
      ['create_machine', { name: 'x', tools: ['java'] }, 'name is shorter than 2'],
      ['create_machine', { name: 'ok-name', tools: ['java'] }, 'tools: "java" is not one of'],
      ['create_machine', { name: 'ok-name', tools: ['node', 'node'] }, 'tools must not repeat items'],
      ['create_machine', { name: 'ok-name', size: 'huge' }, 'size must be one of: small, medium, large'],
      ['expose_port', { machine_id: 'm-1', port: '3000' }, 'port must be an integer'],
      ['write_file', { machine_id: 'm-1', path: 'a', content: 5 }, 'content must be a string'],
      ['create_machine', { name: 'ok-name', wait_until_running: 'yes' }, 'must be true or false'],
    ];
    for (const [tool, args, message] of cases) {
      const result = await call(tool, args);
      expect(result.isError, tool).toBe(true);
      expect(result.content[0]!.text, JSON.stringify(args)).toContain(message);
    }
    expect(api.seen).toHaveLength(0);
  });
});
