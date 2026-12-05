// Checks what `npm publish` would upload: exactly the files below, the bin entry executable and starting with a
// shebang, and nothing else (no src, test, sdk, maps, .env, lockfile). Run after `npm run build`.
// Used by .github/workflows/ci.yml and .github/workflows/npm-publish.yml.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const BIN = 'dist/hadronbox-mcp.js';
const EXPECTED = ['LICENSE', 'README.md', BIN, 'package.json'];

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
// --ignore-scripts: dist/ is already built; prepack would only rebuild it.
const raw = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8' });
const [report] = JSON.parse(raw);
const files = report.files.map((file) => file.path).sort();

const problems = [];
if (report.name !== pkg.name || report.version !== pkg.version) {
  problems.push(`package ${report.name}@${report.version} != package.json ${pkg.name}@${pkg.version}`);
}
const missing = EXPECTED.filter((file) => !files.includes(file));
const extra = files.filter((file) => !EXPECTED.includes(file));
if (missing.length > 0) problems.push(`missing from the package: ${missing.join(', ')}`);
if (extra.length > 0) problems.push(`unexpected files in the package: ${extra.join(', ')}`);

const entry = report.files.find((file) => file.path === BIN);
if (entry && (entry.mode & 0o111) === 0) problems.push(`${BIN} is not executable`);
if (!readFileSync(new URL(`../${BIN}`, import.meta.url), 'utf8').startsWith('#!/usr/bin/env node\n')) {
  problems.push(`${BIN} does not start with "#!/usr/bin/env node"`);
}
if (JSON.stringify(pkg.bin) !== JSON.stringify({ 'hadronbox-mcp': BIN })) {
  problems.push(`bin must be exactly { "hadronbox-mcp": "${BIN}" }, got ${JSON.stringify(pkg.bin)}`);
}

if (problems.length > 0) {
  process.stderr.write(`npm pack check failed:\n- ${problems.join('\n- ')}\n`);
  process.exit(1);
}
process.stdout.write(`npm pack check ok: ${report.name}@${report.version}, ${files.length} files, ${report.size} bytes\n`);
