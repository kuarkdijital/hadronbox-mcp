import { createInterface } from 'node:readline';
import { main } from './main.js';

// stdout is the protocol channel: only JSON-RPC messages are written there; everything else goes to stderr.
const major = Number(process.versions.node.split('.')[0]);
if (major < 20) {
  process.stderr.write(`hadronbox-mcp needs Node.js 20 or later (found ${process.versions.node}).\n`);
  process.exit(1);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
main({
  argv: process.argv.slice(2),
  env: process.env,
  stdin: lines,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
}).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`hadronbox-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
