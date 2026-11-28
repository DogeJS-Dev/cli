import { getTxid, scriptToAddress, signInputs } from '@dogejs/core';
import { type CommandDef, type ParsedArgs, FEE_GUARD_OPTS, KEY_OPTS, NETWORK_OPTS_ASSERT, OUT_OPTS, flag, str } from '../args.js';
import { type Out, Out as OutClass, readTextFile, writeOutputFile } from '../io.js';
import { type DerivedKey, deriveSigningKeys, parseKeyMaterial, readSecretText } from '../secrets.js';
import { confirmMainnet, explicitNetwork, guardFile, summaryBox, summaryData, summaryRows } from '../spend.js';
import { type LoadedTxFile, addTxFileSignatures, analyze, createTxFile, describeMultisig, multisigInputs, readTxFile, serializeTxFile, signersOf, sourceName } from '../txfile.js';
import { type RunCtx, EXIT, refused } from '../types.js';
import { PSBT_OUT_OPT, writePsbtCopy } from './psbt.js';

/** Reads a transaction file in any DogeJS format. With --network, refuses a file for another network. */
export async function loadTxFile(ctx: RunCtx, path: string, a?: ParsedArgs, opts: { requirePrevTx?: boolean } = {}): Promise<LoadedTxFile> {
  const network = a ? explicitNetwork(a) : undefined;
  return readTxFile(await readTextFile(ctx, path, 'transaction file'), { network, requirePrevTx: opts.requirePrevTx ?? true });
}

export function defaultSignedName(inPath: string): string {
  return inPath.replace(/\.json$/i, '') + '.signed.json';
}

/**
 * Signs with every given key and returns the updated file (version 2 state: every signature recorded per key).
 * If a key is an uncompressed key, the file's input is marked `compressed: false` (the size estimate depends on it).
 */
export function applyKeys(f: LoadedTxFile, keys: DerivedKey[]): LoadedTxFile {
  let signed;
  try {
    signed = signInputs(f.tx, f.inputs, keys.map((k) => k.wif));
  } catch (e) {
    throw refused('CANNOT_SIGN', `Cannot sign with the keys you gave: ${e instanceof Error ? e.message : 'unknown error'}`);
  }
  const uncompressed = new Set(keys.filter((k) => !k.compressed).map((k) => k.address));
  if (uncompressed.size === 0) return addTxFileSignatures(f, signed);
  const prevouts = f.inputs.map((p) => {
    let address: string | null = null;
    try {
      address = scriptToAddress(p.script, f.network);
    } catch {
      /* not an address */
    }
    return address !== null && !p.redeemScript && uncompressed.has(address) ? { ...p, compressed: false } : p;
  });
  return createTxFile({
    network: f.network, tx: signed, prevouts, changeIndex: f.changeIndex, feeRate: f.feeRate,
    ...(f.created ? { created: f.created } : {}), ...(f.note ? { note: f.note } : {}), requirePrevTx: true,
  });
}

