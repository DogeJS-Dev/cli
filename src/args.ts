/** Command-line parsing: option specs, help text and the "no secrets on the command line" guard. */
import { parseArgs } from 'node:util';
import { HDNode, decodeWif, englishWordlist, validateMnemonic } from '@dogejs/core';
import { type RunCtx, refused, usageError } from './types.js';

export interface OptionSpec {
  name: string;
  type: 'string' | 'boolean';
  /** Placeholder shown in help, for string options. */
  arg?: string;
  multiple?: boolean;
  desc: string;
}

export interface CommandDef {
  /** e.g. "key new" */
  name: string;
  summary: string;
  usage: string;
  /** Positional arguments allowed: min and max (Infinity ok). */
  positionals?: { min: number; max: number };
  options: OptionSpec[];
  /** Extra paragraphs shown after the options. */
  notes?: string[];
  examples?: string[];
  run: (ctx: RunCtx, args: ParsedArgs) => Promise<number>;
}

export interface ParsedArgs {
  values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  positionals: string[];
}

// Shared option groups -----------------------------------------------------

export const JSON_OPT: OptionSpec = { name: 'json', type: 'boolean', desc: 'Machine-readable JSON on stdout (errors too). Warnings stay on stderr.' };

/** Display options accepted by every command. They change only how output looks, never what is done. */
export const NO_COLOR_OPT: OptionSpec = { name: 'no-color', type: 'boolean', desc: 'No colour. Colour is also off when NO_COLOR is set, when output is piped, or when TERM is "dumb".' };
export const ASCII_OPT: OptionSpec = { name: 'ascii', type: 'boolean', desc: 'Plain ASCII symbols and box lines (the default whenever output is piped).' };

export const NETWORK_OPTS: OptionSpec[] = [
  { name: 'network', type: 'string', arg: 'NAME', desc: 'testnet (default), mainnet or regtest. Mainnet needs this flag explicitly.' },
];

/** For commands that take the network from a file: --network is then an assertion, not a default. */
export const NETWORK_OPTS_ASSERT: OptionSpec[] = [
  { name: 'network', type: 'string', arg: 'NAME', desc: 'Refuse unless the file is for this network (the network normally comes from the file).' },
];

/** The fee re-check applied to files that this run did not build. */
export const FEE_GUARD_OPTS: OptionSpec[] = [
  { name: 'fee-rate', type: 'string', arg: 'DOGE/kB', desc: 'The fee rate you expect (default 0.01). The fee check compares the file against it; what the file says about its own rate is not trusted.' },
  { name: 'override-fee-guard', type: 'boolean', desc: 'DANGEROUS: carry on although the fee check failed (fee far above what this size needs, or below the relay minimum). Only after you checked the fee yourself.' },
];

export const MAINNET_OPTS: OptionSpec[] = [
  ...NETWORK_OPTS,
  { name: 'yes-mainnet', type: 'boolean', desc: 'For scripts: skip the typed mainnet confirmation. The summary is still printed.' },
];

export const BACKEND_OPTS: OptionSpec[] = [
  { name: 'esplora', type: 'string', arg: 'URL', desc: 'Base URL of your own Esplora-style indexer (for example electrs-doge). There is no default.' },
  { name: 'rpc', type: 'string', arg: 'URL', desc: 'URL of your own Dogecoin Core node. There is no default. Core has no address index.' },
  { name: 'rpc-auth-env', type: 'string', arg: 'NAME', desc: 'Name of an environment variable holding "user:password" for --rpc.' },
  { name: 'rpc-auth-file', type: 'string', arg: 'PATH', desc: 'File holding "user:password" for --rpc (permissions are checked).' },
];

export const KEY_OPTS: OptionSpec[] = [
  { name: 'key-file', type: 'string', arg: 'PATH', desc: 'File with a WIF (one per line), a seed phrase or an extended private key. Keep it mode 0600.' },
  { name: 'key-env', type: 'string', arg: 'NAME', desc: 'Name of an environment variable that holds the same.' },
  { name: 'key-prompt', type: 'boolean', desc: 'Type or paste the secret at a hidden prompt.' },
  { name: 'passphrase-env', type: 'string', arg: 'NAME', desc: 'Environment variable holding a BIP39 passphrase (seed phrases only).' },
  { name: 'account', type: 'string', arg: 'N', desc: 'HD account number (default 0).' },
  { name: 'coin-type', type: 'string', arg: 'N', desc: 'Override the BIP44 coin type (default 3 on mainnet, 1 on testnet and regtest).' },
  { name: 'gap', type: 'string', arg: 'N', desc: 'HD wallets: addresses to scan per chain (external and change), default 20.' },
];

export const OUT_OPTS: OptionSpec[] = [
  { name: 'out', type: 'string', arg: 'PATH', desc: 'Output file (default: a timestamped name in the current directory).' },
  { name: 'force', type: 'boolean', desc: 'Overwrite an existing output file. Without it, existing files are never touched.' },
];

export const FEE_OPTS: OptionSpec[] = [
  { name: 'fee-rate', type: 'string', arg: 'DOGE/kB', desc: 'Fee rate as a decimal string (default 0.01). Core\'s fee guards always apply and cannot be turned off here.' },
  { name: 'allow-unconfirmed', type: 'boolean', desc: 'Also spend unconfirmed outputs (default: confirmed only).' },
];

// Secret guard ---------------------------------------------------------------

