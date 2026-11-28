import {
  HDNode, bip44Path, generateMnemonic, generatePrivateKey, getPublicKey, encodeWif, isValidPublicKey, p2pkhAddress,
} from '@dogejs/core';
import { type CommandDef, KEY_OPTS, NETWORK_OPTS, OUT_OPTS, flag, intOpt, str } from '../args.js';
import { fromHex, toHex } from '../hex.js';
import { Out, defaultName, registerSecret, writeOutputFile } from '../io.js';
import { coinTypeOf, deriveSigningKeys, parseKeyMaterial, passphraseOf, readSecretText } from '../secrets.js';
import { resolveNetwork } from '../spend.js';
import { EXIT, invalidInput, usageError } from '../types.js';

export const keyNew: CommandDef = {
  name: 'key new',
  summary: 'Create a random key (WIF) or a seed phrase and save it to a file with mode 0600.',
  usage: 'dogejs key new [--seed-phrase] [--words 12|24] [--out PATH] [--force] [--network NAME] [--json]',
  options: [
    ...NETWORK_OPTS,
    { name: 'seed-phrase', type: 'boolean', desc: 'Create a BIP39 seed phrase (24 words by default) instead of a single key.' },
    { name: 'words', type: 'string', arg: '12|24', desc: 'Seed phrase length with --seed-phrase (default 24).' },
    ...OUT_OPTS,
  ],
  notes: [
    'The secret is written only to the file. It is never printed. Back the file up somewhere safe: nobody can recover it for you.',
    'Testnet is the default network. A mainnet key needs --network mainnet.',
  ],
  examples: ['dogejs key new --out wallet-key.txt', 'dogejs key new --seed-phrase --out seed.txt'],
  async run(ctx, a) {
    const out = new Out(ctx, a);
    const network = resolveNetwork(a);
    const path = str(a, 'out') ?? defaultName(ctx, 'key', 'txt');
    const mnemonic = flag(a, 'seed-phrase');
    const words = str(a, 'words');
    if (words !== undefined && !mnemonic) throw usageError('--words needs --seed-phrase.');
    if (words !== undefined && words !== '12' && words !== '24') throw usageError('--words must be 12 or 24.');
    let secret: string;
    let address: string;
    let publicKey: string;
    let derivationPath: string | undefined;
    if (mnemonic) {
      secret = generateMnemonic(words === '12' ? 128 : 256);
      registerSecret(ctx, secret);
      const root = HDNode.fromMnemonic(secret, { network });
      derivationPath = bip44Path({ account: 0, change: 0, index: 0, network });
      const node = root.derive(derivationPath);
      address = node.toAddress();
      publicKey = toHex(node.publicKey);
      node.wipe();
      root.wipe();
    } else {
      const priv = generatePrivateKey();
      secret = encodeWif(priv, { network, compressed: true });
      registerSecret(ctx, secret);
      const pub = getPublicKey(priv, true);
      address = p2pkhAddress(pub, network);
      publicKey = toHex(pub);
      priv.fill(0);
    }
    await writeOutputFile(ctx, path, secret + '\n', { force: flag(a, 'force') });
    out.info(`Wrote a new ${mnemonic ? 'seed phrase' : 'private key'} to ${path} (mode 0600). It is not shown here.`);
    out.info(`Network:  ${network.name}`);
    if (derivationPath) out.info(`Path:     ${derivationPath}`);
    out.info(`Address:  ${address}`);
    out.info('Keep a backup of the file. Anyone who reads it can spend the funds.');
    out.done({ file: path, network: network.name, kind: mnemonic ? 'mnemonic' : 'wif', address, publicKey, ...(derivationPath ? { path: derivationPath } : {}) });
    return EXIT.OK;
  },
};