export async function signFlow(ctx: RunCtx, out: Out, a: ParsedArgs, inPath: string, opts: { multisigOnly: boolean }): Promise<number> {
  const f = await loadTxFile(ctx, inPath, a);
  if (f.state === 'signed') throw refused('ALREADY_SIGNED', 'This transaction is already fully signed. Use "dogejs broadcast" to send it.');
  const ms = multisigInputs(f.inputs);
  if (opts.multisigOnly && (ms.length === 0 || ms.length !== f.inputs.length)) {
    throw refused('NOT_MULTISIG', 'This file does not spend only multisig outputs. Use "dogejs sign" for it.');
  }
  // Re-check the fee for every file, whoever built it. Refuses before any key is read.
  const guarded = guardFile(out, a, f);
  const model = {
    title: opts.multisigOnly ? 'Signature to add' : 'Transaction to sign', network: f.network, mode: 'file' as const, analysis: guarded.analysis, changeIndex: f.changeIndex,
    feeRate: f.feeRate, sizeForRate: f.estimatedSize, feeCheck: guarded.feeCheck, feeGuardOverridden: guarded.overridden, listInputs: true,
    note: f.note, source: f.source.format === 'dogejs-tx' && f.source.version === 2 ? undefined : sourceName(f),
  };
  out.info(`Transaction in ${inPath} (every figure below is computed from the transaction itself, not copied from the file text):`);
  out.lines(summaryBox(out, model));
  if (!f.source.checksummed) out.warn('This file has no checksum (browser tools format), so edits cannot be detected. Check every address and amount above against what you meant to pay.');
  await confirmMainnet(ctx, out, a, f.network, summaryRows(out, model), opts.multisigOnly ? 'signature' : 'signing');

  const text = await readSecretText(ctx, a, out);
  const material = parseKeyMaterial(ctx, text, f.network);
  const keys = deriveSigningKeys(ctx, a, material, f.network);

  if (opts.multisigOnly) {
    // Refuse early and clearly when this key can add nothing.
    const mine = new Set(keys.map((k) => k.publicKeyHex));
    const useful = ms.some((m) => m.pubkeys.some((p) => mine.has(p) && !signersOf(f, m.input).includes(p)));
    if (!useful) {
      const already = ms.some((m) => m.pubkeys.some((p) => mine.has(p)));
      throw refused(already ? 'ALREADY_SIGNED_BY_KEY' : 'NOT_A_COSIGNER', already ? 'This key has already signed this file.' : 'This key is not one of the public keys of the multisig. Nothing was signed.');
    }
  }
  const next = applyKeys(f, keys);
  const after = analyze(next.tx, next.inputs, f.network);
  if (after.state === 'signed' && !after.consensusOk) throw refused('INVALID_TX', 'The signed transaction failed its checks.');
  const outPath = str(a, 'out') ?? defaultSignedName(inPath);
  await writeOutputFile(ctx, outPath, serializeTxFile(next), { force: flag(a, 'force') });
  const psbtPath = await writePsbtCopy(ctx, out, a, next);
  const estimated = f.estimatedSize;
  if (after.size > estimated) out.warn(`The signed size (${after.size} bytes) is larger than the estimate (${estimated}): the real fee rate is lower than asked for. This happens with uncompressed keys.`);
  const sigInfo = after.inputs.filter((i) => i.kind === 'p2sh-multisig').map((i) => ({
    input: i.index, have: i.have ?? 0, need: i.need ?? 0,
    signedKeys: i.multisig?.signedKeys ?? [], missingKeys: i.multisig?.missingKeys ?? [], complete: i.multisig?.complete ?? false, description: i.multisig ? describeMultisig(i.multisig) : '',
  }));
  const ui = out.ui;
  if (after.state === 'signed') {
    out.info(`${ui.mark('ok')} ${ui.status('signed')}. Wrote ${outPath} (txid ${getTxid(next.tx)}). Next: "dogejs broadcast ${outPath}" on the online machine.`);
  } else {
    out.info(`${ui.mark('warn')} ${ui.status('partial')}. Wrote ${outPath}.`);
    for (const i of after.inputs) if (i.multisig) out.info(`  input ${i.index + 1}: ${describeMultisig(i.multisig)}`);
    out.info('Pass the file to the next cosigner ("dogejs multisig sign"), or merge copies with "dogejs multisig combine".');
  }
  out.done({
    file: outPath, ...(psbtPath ? { psbt: psbtPath } : {}), state: after.state, fileVersion: 2, ...(after.state === 'signed' ? { txid: getTxid(next.tx) } : {}), signatures: sigInfo,
    ...summaryData(model),
  });
  return EXIT.OK;
}

export const signCmd: CommandDef = {
  name: 'sign',
  summary: 'Sign a transaction file (run this on the offline machine). Reads keys from a file, the environment or a hidden prompt.',
  usage: 'dogejs sign FILE (--key-file PATH | --key-env NAME | --key-prompt) [--out FILE] [--yes-mainnet]',
  positionals: { min: 1, max: 1 },
  options: [
    { name: 'yes-mainnet', type: 'boolean', desc: 'For scripts: skip the typed mainnet confirmation (the network comes from the file).' },
    ...NETWORK_OPTS_ASSERT,
    ...FEE_GUARD_OPTS,
    ...KEY_OPTS,
    ...OUT_OPTS,
    PSBT_OUT_OPT,
  ],
  notes: [
    'The summary is computed from the transaction and its previous transactions, never copied from the file text. Read it before you sign.',
    'The input file is checked strictly (format, checksum, every input value against its previous transaction) and is never modified. The signed copy goes to --out (default: FILE with .signed.json).',
    'The fee is re-checked here against the same guards the builder uses, even for files this program did not build (for example from the browser tools). A file that fails is refused before any key is read.',
    'Any DogeJS transaction file is accepted (version 2, and the older command-line and browser-tools versions). The result is always written as version 2.',
  ],
  examples: ['dogejs sign unsigned.json --key-file key.txt --out signed.json'],
  run: (ctx, a) => signFlow(ctx, new OutClass(ctx, a), a, a.positionals[0] as string, { multisigOnly: false }),
};
