import { nodeFs, nodePrompt, nodeStdin } from './io.js';
import { run } from './run.js';

const ac = new AbortController();
process.on('SIGINT', () => ac.abort());

const code = await run({
  argv: process.argv.slice(2),
  stdin: nodeStdin(),
  stdout: { write: (s) => void process.stdout.write(s) },
  stderr: { write: (s) => void process.stderr.write(s) },
  env: process.env,
  fs: nodeFs,
  fetch: (input, init) => globalThis.fetch(input, init),
  now: () => Date.now(),
  prompt: nodePrompt(),
  signal: ac.signal,
  stdoutTTY: Boolean(process.stdout.isTTY),
  stderrTTY: Boolean(process.stderr.isTTY),
  ...(process.stdout.columns ? { columns: process.stdout.columns } : {}),
});
process.exitCode = code;
// Flush stdout before leaving (a watcher or socket may still hold the loop open).
process.stdout.write('', () => process.exit(code));
