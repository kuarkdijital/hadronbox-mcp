/** Server configuration from the environment and the command line (secrets are never printed). */
export interface ServerConfig {
  readonly apiKey: string | undefined;
  readonly baseUrl: string | undefined;
  /** delete_machine is listed only when this is on (`--allow-delete` or HADRONBOX_MCP_ALLOW_DELETE=1). */
  readonly allowDelete: boolean;
}

export type ParsedArgs =
  | { readonly kind: 'run'; readonly config: ServerConfig }
  | { readonly kind: 'help' }
  | { readonly kind: 'version' }
  | { readonly kind: 'error'; readonly message: string };

const TRUE = new Set(['1', 'true', 'yes', 'on']);

export function parseArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): ParsedArgs {
  let allowDelete = TRUE.has((env.HADRONBOX_MCP_ALLOW_DELETE ?? '').trim().toLowerCase());
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') return { kind: 'help' };
    if (arg === '--version' || arg === '-v') return { kind: 'version' };
    if (arg === '--allow-delete') allowDelete = true;
    else return { kind: 'error', message: `unknown argument: ${arg} (see --help)` };
  }
  const apiKey = env.HADRONBOX_API_KEY?.trim() || undefined;
  const baseUrl = env.HADRONBOX_BASE_URL?.trim() || undefined;
  return { kind: 'run', config: { apiKey, baseUrl, allowDelete } };
}

export const HELP_TEXT = `hadronbox-mcp: MCP server (stdio) for hadronbox.tr machines

Usage: npx -y @hadronbox/mcp [--allow-delete]

Environment:
  HADRONBOX_API_KEY            API key (required). Use a scoped key: machines:read + machines:exec
                               (+ machines:create, machines:manage, snapshots:read as needed).
  HADRONBOX_BASE_URL           API base URL (default https://api.hadronbox.tr/v1).
  HADRONBOX_MCP_ALLOW_DELETE   1 = also offer delete_machine (same as --allow-delete).

The server speaks MCP over stdin/stdout; logs go to stderr.
`;
