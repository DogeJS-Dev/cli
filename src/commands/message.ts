import { HDNode, bip44Path, decodeAddress, signMessage, verifyMessage, getNetwork } from '@dogejs/core';
import { type CommandDef, type ParsedArgs, KEY_OPTS, NETWORK_OPTS, intOpt, str } from '../args.js';
import { Out, readTextFile, registerSecret } from '../io.js';
import { coinTypeOf, describeWif, parseKeyMaterial, passphraseOf, readSecretText } from '../secrets.js';
import { resolveNetwork } from '../spend.js';
import { type RunCtx, EXIT, invalidInput, usageError } from '../types.js';

const MESSAGE_OPTS = [
  { name: 'message', type: 'string' as const, arg: 'TEXT', desc: 'The message (UTF-8). Not a secret, so it may be on the command line.' },
  { name: 'message-file', type: 'string' as const, arg: 'PATH', desc: 'Read the message from a file (read exactly, trailing newline included).' },
];

async function readMessage(ctx: RunCtx, a: ParsedArgs): Promise<string> {
  const m = str(a, 'message');
  const f = str(a, 'message-file');
  if (m !== undefined && f !== undefined) throw usageError('Use only one of --message and --message-file.');
  if (m !== undefined) return m;
  if (f !== undefined) return readTextFile(ctx, f, 'message file');
  if (!ctx.stdin.isTTY) {
    const t = await ctx.stdin.readAll();
    if (t.length > 0) return t;
  }
  throw usageError('No message. Use --message TEXT, --message-file PATH or pipe the message on stdin.');
}

export const messageSign: CommandDef = {
  name: 'message sign',
  summary: 'Sign a message like Dogecoin Core signmessagewithprivkey. Prints the base64 signature.',
  usage: 'dogejs message sign (--key-file PATH | --key-env NAME | --key-prompt) (--message TEXT | --message-file PATH) [options]',
  options: [
    ...NETWORK_OPTS,
    ...KEY_OPTS.filter((o) => o.name !== 'gap'),
    { name: 'index', type: 'string', arg: 'N', desc: "Seed phrase or extended key: sign with the key at m/44'/coin'/account'/0/N (default 0)." },
    ...MESSAGE_OPTS,
  ],
  notes: ['The key is a single WIF, a seed phrase or an extended private key, read from a file, an environment variable or a hidden prompt.'],
  examples: ['dogejs message sign --key-file key.txt --message "hello"'],
  async run(ctx, a) {
    const out = new Out(ctx, a);
    const network = resolveNetwork(a);
    const text = await readSecretText(ctx, a, out);
    const material = parseKeyMaterial(ctx, text, network);
    let wif: string;
    let address: string;
    if (material.kind === 'wifs') {
      if (material.wifs.length !== 1) throw usageError('The key input has more than one key. Message signing needs exactly one.');
      wif = material.wifs[0] as string;
      address = describeWif(wif, network).address;
    } else if (material.kind === 'xpub') {
      throw invalidInput('WATCH_ONLY', 'An extended public key cannot sign.');
    } else {
      const root = material.kind === 'mnemonic' ? HDNode.fromMnemonic(material.mnemonic, { passphrase: passphraseOf(ctx, a), network }) : HDNode.fromExtendedKey(material.xprv, network);
      const index = intOpt(a, 'index', 0);
      const node = root.depth === 0 ? root.derive(bip44Path({ account: intOpt(a, 'account', 0), index, coinType: coinTypeOf(a, network), network })) : root.derive(`0/${index}`);
      wif = node.toWif();
      registerSecret(ctx, wif);
      address = node.toAddress();
      node.wipe();
      root.wipe();
    }
    const message = await readMessage(ctx, a);
    const signature = signMessage(message, wif);
    out.info(`Address:    ${address}`);
    out.info(`Signature:  ${signature}`);
    out.done({ network: network.name, address, signature });
    return EXIT.OK;
  },
};

export const messageVerify: CommandDef = {
  name: 'message verify',
  summary: 'Verify a signed message like Dogecoin Core verifymessage. Exit 0 if valid, 1 if not.',
  usage: 'dogejs message verify --address ADDRESS --signature BASE64 (--message TEXT | --message-file PATH) [--network NAME]',
  options: [
    { name: 'network', type: 'string', arg: 'NAME', desc: 'Require this network. Without it the address network is detected.' },
    { name: 'address', type: 'string', arg: 'ADDRESS', desc: 'The P2PKH address that should have signed.' },
    { name: 'signature', type: 'string', arg: 'BASE64', desc: 'The signature (65 bytes, base64).' },
    ...MESSAGE_OPTS,
  ],
  examples: ['dogejs message verify --address nXXXX --signature BASE64 --message "hello"'],
  async run(ctx, a) {
    const out = new Out(ctx, a);
    const address = str(a, 'address');
    const signature = str(a, 'signature');
    if (!address || !signature) throw usageError('--address and --signature are required.');
    const want = str(a, 'network');
    if (want !== undefined && want !== 'mainnet' && want !== 'testnet' && want !== 'regtest') throw usageError('--network must be mainnet, testnet or regtest.');
    const message = await readMessage(ctx, a);
    const network = want ? getNetwork(want) : undefined;
    const valid = verifyMessage(message, address, signature, network);
    let networks: string[] = [];
    try {
      networks = decodeAddress(address, network).networks.map((n) => n.name);
    } catch {
      /* invalid address: valid is already false */
    }
    out.info(valid ? 'Signature is valid.' : 'Signature is NOT valid for this address and message.');
    out.done({ valid, address, networks });
    return valid ? EXIT.OK : EXIT.FAILURE;
  },
};