const FORBIDDEN_FLAGS = new Set([
  'wif', 'privkey', 'private-key', 'priv', 'key', 'secret', 'seed', 'mnemonic', 'passphrase', 'password', 'xprv', 'prv',
  'rpc-password', 'rpc-pass', 'rpc-auth', 'rpc-user', 'rpcpassword', 'rpcuser',
]);

const B58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const words = new Set(englishWordlist);

function looksLikeSecretToken(tok: string): boolean {
  const t = tok.trim();
  if (t.length >= 51 && t.length <= 53 && B58.test(t)) {
    try {
      decodeWif(t).privateKey.fill(0);
      return true;
    } catch {
      /* not a WIF */
    }
  }
  if (t.length >= 100 && t.length <= 120 && B58.test(t)) {
    try {
      if (HDNode.fromExtendedKey(t).isPrivate) return true;
    } catch {
      /* not an extended key */
    }
  }
  const parts = t.split(/\s+/);
  if (parts.length >= 12 && [12, 15, 18, 21, 24].includes(parts.length) && validateMnemonic(parts.join(' '))) return true;
  return false;
}

/**
 * Refuses any command line that carries a secret: a flag that exists to pass one, or a token that is
 * a valid WIF, extended private key or seed phrase (also when its words were split into many arguments).
 * The offending value is never echoed.
 */
export function rejectSecretsOnArgv(argv: string[]): void {
  const fail = (why: string): never => {
    throw refused(
      'SECRET_ON_ARGV',
      `${why} Secrets on the command line leak into shell history and process lists. Use --key-file PATH, --key-env NAME or --key-prompt instead.`,
    );
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === '--') break;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = (eq === -1 ? a : a.slice(0, eq)).slice(2);
      if (FORBIDDEN_FLAGS.has(name)) fail(`The option --${name} is not accepted.`);
      if (eq !== -1 && looksLikeSecretToken(a.slice(eq + 1))) fail(`The value of --${name} looks like a private key or seed phrase.`);
    } else if (looksLikeSecretToken(a)) {
      fail('An argument looks like a private key or seed phrase.');
    }
  }
  // Seed phrase split over several arguments.
  let run: string[] = [];
  const flush = (): void => {
    for (const len of [24, 21, 18, 15, 12]) {
      for (let s = 0; s + len <= run.length; s++) {
        if (validateMnemonic(run.slice(s, s + len).join(' '))) fail('The arguments contain a seed phrase.');
      }
    }
    run = [];
  };
  for (const a of argv) {
    if (words.has(a)) run.push(a);
    else flush();
  }
  flush();
}

// Parsing ---------------------------------------------------------------------

export function parseCommandArgs(def: CommandDef, argv: string[]): ParsedArgs {
  const options: Record<string, { type: 'string' | 'boolean'; multiple?: boolean }> = {};
  for (const o of def.options) options[o.name] = { type: o.type, ...(o.multiple ? { multiple: true } : {}) };
  options.json = { type: 'boolean' };
  options['no-color'] = { type: 'boolean' };
  options.ascii = { type: 'boolean' };
  options.help = { type: 'boolean' };
  try {
    const r = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
    const lim = def.positionals ?? { min: 0, max: 0 };
    if (r.positionals.length < lim.min) throw usageError(`"dogejs ${def.name}" needs ${lim.min === 1 ? 'an argument' : `${lim.min} arguments`}. See --help.`);
    if (r.positionals.length > lim.max) throw usageError(`Too many arguments for "dogejs ${def.name}". See --help.`);
    return { values: r.values as ParsedArgs['values'], positionals: r.positionals };
  } catch (e) {
    if (e instanceof Error && (e as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS')) {
      throw usageError(e.message.replace(/\. To specify a positional argument starting with a '-'.*$/, '.'));
    }
    throw e;
  }
}

export const str = (a: ParsedArgs, name: string): string | undefined => {
  const v = a.values[name];
  return typeof v === 'string' ? v : undefined;
};
export const strs = (a: ParsedArgs, name: string): string[] => {
  const v = a.values[name];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  return typeof v === 'string' ? [v] : [];
};
export const flag = (a: ParsedArgs, name: string): boolean => a.values[name] === true;

export function intOpt(a: ParsedArgs, name: string, def: number, min = 0, max = 0x7fffffff): number {
  const v = str(a, name);
  if (v === undefined) return def;
  if (!/^\d{1,10}$/.test(v) || Number(v) < min || Number(v) > max) throw usageError(`--${name} must be an integer from ${min} to ${max}.`);
  return Number(v);
}

// Help --------------------------------------------------------------------------

export function renderHelp(def: CommandDef): string {
  const lines: string[] = [`dogejs ${def.name}: ${def.summary}`, '', `Usage: ${def.usage}`, ''];
  const all = [...def.options, JSON_OPT, NO_COLOR_OPT, ASCII_OPT, { name: 'help', type: 'boolean', desc: 'Show this help.' } as OptionSpec];
  const left = (o: OptionSpec): string => `  --${o.name}${o.type === 'string' ? ` ${o.arg ?? 'VALUE'}` : ''}`;
  const width = Math.max(...all.map((o) => left(o).length)) + 2;
  lines.push('Options:');
  for (const o of all) lines.push(left(o).padEnd(width) + o.desc + (o.multiple ? ' May be repeated.' : ''));
  for (const n of def.notes ?? []) lines.push('', n);
  if (def.examples?.length) {
    lines.push('', 'Examples:');
    for (const e of def.examples) lines.push(`  ${e}`);
  }
  return lines.join('\n') + '\n';
}
