import { type Transaction, combineMultisigInput, encodeTransactionHex, getTxid, isValidPublicKey, withScriptSig } from '@dogejs/core';
import { type CommandDef, FEE_GUARD_OPTS, KEY_OPTS, NETWORK_OPTS_ASSERT, OUT_OPTS, flag, intOpt, str, strs } from '../args.js';
import { descriptorText, makeDescriptor } from '../descriptor.js';
import { fromHex } from '../hex.js';
import { Out, defaultName, writeOutputFile } from '../io.js';
import { guardFile, resolveNetwork } from '../spend.js';
import { type LoadedTxFile, addTxFileSignatures, analyze, describeMultisig, multisigInputs, serializeTxFile, signersOf } from '../txfile.js';
import { EXIT, invalidInput, refused, usageError } from '../types.js';
import { loadTxFile, signFlow } from './sign.js';
import { PSBT_OUT_OPT, writePsbtCopy } from './psbt.js';

export const multisigCreate: CommandDef = {
  name: 'multisig create',
  summary: 'Make an m-of-n multisig: redeem script and P2SH address from public keys, saved to a descriptor file.',
  usage: 'dogejs multisig create --m N --pubkey HEX --pubkey HEX ... [--sort] [--out FILE] [--network NAME]',
  options: [
    { name: 'network', type: 'string', arg: 'NAME', desc: 'testnet (default), mainnet or regtest.' },
    { name: 'm', type: 'string', arg: 'N', desc: 'Signatures required.' },
    { name: 'pubkey', type: 'string', arg: 'HEX', multiple: true, desc: 'Public key in hex (not secret). Commas allowed. Order matters unless --sort is given.' },
    { name: 'sort', type: 'boolean', desc: 'Sort the keys (BIP67 order) so every cosigner gets the same address whatever order they list them in.' },
    ...OUT_OPTS,
  ],
  notes: [
    'At most 15 keys (a standard P2SH redeem script). Get each cosigner\'s public key with "dogejs key address".',
    'The descriptor is written as DogeJS multisig descriptor version 2, the format shared with the browser tools. Older descriptors (command-line version 1, browser tools) are read everywhere a descriptor is accepted.',
  ],
  examples: ['dogejs multisig create --m 2 --pubkey 02aa... --pubkey 03bb... --pubkey 02cc... --out team.multisig.json'],
  async run(ctx, a) {
    const out = new Out(ctx, a);
    const network = resolveNetwork(a);
    const m = intOpt(a, 'm', 0, 0, 20);
    if (m < 1) throw usageError('--m is required (signatures needed, at least 1).');
    const keys = strs(a, 'pubkey').flatMap((s) => s.split(',')).filter((s) => s !== '').map((h) => {
      const b = fromHex(h);
      if (!b || !isValidPublicKey(b)) throw invalidInput('INVALID_PUBKEY', 'A --pubkey value is not a valid public key in hex.');
      return b;
    });
    if (keys.length < 1) throw usageError('Give the public keys with --pubkey.');
    if (flag(a, 'sort')) keys.sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)));
    let d;
    try {
      d = makeDescriptor(network, m, keys);
    } catch (e) {
      throw refused('BAD_MULTISIG', e instanceof Error ? e.message : 'invalid multisig');
    }
    const redeemHex = Buffer.from(d.redeemScript).toString('hex');
    const path = str(a, 'out') ?? defaultName(ctx, 'multisig');
    await writeOutputFile(ctx, path, descriptorText(d), { force: flag(a, 'force') });
    out.info(`${m}-of-${keys.length} multisig on ${network.name}`);
    out.info(`Address:       ${d.address}`);
    out.info(`Redeem script: ${redeemHex}`);
    out.info(`Wrote ${path}. Every cosigner should check that the address matches.`);
    out.done({ file: path, network: network.name, m, n: keys.length, address: d.address, redeemScript: redeemHex, fileVersion: 2 });
    return EXIT.OK;
  },
};

export const multisigSign: CommandDef = {
  name: 'multisig sign',
  summary: 'Add one cosigner\'s signature to a transaction file. The file records which keys have signed.',
  usage: 'dogejs multisig sign FILE (--key-file PATH | --key-env NAME | --key-prompt) [--out FILE]',
  positionals: { min: 1, max: 1 },
  options: [{ name: 'yes-mainnet', type: 'boolean', desc: 'For scripts: skip the typed mainnet confirmation (the network comes from the file).' }, ...NETWORK_OPTS_ASSERT, ...FEE_GUARD_OPTS, ...KEY_OPTS, ...OUT_OPTS, PSBT_OUT_OPT],
  notes: ['Cosigners can sign in any order, one after another, or sign copies of the same file and merge them with "multisig combine".'],
  examples: ['dogejs multisig sign unsigned.json --key-file cosigner1.txt --out step1.json'],
  run: (ctx, a) => signFlow(ctx, new Out(ctx, a), a, a.positionals[0] as string, { multisigOnly: true }),
};