export const keyAddress: CommandDef = {
  name: 'key address',
  summary: 'Show addresses for a key, seed phrase, extended key or public key. Never prints secrets.',
  usage: 'dogejs key address (--key-file PATH | --key-env NAME | --key-prompt | --xpub XPUB | --pubkey HEX) [options]',
  options: [
    ...NETWORK_OPTS,
    ...KEY_OPTS.filter((o) => o.name !== 'gap'),
    { name: 'xpub', type: 'string', arg: 'XPUB', desc: 'An extended PUBLIC key (not secret, so it may be on the command line).' },
    { name: 'pubkey', type: 'string', arg: 'HEX', desc: 'A public key in hex.' },
    { name: 'path', type: 'string', arg: 'PATH', desc: "Seed/extended key: one absolute path such as m/44'/1'/0'/0/0 (replaces account, change, from and count)." },
    { name: 'change', type: 'string', arg: '0|1', desc: 'External (0, default) or change (1) chain.' },
    { name: 'from', type: 'string', arg: 'N', desc: 'First address index (default 0).' },
    { name: 'count', type: 'string', arg: 'N', desc: 'How many addresses (default 5).' },
  ],
  notes: ['Seed phrases and extended private keys derive BIP44 paths: m/44\'/3\'/account\'/change/index on mainnet, coin type 1 on testnet and regtest (override with --coin-type).'],
  examples: ['dogejs key address --key-file seed.txt --count 3', 'dogejs key address --xpub tpub... --count 5'],
  async run(ctx, a) {
    const out = new Out(ctx, a);
    const network = resolveNetwork(a);
    const xpub = str(a, 'xpub');
    const pubkey = str(a, 'pubkey');
    const hasKey = str(a, 'key-file') !== undefined || str(a, 'key-env') !== undefined || flag(a, 'key-prompt');
    if ([xpub !== undefined, pubkey !== undefined, hasKey].filter(Boolean).length !== 1) {
      throw usageError('Give exactly one source: --key-file, --key-env, --key-prompt, --xpub or --pubkey.');
    }
    const change = intOpt(a, 'change', 0, 0, 1);
    const from = intOpt(a, 'from', 0);
    const count = intOpt(a, 'count', 5, 1, 1000);
    const rows: { path?: string; address: string; publicKey: string }[] = [];
    if (pubkey !== undefined) {
      const b = fromHex(pubkey);
      if (!b || !isValidPublicKey(b)) throw invalidInput('INVALID_PUBKEY', '--pubkey is not a valid public key in hex.');
      rows.push({ address: p2pkhAddress(b, network), publicKey: toHex(b) });
    } else {
      let node: HDNode | undefined;
      let basePath: string | undefined;
      let single: string | undefined;
      if (xpub !== undefined) {
        try {
          node = HDNode.fromExtendedKey(xpub, network);
        } catch {
          throw invalidInput('INVALID_EXTENDED_KEY', `--xpub is not a valid ${network.name} extended key.`);
        }
        if (node.isPrivate) throw invalidInput('SECRET_ON_ARGV', 'That is an extended PRIVATE key. Put it in a file and use --key-file.');
      } else {
        const text = await readSecretText(ctx, a, out);
        const m = parseKeyMaterial(ctx, text, network);
        if (m.kind === 'wifs') {
          for (const k of deriveSigningKeys(ctx, a, m, network)) rows.push({ address: k.address, publicKey: k.publicKeyHex });
        } else if (m.kind === 'xpub') {
          node = HDNode.fromExtendedKey(m.xpub, network);
        } else {
          const root = m.kind === 'mnemonic' ? HDNode.fromMnemonic(m.mnemonic, { passphrase: passphraseOf(ctx, a), network }) : HDNode.fromExtendedKey(m.xprv, network);
          const account = intOpt(a, 'account', 0);
          single = str(a, 'path');
          if (root.depth === 0) {
            basePath = bip44Path({ account, coinType: coinTypeOf(a, network), network }).replace(/\/0\/0$/, '');
            node = single ? root.derive(single) : root.derive(basePath);
          } else {
            node = root;
          }
        }
      }
      if (node) {
        if (single) {
          rows.push({ path: single, address: node.toAddress(), publicKey: toHex(node.publicKey) });
        } else {
          for (let i = from; i < from + count; i++) {
            const c = node.derive(`${change}/${i}`);
            rows.push({ ...(basePath ? { path: `${basePath}/${change}/${i}` } : {}), address: c.toAddress(), publicKey: toHex(c.publicKey) });
            c.wipe();
          }
        }
        node.wipe();
      }
    }
    out.info(`Network: ${network.name}`);
    for (const r of rows) out.info(`${r.path ? r.path.padEnd(22) : ''}${r.address}  ${r.publicKey}`);
    out.done({ network: network.name, addresses: rows });
    return EXIT.OK;
  },
};
