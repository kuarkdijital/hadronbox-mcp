import { HadronboxApiError, HadronboxConfigError, HadronboxConnectionError } from './sdk.js';

/** MCP `tools/call` result (text content; structuredContent for clients on protocol 2025-06-18 or later). */
export interface ToolResult {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
}

/** A tool call the server refuses before calling the API (bad arguments, missing API key). */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

export function okResult(structured: Readonly<Record<string, unknown>>, text?: string): ToolResult {
  return {
    content: [{ type: 'text', text: text ?? JSON.stringify(structured, null, 2) }],
    structuredContent: structured,
  };
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/** Kuruş (integer, may arrive as a string) → "12.50 TL". */
function lira(value: unknown): string | undefined {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? `${(n / 100).toFixed(2)} TL` : undefined;
}

/**
 * What the model should do next for an API error code. The wording is for the model: say whether a retry can help and
 * what to tell the user. `undefined` = the server message is enough.
 */
function hintFor(error: HadronboxApiError, tool: string): string | undefined {
  const details = record(error.details);
  switch (error.code) {
    case 'INSUFFICIENT_SCOPE': {
      const scope = str(details.requiredScope);
      return `The API key is missing the scope ${scope ? `"${scope}"` : 'this tool needs'} (tool ${tool}). Do not retry: ask the user for an API key with that scope (the API keys page of the hadronbox panel).`;
    }
    case 'INVALID_API_KEY':
    case 'UNAUTHENTICATED':
      return 'The API key is invalid, expired or revoked. Do not retry: ask the user to set a valid HADRONBOX_API_KEY.';
    case 'COMMAND_BLOCKED': {
      const target = record(details.target);
      const text = str(target.text);
      const host = str(target.host);
      const blocked = text ? ` Blocked part: "${text}"${host ? ` (host ${host})` : ''}.` : '';
      const reason = str(details.reason) ? ` Reason: ${String(details.reason)}.` : '';
      if (details.hint === 'use_shell_or_script') {
        return `The security scan refused the command; nothing ran.${blocked}${reason} If that part is not really a network address or path (for example a time like 12:00 or a port mapping), write the command into a script with write_file and run it with exec as "sh <script>".`;
      }
      return `The security scan refused the command; nothing ran.${blocked}${reason} This target is not allowed from a machine; do not try to reach it another way.`;
    }
    case 'CREDIT_INSUFFICIENT': {
      const balance = lira(details.balanceKurus);
      const required = lira(details.requiredKurus);
      const amounts = balance ? ` Balance ${balance}${required ? `, needed ${required}` : ''}.` : '';
      return `The account's credit balance is too low for this.${amounts} Do not retry: tell the user to top up their balance in the hadronbox panel.`;
    }
    case 'SANDBOX_NOT_FOUND':
      return 'No machine with this id is visible to the API key. Call list_machines to get a valid machine_id.';
    case 'SNAPSHOT_NOT_FOUND':
      return 'No snapshot with this id. Call list_snapshots to get a valid snapshot_id.';
    case 'SNAPSHOT_NOT_READY':
      return 'The snapshot is not ready yet. Check its status with list_snapshots and try again once it is "ready".';
    case 'INVALID_STATE':
      return 'The machine is not in a state that allows this (for example it is paused or still starting). Check list_machines; resume_machine wakes a paused machine.';
    case 'PLAN_LIMIT_MACHINES':
      return 'The machine limit of the package is reached. Reuse an existing machine (list_machines) or ask the user to remove one.';
    case 'NAME_TAKEN':
      return 'A machine with this name already exists. Pick another name or reuse that machine (list_machines).';
    case 'TEMPLATE_NOT_FOUND':
      return 'Unknown template. Leave template empty for the default image.';
    default:
      if (error.status === 429) {
        const wait = error.retryAfterSeconds;
        return `Rate limited. Wait ${wait !== undefined ? `${wait} seconds` : 'a little'} before trying again.`;
      }
      if (error.status >= 500) return 'Temporary server error. Trying again later may help.';
      return undefined;
  }
}

/** Any error thrown by a tool handler → an `isError` tool result the model can act on (never a protocol error). */
export function errorResult(error: unknown, tool: string): ToolResult {
  if (error instanceof ToolInputError) {
    return {
      content: [{ type: 'text', text: `Error: ${error.message}` }],
      structuredContent: { error: { code: 'INVALID_INPUT', message: error.message } },
      isError: true,
    };
  }
  if (error instanceof HadronboxApiError) {
    const hint = hintFor(error, tool);
    const code = error.code ?? 'HTTP_ERROR';
    const lines = [`Error ${code} (HTTP ${error.status}): ${error.message}`];
    if (hint) lines.push(`Hint: ${hint}`);
    if (error.requestId) lines.push(`Request id: ${error.requestId}`);
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: {
        error: {
          code,
          status: error.status,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
          ...(hint ? { hint } : {}),
          ...(error.requestId ? { requestId: error.requestId } : {}),
        },
      },
      isError: true,
    };
  }
  if (error instanceof HadronboxConfigError) {
    return errorResult(new ToolInputError(error.message), tool);
  }
  const connection = error instanceof HadronboxConnectionError;
  const message = connection
    ? `Could not reach the hadronbox API (${error.message}). Trying again later may help.`
    : `Unexpected error: ${error instanceof Error ? error.message : String(error)}`;
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { error: { code: connection ? 'CONNECTION_ERROR' : 'INTERNAL_ERROR', message } },
    isError: true,
  };
}