export const multisigCombine: CommandDef = {
  name: 'multisig combine',
  summary: 'Merge the signatures from several copies of the same transaction file.',
  usage: 'dogejs multisig combine FILE FILE... [--out FILE]',
  positionals: { min: 2, max: 50 },
  options: [...NETWORK_OPTS_ASSERT, ...FEE_GUARD_OPTS, ...OUT_OPTS, PSBT_OUT_OPT],
  notes: ['All files must describe the same unsigned transaction. No key is needed. The files may be any DogeJS version; the result is version 2.'],
  examples: ['dogejs multisig combine step-a.json step-b.json --out combined.json'],
  async run(ctx, a) {
    const out = new Out(ctx, a);
    const files: LoadedTxFile[] = [];
    for (const p of a.positionals) files.push(await loadTxFile(ctx, p, a));
    const first = files[0] as LoadedTxFile;
    const unsignedHex = (f: LoadedTxFile): string => encodeTransactionHex(f.unsignedTx);
    for (const f of files) {
      if (f.network.name !== first.network.name) throw refused('MISMATCH', 'The files are for different networks.');
      if (unsignedHex(f) !== unsignedHex(first)) throw refused('MISMATCH', 'The files do not describe the same transaction.');
      if (JSON.stringify(f.inputs.map((i) => [i.txid, i.vout, i.value.toString(), Buffer.from(i.script).toString('hex'), i.redeemScript ? Buffer.from(i.redeemScript).toString('hex') : null])) !==
          JSON.stringify(first.inputs.map((i) => [i.txid, i.vout, i.value.toString(), Buffer.from(i.script).toString('hex'), i.redeemScript ? Buffer.from(i.redeemScript).toString('hex') : null]))) {
        throw refused('MISMATCH', 'The files spend different outputs.');
      }
    }
    // The fee is re-checked once, on the shared transaction, before any merged file is written.
    const guarded = guardFile(out, a, first);
    let tx: Transaction = first.tx;
    const ms = multisigInputs(first.inputs);
    for (const m of ms) {
      const union = new Set(files.flatMap((f) => signersOf(f, m.input)));
      if (union.size > m.m) {
        throw refused('TOO_MANY_SIGNATURES', `Input ${m.input} needs ${m.m} signatures but these files hold ${union.size} different ones. Combine only as many files as are needed.`);
      }
    }
    tx.inputs.forEach((_inp, i) => {
      const prev = first.inputs[i] as LoadedTxFile['inputs'][number];
      const others = files.map((f) => f.tx.inputs[i]!.scriptSig).filter((s) => s.length > 0);
      if (prev.redeemScript) {
        tx = combineMultisigInput(tx, i, others, prev.redeemScript, prev.script);
      } else if (others[0]) {
        tx = withScriptSig(tx, i, others[0]);
      }
    });
    const merged = addTxFileSignatures(first, tx);
    const an = analyze(merged.tx, merged.inputs, merged.network);
    const path = str(a, 'out') ?? `${a.positionals[0]}.combined.json`;
    await writeOutputFile(ctx, path, serializeTxFile(merged), { force: flag(a, 'force') });
    const psbtPath = await writePsbtCopy(ctx, out, a, merged);
    const sigInfo = an.inputs.filter((i) => i.kind === 'p2sh-multisig').map((i) => ({
      input: i.index, have: i.have ?? 0, need: i.need ?? 0, signedKeys: i.multisig?.signedKeys ?? [], missingKeys: i.multisig?.missingKeys ?? [], complete: i.multisig?.complete ?? false, description: i.multisig ? describeMultisig(i.multisig) : '',
    }));
    const ui = out.ui;
    out.info(an.state === 'signed' ? `${ui.mark('ok')} ${ui.status('signed')}. Wrote ${path} (txid ${getTxid(merged.tx)}).` : `${ui.mark('warn')} Merged ${files.length} files into ${path}; still ${ui.status('partial')}.`);
    for (const i of an.inputs) if (i.multisig) out.info(`  input ${i.index + 1}: ${describeMultisig(i.multisig)}`);
    out.done({ file: path, ...(psbtPath ? { psbt: psbtPath } : {}), state: an.state, fileVersion: 2, signatures: sigInfo, ...(an.state === 'signed' ? { txid: getTxid(merged.tx) } : {}), feeGuardOverridden: guarded.overridden });
    return EXIT.OK;
  },
};
