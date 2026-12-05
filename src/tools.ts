import { runCommand } from './exec.js';
import { okResult, ToolInputError, type ToolResult } from './result.js';
import type { ObjectSchema, ToolArgs } from './schema.js';
import type { ExposedPort, HadronboxClient, Machine, Snapshot } from './sdk.js';

/** MCP tool annotations (protocol 2025-03-26+); hints for the client, not a security boundary. */
export interface ToolAnnotations {
  readonly title: string;
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

export interface ToolContext {
  /** Throws ToolInputError when HADRONBOX_API_KEY is missing. */
  readonly client: () => HadronboxClient;
  readonly signal?: AbortSignal;
  /** Wait between status polls while a machine starts (tests pass a fake). */
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ObjectSchema;
  readonly annotations: ToolAnnotations;
  /** API key scope the tool needs (x-hadronbox-scope of the operations it calls). */
  readonly scopes: readonly string[];
  /** Listed only with --allow-delete / HADRONBOX_MCP_ALLOW_DELETE=1. */
  readonly requiresAllowDelete?: boolean;
  readonly handler: (args: ToolArgs, ctx: ToolContext) => Promise<ToolResult>;
}

/** Catalogue tool ids accepted by POST /v1/sandboxes (CreateSandboxDto.tools). */
export const MACHINE_TOOLS = [
  'node',
  'python',
  'go',
  'rust',
  'docker',
  'claude-code',
  'codex',
  'gemini-cli',
  'copilot-cli',
  'aider',
  'opencode',
] as const;

const SIZES = ['small', 'medium', 'large'] as const;
export const DEFAULT_EXEC_TIMEOUT_SECONDS = 120;
export const MAX_EXEC_TIMEOUT_SECONDS = 3600;
export const DEFAULT_MAX_OUTPUT_CHARS = 20_000;
const MAX_READ_CHARS = 100_000;
const START_WAIT_MS = 180_000;
const POLL_MS = 2_000;

const machineId = {
  type: 'string',
  description: 'Machine id (machine_id from create_machine or list_machines).',
  minLength: 1,
} as const;

const str = (args: ToolArgs, key: string): string | undefined => {
  const value = args[key];
  return typeof value === 'string' ? value : undefined;
};
const int = (args: ToolArgs, key: string): number | undefined => {
  const value = args[key];
  return typeof value === 'number' ? value : undefined;
};
const required = (args: ToolArgs, key: string): string => {
  const value = str(args, key);
  if (value === undefined) throw new ToolInputError(`${key} is required`);
  return value;
};

/** The fields of a machine an agent needs; the full record is mostly bookkeeping. */
export function machineSummary(machine: Machine): Record<string, unknown> {
  return {
    machine_id: machine.sandboxId,
    name: machine.name,
    status: machine.status,
    ...(machine.statusReason ? { status_reason: machine.statusReason } : {}),
    ...(machine.pausedReason ? { paused_reason: machine.pausedReason } : {}),
    size: machine.size,
    template: machine.templateCode,
    workspace: machine.workspace,
    created_at: machine.createdAt,
  };
}

function snapshotSummary(snapshot: Snapshot): Record<string, unknown> {
  return {
    snapshot_id: snapshot.snapshotId,
    name: snapshot.name,
    status: snapshot.status,
    template: snapshot.templateCode,
    created_at: snapshot.createdAt,
    ready_at: snapshot.readyAt,
  };
}

function portSummary(port: ExposedPort): Record<string, unknown> {
  return {
    port_id: port.id,
    port: port.port,
    url: port.url,
    access: port.access,
    auto_wake: port.autoWake,
    ...(port.label ? { label: port.label } : {}),
  };
}

/** Polls until the machine leaves `creating` (or the wait ends); returns the last state seen. */
async function waitUntilStarted(client: HadronboxClient, machine: Machine, ctx: ToolContext): Promise<Machine> {
  const deadline = ctx.now() + START_WAIT_MS;
  let current = machine;
  while (current.status === 'creating' && ctx.now() < deadline) {
    if (ctx.signal?.aborted) break;
    await ctx.sleep(POLL_MS);
    current = (await client.sandboxes.get(current.sandboxId, { signal: ctx.signal })).data;
  }
  return current;
}

async function createAndReport(
  ctx: ToolContext,
  body: Parameters<HadronboxClient['sandboxes']['create']>[0],
  wait: boolean,
): Promise<ToolResult> {
  const client = ctx.client();
  let machine = (await client.sandboxes.create(body, { signal: ctx.signal })).data;
  if (wait) machine = await waitUntilStarted(client, machine, ctx);
  const summary = machineSummary(machine);
  const note =
    machine.status === 'running'
      ? 'The machine is running; use exec, read_file and write_file with this machine_id. Files live under /workspace.'
      : machine.status === 'creating'
        ? 'The machine is still starting; check list_machines before using it.'
        : `The machine is ${machine.status}.`;
  return okResult({ machine: summary }, `${JSON.stringify(summary, null, 2)}\n${note}`);
}

const readOnly = (title: string): ToolAnnotations => ({
  title,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

export const TOOLS: readonly ToolDefinition[] = [
  {
    name: 'create_machine',
    description:
      'Create a new hadronbox sandbox machine (a Linux VM with a /workspace directory) and wait until it is running. Returns its machine_id. Machines cost credits while running; reuse an existing one (list_machines) when you can.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Unique machine name: 2-40 lowercase letters, digits and dashes, starting with a letter or digit, e.g. "agent-task-1".',
          minLength: 2,
          maxLength: 40,
        },
        template: { type: 'string', description: 'Template code; omit for the default image.', minLength: 1 },
        size: {
          type: 'string',
          enum: SIZES,
          description: 'small (2 vCPU / 2 GiB, default), medium (2 vCPU / 4 GiB) or large (4 vCPU / 8 GiB).',
        },
        tools: {
          type: 'array',
          items: { type: 'string', enum: MACHINE_TOOLS },
          uniqueItems: true,
          maxItems: MACHINE_TOOLS.length,
          description: 'Tools installed in the background after boot, e.g. ["node", "python"].',
        },
        wait_until_running: {
          type: 'boolean',
          default: true,
          description: 'Wait up to 3 minutes for the machine to start (default true).',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Create machine',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    scopes: ['machines:create', 'machines:read'],
    handler: (args, ctx) => {
      const template = str(args, 'template');
      const size = str(args, 'size') as (typeof SIZES)[number] | undefined;
      const tools = args.tools as (typeof MACHINE_TOOLS)[number][] | undefined;
      return createAndReport(
        ctx,
        {
          name: required(args, 'name'),
          ...(template ? { templateCode: template } : {}),
          ...(size ? { size } : {}),
          ...(tools && tools.length > 0 ? { tools } : {}),
        },
        args.wait_until_running !== false,
      );
    },
  },
  {
    name: 'list_machines',
    description:
      'List the sandbox machines of the account with their machine_id, name and status (running, paused, creating, stopped, error), plus the machine quota.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['creating', 'running', 'paused', 'stopped', 'error'],
          description: 'Only machines in this status.',
        },
        search: { type: 'string', description: 'Filter by name.', minLength: 1 },
        page: { type: 'integer', minimum: 1, description: 'Page number (default 1).' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Machines per page (default 20).' },
      },
      required: [],
      additionalProperties: false,
    },
    annotations: readOnly('List machines'),
    scopes: ['machines:read'],
    handler: async (args, ctx) => {
      const status = str(args, 'status') as 'creating' | 'running' | 'paused' | 'stopped' | 'error' | undefined;
      const search = str(args, 'search');
      const page = int(args, 'page');
      const limit = int(args, 'limit');
      const result = await ctx.client().sandboxes.list(
        {
          ...(status ? { status } : {}),
          ...(search ? { search } : {}),
          ...(page ? { page } : {}),
          ...(limit ? { limit } : {}),
        },
        { signal: ctx.signal },
      );
      return okResult({
        machines: result.data.map(machineSummary),
        pagination: result.pagination,
        quota: result.quota,
      });
    },
  },
  {
    name: 'exec',
    description:
      'Run a shell command line in a running machine and return its exit code, stdout and stderr. Project files live under /workspace (start with "cd /workspace && ..."). Long output is shortened in the middle. The command is stopped when timeout_seconds passes. No stdin; for multi-line programs write a script with write_file first.',
    inputSchema: {
      type: 'object',
      properties: {
        machine_id: machineId,
        command: { type: 'string', description: 'Shell command, e.g. "npm test".', minLength: 1, maxLength: 4000 },
        timeout_seconds: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_EXEC_TIMEOUT_SECONDS,
          default: DEFAULT_EXEC_TIMEOUT_SECONDS,
          description: `Stop the command after this many seconds (default ${DEFAULT_EXEC_TIMEOUT_SECONDS}, max ${MAX_EXEC_TIMEOUT_SECONDS}).`,
        },
        max_output_chars: {
          type: 'integer',
          minimum: 1000,
          maximum: 200_000,
          default: DEFAULT_MAX_OUTPUT_CHARS,
          description: `Keep at most this many characters of stdout and of stderr (default ${DEFAULT_MAX_OUTPUT_CHARS}).`,
        },
      },
      required: ['machine_id', 'command'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Run command',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    scopes: ['machines:exec'],
    handler: async (args, ctx) => {
      const timeoutSeconds = int(args, 'timeout_seconds') ?? DEFAULT_EXEC_TIMEOUT_SECONDS;
      const outcome = await runCommand(ctx.client(), required(args, 'machine_id'), required(args, 'command'), {
        timeoutSeconds,
        maxOutputChars: int(args, 'max_output_chars') ?? DEFAULT_MAX_OUTPUT_CHARS,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      const head = outcome.timedOut
        ? `timed out after ${timeoutSeconds} s (the command was stopped)`
        : `exit_code: ${outcome.exitCode ?? 'unknown'}`;
      const text = [
        head,
        '--- stdout ---',
        outcome.stdout === '' ? '(empty)' : outcome.stdout,
        '--- stderr ---',
        outcome.stderr === '' ? '(empty)' : outcome.stderr,
      ].join('\n');
      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          execution_id: outcome.executionId,
          exit_code: outcome.exitCode,
          timed_out: outcome.timedOut,
          stdout: outcome.stdout,
          stderr: outcome.stderr,
          truncated: outcome.truncated,
        },
        ...(outcome.timedOut ? { isError: true } : {}),
      };
    },
  },
  {
    name: 'read_file',
    description:
      'Read a UTF-8 text file from a running machine. path is relative to /workspace (e.g. "src/index.ts"); it cannot leave /workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        machine_id: machineId,
        path: { type: 'string', description: 'File path relative to /workspace.', minLength: 1, maxLength: 4096 },
      },
      required: ['machine_id', 'path'],
      additionalProperties: false,
    },
    annotations: readOnly('Read file'),
    scopes: ['machines:exec'],
    handler: async (args, ctx) => {
      const { data } = await ctx
        .client()
        .sandboxes.readFile(required(args, 'machine_id'), { path: required(args, 'path') }, { signal: ctx.signal });
      const truncated = data.content.length > MAX_READ_CHARS;
      const content = truncated ? data.content.slice(0, MAX_READ_CHARS) : data.content;
      const text = truncated
        ? `${content}\n[... file shortened to ${MAX_READ_CHARS} of ${data.content.length} characters; use exec with head/tail/sed for the rest ...]`
        : content;
      return okResult({ path: data.path, content, truncated }, text);
    },
  },
  {
    name: 'write_file',
    description:
      'Create or replace a UTF-8 text file in a running machine. path is relative to /workspace; parent directories are created.',
    inputSchema: {
      type: 'object',
      properties: {
        machine_id: machineId,
        path: { type: 'string', description: 'File path relative to /workspace.', minLength: 1, maxLength: 4096 },
        content: { type: 'string', description: 'Full new file content.' },
      },
      required: ['machine_id', 'path', 'content'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Write file',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    scopes: ['machines:exec'],
    handler: async (args, ctx) => {
      const { data } = await ctx
        .client()
        .sandboxes.writeFile(
          required(args, 'machine_id'),
          { content: required(args, 'content') },
          { path: required(args, 'path') },
          { signal: ctx.signal },
        );
      return okResult(
        { path: data.path, bytes_written: data.bytesWritten },
        `Wrote ${data.bytesWritten} bytes to ${data.path}.`,
      );
    },
  },
  {
    name: 'pause_machine',
    description:
      'Pause a running machine: it stops using credits for compute and keeps its state; resume_machine continues it.',
    inputSchema: {
      type: 'object',
      properties: { machine_id: machineId },
      required: ['machine_id'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Pause machine',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    scopes: ['machines:manage'],
    handler: async (args, ctx) => {
      const { data } = await ctx.client().sandboxes.pause(required(args, 'machine_id'), { signal: ctx.signal });
      return okResult({ machine: machineSummary(data) });
    },
  },
  {
    name: 'resume_machine',
    description: 'Resume a paused machine so exec, read_file and write_file work again.',
    inputSchema: {
      type: 'object',
      properties: { machine_id: machineId },
      required: ['machine_id'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Resume machine',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    scopes: ['machines:manage'],
    handler: async (args, ctx) => {
      const { data } = await ctx.client().sandboxes.resume(required(args, 'machine_id'), { signal: ctx.signal });
      return okResult({ machine: machineSummary(data) });
    },
  },
  {
    name: 'delete_machine',
    description:
      'Delete a machine permanently. Its temporary disk is lost (a persistent /workspace volume is kept for the next machine). Only delete machines you created for this task.',
    inputSchema: {
      type: 'object',
      properties: { machine_id: machineId },
      required: ['machine_id'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Delete machine',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    scopes: ['machines:delete'],
    requiresAllowDelete: true,
    handler: async (args, ctx) => {
      const { data } = await ctx.client().sandboxes.destroy(required(args, 'machine_id'), { signal: ctx.signal });
      return okResult({ machine: machineSummary(data) }, `Deleted machine ${data.name} (${data.sandboxId}).`);
    },
  },
  {
    name: 'list_snapshots',
    description:
      'List the saved machine snapshots (snapshot_id, name, status). A "ready" snapshot can start a new machine with create_from_snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['pending', 'creating', 'ready', 'failed'],
          description: 'Only snapshots in this status.',
        },
        search: { type: 'string', description: 'Filter by name.', minLength: 1 },
        page: { type: 'integer', minimum: 1, description: 'Page number (default 1).' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Snapshots per page (default 20).' },
      },
      required: [],
      additionalProperties: false,
    },
    annotations: readOnly('List snapshots'),
    scopes: ['snapshots:read'],
    handler: async (args, ctx) => {
      const status = str(args, 'status') as 'pending' | 'creating' | 'ready' | 'failed' | undefined;
      const search = str(args, 'search');
      const page = int(args, 'page');
      const limit = int(args, 'limit');
      const result = await ctx.client().snapshots.list(
        {
          ...(status ? { status } : {}),
          ...(search ? { search } : {}),
          ...(page ? { page } : {}),
          ...(limit ? { limit } : {}),
        },
        { signal: ctx.signal },
      );
      return okResult({ snapshots: result.data.map(snapshotSummary), pagination: result.pagination });
    },
  },
  {
    name: 'create_from_snapshot',
    description:
      'Create a new machine from a ready snapshot (its files and installed tools included) and wait until it is running.',
    inputSchema: {
      type: 'object',
      properties: {
        snapshot_id: { type: 'string', description: 'snapshot_id from list_snapshots.', minLength: 1 },
        name: { type: 'string', description: 'Unique name for the new machine (2-40 lowercase letters, digits, dashes).', minLength: 2, maxLength: 40 },
        size: { type: 'string', enum: SIZES, description: 'small (default), medium or large.' },
        wait_until_running: {
          type: 'boolean',
          default: true,
          description: 'Wait up to 3 minutes for the machine to start (default true).',
        },
      },
      required: ['snapshot_id', 'name'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Create machine from snapshot',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    scopes: ['machines:create', 'machines:read'],
    handler: (args, ctx) => {
      const size = str(args, 'size') as (typeof SIZES)[number] | undefined;
      return createAndReport(
        ctx,
        { name: required(args, 'name'), snapshotId: required(args, 'snapshot_id'), ...(size ? { size } : {}) },
        args.wait_until_running !== false,
      );
    },
  },
  {
    name: 'expose_port',
    description:
      'Expose a TCP port of a machine (e.g. a dev server on 3000) at a private https preview URL. Only signed-in members of the account (or holders of a preview token) can open it.',
    inputSchema: {
      type: 'object',
      properties: {
        machine_id: machineId,
        port: {
          type: 'integer',
          minimum: 1,
          maximum: 65_535,
          description: 'TCP port the server listens on in the machine.',
        },
        label: { type: 'string', description: 'Optional label shown in the panel.', minLength: 1, maxLength: 64 },
      },
      required: ['machine_id', 'port'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Expose port',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    scopes: ['machines:manage'],
    handler: async (args, ctx) => {
      const port = int(args, 'port');
      if (port === undefined) throw new ToolInputError('port is required');
      const label = str(args, 'label');
      const { data } = await ctx
        .client()
        .ports.expose(required(args, 'machine_id'), { port, ...(label ? { label } : {}) }, { signal: ctx.signal });
      const summary = portSummary(data);
      return okResult({ port: summary }, `${JSON.stringify(summary, null, 2)}\nPreview URL: ${data.url}`);
    },
  },
];

/** The tools the server offers for a configuration (delete_machine only when explicitly allowed). */
export function availableTools(allowDelete: boolean): readonly ToolDefinition[] {
  return TOOLS.filter((tool) => allowDelete || !tool.requiresAllowDelete);
}
