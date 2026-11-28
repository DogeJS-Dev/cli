/** Dispatcher: a pure function of the injected context. `cli.ts` only wires in the real process. */
import { DogeError } from '@dogejs/core';
import { BackendError } from '@dogejs/backends';
import { type CommandDef, parseCommandArgs, rejectSecretsOnArgv, renderHelp } from './args.js';
import { COMMANDS } from './commands/index.js';
import { type Ctx, CliError, EXIT } from './types.js';
import { jsonText, makeRunCtx } from './io.js';
import { Ui } from './ui.js';
import { VERSION } from './version.js';

const GUARD_CODES = new Set([
  'FEE_TOO_HIGH', 'FEE_TOO_LOW', 'DUST_OUTPUT', 'WRONG_NETWORK', 'NON_STANDARD', 'INSUFFICIENT_FUNDS', 'DUPLICATE_INPUT', 'UTXO_MISMATCH', 'UTXO_UNVERIFIED',
]);

export function topHelp(): string {
  const width = Math.max(...COMMANDS.map((c) => c.name.length)) + 2;
  return [
    `dogejs ${VERSION}: command-line tools for Dogecoin layer 1`,
    '',
    'See the README for project status.',
    '',
    'Usage: dogejs <command> [options]      dogejs <command> --help',
    '',
    'Commands:',
    ...COMMANDS.map((c) => `  ${c.name.padEnd(width)}${c.summary}`),
    '',
    'Safety defaults:',
    '  * The network is testnet. Mainnet needs --network mainnet and a typed confirmation (or --yes-mainnet).',
    '  * Spending commands are a dry run: nothing is sent unless you pass --broadcast.',
    '  * Secrets are never read from the command line: use --key-file, --key-env or --key-prompt.',
    '  * There is no default server: you give your own --esplora or --rpc URL.',
    '  * The server must be on the network you chose: its genesis block is checked before anything is read or sent.',
    '  * Files that this program did not build are fee-checked again before they are signed or sent.',
    '',
    'Output: colour and symbols appear only on a terminal. Piped output is plain ASCII. NO_COLOR, --no-color and --ascii turn them off.',
    '',
    'Exit codes: 0 ok, 1 failed, 2 usage, 3 refused by a safety rule, 4 invalid input file, 5 timeout, 6 partly done.',
    '',
  ].join('\n');
}

function groupHelp(group: string): string {
  const subs = COMMANDS.filter((c) => c.name.startsWith(group + ' '));
  return [`dogejs ${group} <command>`, '', ...subs.map((c) => `  ${c.name.padEnd(18)}${c.summary}`), '', `Use "dogejs ${group} <command> --help" for details.`, ''].join('\n');
}

function find(argv: string[]): { def: CommandDef; rest: string[] } | { group: string } | null {
  const two = argv.length >= 2 ? COMMANDS.find((c) => c.name === `${argv[0]} ${argv[1]}`) : undefined;
  if (two) return { def: two, rest: argv.slice(2) };
  const one = COMMANDS.find((c) => c.name === argv[0]);
  if (one) return { def: one, rest: argv.slice(1) };
  if (COMMANDS.some((c) => c.name.startsWith(`${argv[0]} `))) return { group: argv[0] as string };
  return null;
}

export async function run(base: Ctx): Promise<number> {
  const ctx = makeRunCtx(base);
  const argv = base.argv;
  const json = argv.includes('--json');
  try {
    rejectSecretsOnArgv(argv);
    if (argv.length === 0) {
      ctx.stderr.write(topHelp());
      return EXIT.USAGE;
    }
    const first = argv[0] as string;
    if (first === '--help' || first === '-h' || first === 'help') {
      ctx.stdout.write(topHelp());
      return EXIT.OK;
    }
    if (first === '--version' || first === '-v') {
      ctx.stdout.write(`${VERSION}\n`);
      return EXIT.OK;
    }
    const found = find(argv);
    if (!found) throw new CliError(EXIT.USAGE, 'USAGE', `Unknown command "${first}". Run "dogejs --help" for the list.`);
    if ('group' in found) {
      const wantsHelp = argv.includes('--help') || argv.includes('-h');
      (wantsHelp ? ctx.stdout : ctx.stderr).write(groupHelp(found.group));
      return wantsHelp ? EXIT.OK : EXIT.USAGE;
    }
    if (found.rest.includes('--help') || found.rest.includes('-h')) {
      ctx.stdout.write(renderHelp(found.def));
      return EXIT.OK;
    }
    return await found.def.run(ctx, parseCommandArgs(found.def, found.rest));
  } catch (e) {
    const ui = new Ui({ env: base.env, stdoutTTY: base.stderrTTY === true, stderrTTY: base.stderrTTY === true, columns: base.columns, noColorFlag: argv.includes('--no-color'), asciiFlag: argv.includes('--ascii') });
    return report(ctx, e, json, ui);
  }
}

function report(ctx: { stdout: { write(s: string): void }; stderr: { write(s: string): void } }, e: unknown, json: boolean, ui: Ui): number {
  let exitCode: number = EXIT.FAILURE;
  let code = 'ERROR';
  let message = e instanceof Error ? e.message : 'unexpected error';
  if (e instanceof CliError) {
    exitCode = e.exitCode;
    code = e.code;
  } else if (e instanceof DogeError) {
    code = e.code;
    exitCode = GUARD_CODES.has(e.code) ? EXIT.REFUSED : EXIT.INVALID_INPUT;
  } else if (e instanceof BackendError) {
    code = `BACKEND_${e.code}`;
    exitCode = e.code === 'WRONG_NETWORK' ? EXIT.REFUSED : EXIT.FAILURE;
  } else {
    message = `Unexpected error: ${message}`;
  }
  if (json) ctx.stdout.write(jsonText({ ok: false, error: { code, message } }) + '\n');
  else ctx.stderr.write(`${ui.paint('bad', 'error:')} ${message}\n`);
  return exitCode;
}
