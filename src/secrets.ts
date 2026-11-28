/** Reading and parsing secrets (never from argv) and deriving signing keys from them. */
import {
  HDNode, bip44Path, decodeWif, getPublicKey, p2pkhAddress, validateMnemonic,
  type Network,
} from '@dogejs/core';
import { type ParsedArgs, flag, intOpt, str } from './args.js';
import { type Out, readTextFile, registerSecret } from './io.js';
import { type RunCtx, invalidInput, refused, usageError } from './types.js';

export type KeyMaterial =
  | { kind: 'wifs'; wifs: string[] }
  | { kind: 'mnemonic'; mnemonic: string }
  | { kind: 'xprv'; xprv: string }
  | { kind: 'xpub'; xpub: string };

export interface DerivedKey {
  wif: string;
  address: string;
  publicKeyHex: string;
  compressed: boolean;
  /** HD path, when derived from a seed or extended key. */
  path?: string;
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** Warns when a secret file is readable by group or others. */
export async function checkSecretFile(ctx: RunCtx, out: Out, path: string, what: string): Promise<void> {
  const st = await ctx.fs.stat(path);
  if (!st || !st.isFile) throw invalidInput('FILE_READ', `Cannot read ${what} "${path}": not a file.`);
  if ((st.mode & 0o077) !== 0) {
    out.warn(`${what} "${path}" is readable by group or others (mode ${(st.mode & 0o777).toString(8)}). Run: chmod 600 "${path}"`);
  }
}

/** Reads secret text from exactly one of --key-file, --key-env, --key-prompt. */
export async function readSecretText(ctx: RunCtx, a: ParsedArgs, out: Out, what = 'key'): Promise<string> {
  const file = str(a, 'key-file');
  const env = str(a, 'key-env');
  const prompt = flag(a, 'key-prompt');
  const given = [file !== undefined, env !== undefined, prompt].filter(Boolean).length;
  if (given === 0) throw usageError(`No ${what} source. Use --key-file PATH, --key-env NAME or --key-prompt. Secrets are never accepted on the command line.`);
  if (given > 1) throw usageError('Use only one of --key-file, --key-env and --key-prompt.');
  let text: string | null | undefined;
  if (file !== undefined) {
    await checkSecretFile(ctx, out, file, `${what} file`);
    text = await readTextFile(ctx, file, `${what} file`);
  } else if (env !== undefined) {
    text = ctx.env[env];
    if (!text) throw usageError(`The environment variable ${env} is not set or is empty.`);
  } else {
    text = await ctx.prompt.ask(`Enter ${what} (input is hidden): `, { hidden: true });
    if (text === null || text === undefined) throw usageError('No input for the hidden prompt (is this a terminal?). Use --key-file or --key-env.');
  }
  if (text.trim() === '') throw invalidInput('KEY_EMPTY', `The ${what} input is empty.`);
  registerSecret(ctx, text);
  return text;
}

/** Classifies secret text. Error messages never include the text. */
export function parseKeyMaterial(ctx: RunCtx, text: string, network: Network): KeyMaterial {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
  if (lines.length === 0) throw invalidInput('KEY_EMPTY', 'The key input has no content.');
  const words = lines.join(' ').split(/\s+/);
  if ([12, 15, 18, 21, 24].includes(words.length) && words.every((w) => /^[a-z]+$/.test(w))) {
    const mnemonic = words.join(' ');
    if (!validateMnemonic(mnemonic)) throw invalidInput('INVALID_MNEMONIC', 'The seed phrase is not valid (unknown word or bad checksum).');
    registerSecret(ctx, mnemonic);
    return { kind: 'mnemonic', mnemonic };
  }
  if (lines.length === 1 && /^[a-z]{3,4}(prv|pub|gpv|gub)/i.test(lines[0] as string)) {
    const k = lines[0] as string;
    let node: HDNode;
    try {
      node = HDNode.fromExtendedKey(k, network);
    } catch (e) {
      const code = (e as { code?: string }).code;
      throw invalidInput('INVALID_EXTENDED_KEY', code === 'WRONG_NETWORK' ? `The extended key is not a ${network.name} key.` : 'The extended key is not valid.');
    }
    if (node.isPrivate) {
      registerSecret(ctx, k);
      return { kind: 'xprv', xprv: k };
    }
    return { kind: 'xpub', xpub: k };
  }
  const wifs: string[] = [];
  lines.forEach((l, i) => {
    try {
      decodeWif(l, network).privateKey.fill(0);
    } catch (e) {
      const code = (e as { code?: string }).code;
      throw invalidInput(
        code === 'WRONG_NETWORK' ? 'WRONG_NETWORK' : 'INVALID_KEY',
        code === 'WRONG_NETWORK'
          ? `Line ${i + 1} of the key input is a WIF for a different network than ${network.name}.`
          : `Line ${i + 1} of the key input is not a valid WIF, seed phrase or extended key.`,
      );
    }
    wifs.push(l);
  });
  return { kind: 'wifs', wifs };
}

export function coinTypeOf(a: ParsedArgs, network: Network): number {
  return intOpt(a, 'coin-type', network.bip44CoinType);
}

/** Network-aware key description for a WIF. */
export function describeWif(wif: string, network: Network): DerivedKey {
  const d = decodeWif(wif, network);
  try {
    const pub = getPublicKey(d.privateKey, d.compressed);
    return { wif, address: p2pkhAddress(pub, network), publicKeyHex: hex(pub), compressed: d.compressed };
  } finally {
    d.privateKey.fill(0);
  }
}

/** Mnemonic or extended private key to a root HD node (depth 0) or an account-level node. */
function rootNode(m: KeyMaterial, network: Network, passphrase: string): HDNode {
  if (m.kind === 'mnemonic') return HDNode.fromMnemonic(m.mnemonic, { passphrase, network });
  if (m.kind === 'xprv' || m.kind === 'xpub') return HDNode.fromExtendedKey(m.kind === 'xprv' ? m.xprv : m.xpub, network);
  throw new Error('not an HD source');
}

export function passphraseOf(ctx: RunCtx, a: ParsedArgs): string {
  const name = str(a, 'passphrase-env');
  if (name === undefined) return '';
  const v = ctx.env[name];
  if (v === undefined) throw usageError(`The environment variable ${name} is not set.`);
  registerSecret(ctx, v);
  return v;
}

/** Every signing key a source can produce: its WIFs, or the HD addresses of both chains up to --gap. */
export function deriveSigningKeys(ctx: RunCtx, a: ParsedArgs, m: KeyMaterial, network: Network): DerivedKey[] {
  if (m.kind === 'xpub') throw refused('WATCH_ONLY', 'An extended public key cannot sign. Provide a seed phrase, extended private key or WIF.');
  const keys: DerivedKey[] = [];
  if (m.kind === 'wifs') {
    for (const w of m.wifs) keys.push(describeWif(w, network));
    return keys;
  }
  const gap = intOpt(a, 'gap', 20, 1, 1000);
  const account = intOpt(a, 'account', 0);
  const root = rootNode(m, network, passphraseOf(ctx, a));
  try {
    const base = root.depth === 0 ? root.derive(bip44Path({ account, change: 0, index: 0, coinType: coinTypeOf(a, network), network }).replace(/\/0\/0$/, '')) : root;
    const basePath = root.depth === 0 ? bip44Path({ account, coinType: coinTypeOf(a, network), network }).replace(/\/0\/0$/, '') : undefined;
    for (const change of [0, 1]) {
      for (let i = 0; i < gap; i++) {
        const node = base.derive(`${change}/${i}`);
        const wif = node.toWif();
        registerSecret(ctx, wif);
        keys.push({
          wif,
          address: node.toAddress(),
          publicKeyHex: hex(node.publicKey),
          compressed: true,
          ...(basePath ? { path: `${basePath}/${change}/${i}` } : {}),
        });
        node.wipe();
      }
    }
    if (base !== root) base.wipe();
  } finally {
    root.wipe();
  }
  return keys;
}
