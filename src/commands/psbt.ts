/**
 * `dogejs psbt ...`: PSBT (BIP174, version 0) import and export. The format and every role are implemented
 * and validated by `@dogejs/core` (docs/PSBT.md); this module adds the command-line safety rules on top:
 * the fee is re-checked and the summary shown before any key is read, mainnet needs a typed confirmation,
 * and every input must carry its full previous transaction before anything is signed.
 */
import {
  type Network, type Psbt, type TxFile,
  addMultisigDescriptorToPsbt, combinePsbts, decodePsbt, encodeTransactionHex, extractPsbtTransaction, finalizePsbt, formatDoge,
  getTxid, inspectPsbt, isPsbtText, parseMultisigDescriptor, psbtNetwork, psbtToBase64, psbtToHex, psbtToTxFile, signPsbt, txFileToPsbt,
} from '@dogejs/core';
import { type CommandDef, type ParsedArgs, FEE_GUARD_OPTS, JSON_OPT, KEY_OPTS, NETWORK_OPTS_ASSERT, OUT_OPTS, flag, str, strs } from '../args.js';
import { toHex } from '../hex.js';
import { type Out, Out as OutClass, readTextFile, writeOutputFile } from '../io.js';
import { deriveSigningKeys, parseKeyMaterial, readSecretText } from '../secrets.js';
import { confirmMainnet, explicitNetwork, guardFile, summaryBox, summaryData, summaryRows } from '../spend.js';
import { fileError, readTxFile, serializeTxFile } from '../txfile.js';
import { type RunCtx, EXIT, invalidInput, refused, usageError } from '../types.js';

const HEX_OPT = { name: 'hex', type: 'boolean' as const, desc: 'Write the PSBT as hex instead of base64.' };
const doge = (k: bigint): string => `${formatDoge(k, { minDecimals: 2 })} DOGE`;

/** Reads a PSBT from a text file (base64 or hex). Binary .psbt files must be converted to base64 first. */
export async function readPsbtFile(ctx: RunCtx, path: string): Promise<Psbt> {
  const text = await readTextFile(ctx, path, 'PSBT file');
  if (text.startsWith('psbt')) {
    throw invalidInput('PSBT_BINARY', `"${path}" looks like a binary PSBT. This tool reads PSBTs as base64 or hex text: convert it first, for example "base64 -w0 ${path} > ${path}.txt".`);
  }
  return decodePsbt(text);
}

/** The text of a PSBT file: base64 (default) or hex, and a final line break. */
export const psbtText = (p: Psbt, a: ParsedArgs): string => (flag(a, 'hex') ? psbtToHex(p) : psbtToBase64(p)) + '\n';

/** `--psbt PATH`: also write the transaction file as a PSBT (for other wallets and hardware-wallet tools). */
export const PSBT_OUT_OPT = { name: 'psbt', type: 'string' as const, arg: 'PATH', desc: 'Also write the result as a PSBT (BIP174, base64) to PATH, for other wallets and hardware-wallet tools.' };

export async function writePsbtCopy(ctx: RunCtx, out: Out, a: ParsedArgs, file: TxFile): Promise<string | undefined> {
  const path = str(a, 'psbt');
  if (!path) return undefined;
  await writeOutputFile(ctx, path, psbtToBase64(txFileToPsbt(file)) + '\n', { force: flag(a, 'force') });
  out.info(`Wrote ${path} (the same transaction as a PSBT).`);
  return path;
}

/** The network of a PSBT: its "dogejs" network record, or --network; both given must agree. */
function networkOf(p: Psbt, a: ParsedArgs, required: boolean): Network | undefined {
  const stated = psbtNetwork(p) ?? undefined;
  const given = explicitNetwork(a);
  if (stated && given && stated.name !== given.name) throw refused('WRONG_NETWORK', `The PSBT is for ${stated.name}, not ${given.name}. Nothing was done.`);
  const net = stated ?? given;
  if (!net && required) throw usageError('This PSBT does not say which network it is for. Pass --network mainnet, testnet or regtest.');
  return net;
}

/** The PSBT as a transaction file, with every previous transaction required (the values and the fee must be provable). */
function asTxFile(p: Psbt, network: Network, requirePrevTx = true): { file: TxFile; dropped: readonly string[] } {
  try {
    return psbtToTxFile(p, { network, requirePrevTx });
  } catch (e) {
    return fileError(e, 'PSBT');
  }
}

function defaultPsbtName(inPath: string, suffix: string): string {
  return inPath.replace(/\.(json|txt|psbt)$/i, '').replace(/\.psbt$/i, '') + suffix;
}

// ---------------------------------------------------------------------------

export const psbtCreate: CommandDef = {
  name: 'psbt create',
  summary: 'Turn a DogeJS transaction file into a PSBT (BIP174) for other wallets and hardware-wallet tools.',
  usage: 'dogejs psbt create FILE [--descriptor FILE ...] [--out FILE] [--hex]',
  positionals: { min: 1, max: 1 },
  options: [
    ...NETWORK_OPTS_ASSERT,
    { name: 'descriptor', type: 'string', arg: 'FILE', multiple: true, desc: 'Multisig descriptor: its redeem script is added to the inputs and outputs (change) that use its address.' },
    HEX_OPT,
    ...OUT_OPTS,
  ],
  notes: [
    'Nothing is lost: the network, change output, fee rate, note and creation time travel in "dogejs" proprietary records that other software keeps but ignores. Signatures in the file become partial signatures.',
    'Every input must carry its previous transaction, as for signing: a PSBT signer needs it to check the value it signs for.',
    'The PSBT is written as base64 text (or hex with --hex). Reverse it with "dogejs psbt convert".',
  ],
  examples: ['dogejs psbt create unsigned.json --out unsigned.psbt.txt'],
  async run(ctx, a) {
    const out = new OutClass(ctx, a);
    const inPath = a.positionals[0] as string;
    const f = readTxFile(await readTextFile(ctx, inPath, 'transaction file'), { network: explicitNetwork(a), requirePrevTx: true });
    let p = txFileToPsbt(f);
    for (const d of strs(a, 'descriptor')) {
      const desc = parseMultisigDescriptor(await readTextFile(ctx, d, 'descriptor file'), { network: f.network });
      p = addMultisigDescriptorToPsbt(p, desc);
    }
    const path = str(a, 'out') ?? defaultPsbtName(inPath, '.psbt.txt');
    await writeOutputFile(ctx, path, psbtText(p, a), { force: flag(a, 'force') });
    out.info(`Wrote ${path}: PSBT of ${f.state} transaction ${getTxid(f.unsignedTx)} on ${f.network.name}.`);
    out.done({ file: path, network: f.network.name, state: f.state, txid: getTxid(f.unsignedTx), format: flag(a, 'hex') ? 'hex' : 'base64' });
    return EXIT.OK;
  },
};

export const psbtConvert: CommandDef = {
  name: 'psbt convert',
  summary: 'Convert between a PSBT and a DogeJS transaction file, either way (the direction comes from the input).',
  usage: 'dogejs psbt convert FILE [--network NAME] [--out FILE] [--hex]',
  positionals: { min: 1, max: 1 },
  options: [...NETWORK_OPTS_ASSERT, HEX_OPT, ...OUT_OPTS],
  notes: [
    'PSBT to transaction file: every input needs its previous transaction. A PSBT from another wallet may not say its network: pass --network then.',
    'What a transaction file cannot hold (BIP32 derivations, extended keys, sighash type fields, unknown records) is listed as a warning and left out.',
    'A finalized PSBT gives a signed transaction file, ready for "dogejs broadcast".',
  ],
  examples: ['dogejs psbt convert signed.psbt.txt --out signed.json', 'dogejs psbt convert unsigned.json --out unsigned.psbt.txt'],
  async run(ctx, a) {
    const out = new OutClass(ctx, a);
    const inPath = a.positionals[0] as string;
    const text = await readTextFile(ctx, inPath, 'file');
    if (!isPsbtText(text) && !text.startsWith('psbt')) return psbtCreate.run(ctx, a);
    const p = await readPsbtFile(ctx, inPath);
    const network = networkOf(p, a, true) as Network;
    const { file, dropped } = asTxFile(p, network);
    for (const d of dropped) out.warn(`Left out (a transaction file cannot hold it): ${d}.`);
    const path = str(a, 'out') ?? defaultPsbtName(inPath, '.json');
    await writeOutputFile(ctx, path, serializeTxFile(file), { force: flag(a, 'force') });
    out.info(`Wrote ${path}: ${file.state} transaction file version 2 on ${network.name} (txid ${getTxid(file.tx)}).`);
    out.done({ file: path, network: network.name, state: file.state, fileVersion: 2, txid: getTxid(file.tx), dropped });
    return EXIT.OK;
  },
};

export const psbtInspect: CommandDef = {
  name: 'psbt inspect',
  summary: 'Show what a PSBT does: inputs and their values, outputs and addresses, fee, signatures. No key needed.',
  usage: 'dogejs psbt inspect FILE [--network NAME] [--json]',
  positionals: { min: 1, max: 1 },
  options: [{ name: 'network', type: 'string', arg: 'NAME', desc: 'Network for the addresses, when the PSBT does not say (it must agree if it does).' }, JSON_OPT],
  notes: [
    'Values come from the previous transactions inside the PSBT. An input without one has an unknown value, and the fee is then unknown too.',
    'SegWit fields are refused: Dogecoin has no SegWit.',
  ],
  async run(ctx, a) {
    const out = new OutClass(ctx, a);
    const p = await readPsbtFile(ctx, a.positionals[0] as string);
    const net = networkOf(p, a, false);
    const s = inspectPsbt(p, net ? { network: net } : {});
    out.info(`PSBT version 0, ${s.size} bytes, transaction ${s.txid}`);
    out.info(`Network: ${s.network ? s.network.name : 'not stated (pass --network to see addresses)'}`);
    out.info('Inputs:');
    for (const i of s.inputs) {
      const value = i.value === null ? 'value unknown' : `${doge(i.value)}${i.utxo === 'stated' ? ' (stated, not proven)' : ''}`;
      const sigs = i.finalized ? 'final' : i.required === null ? `${i.signatures} signature(s)` : `${i.signatures} of ${i.required} signature(s)`;
      out.info(`  ${i.index + 1}. ${i.txid}:${i.vout}  ${value}  ${i.address ?? i.kind}  ${sigs}`);
    }
    out.info('Outputs:');
    for (const o of s.outputs) out.info(`  ${o.index + 1}. ${o.address ?? toHex(o.script)}  ${doge(o.value)}${o.change ? '  (marked as change)' : ''}`);
    out.info(`Fee: ${s.fee === null ? 'unknown' : `${doge(s.fee)}${s.feeVerified ? '' : ' (from stated values)'}`}`);
    out.info(`Finalized: ${s.finalized ? 'yes' : 'no'}`);
    for (const w of s.warnings) out.warn(w);
    out.done({
      network: s.network?.name ?? null, txid: s.txid, size: s.size, finalized: s.finalized, fee: s.fee, feeVerified: s.feeVerified,
      inputs: s.inputs.map((i) => ({ index: i.index, txid: i.txid, vout: i.vout, valueKoinu: i.value, utxo: i.utxo, address: i.address, kind: i.kind, signatures: i.signatures, required: i.required, finalized: i.finalized, sighashType: i.sighashType })),
      outputs: s.outputs.map((o) => ({ index: o.index, valueKoinu: o.value, address: o.address, script: toHex(o.script), change: o.change })),
      unknownRecords: s.unknownRecords, proprietaryRecords: s.proprietaryRecords,
    });
    return EXIT.OK;
  },
};

export const psbtSign: CommandDef = {
  name: 'psbt sign',
  summary: 'Sign a PSBT (run this on the offline machine). The fee is checked and the summary shown before any key is read.',
  usage: 'dogejs psbt sign FILE (--key-file PATH | --key-env NAME | --key-prompt) [--out FILE] [--network NAME] [--yes-mainnet]',
  positionals: { min: 1, max: 1 },
  options: [
    { name: 'yes-mainnet', type: 'boolean', desc: 'For scripts: skip the typed mainnet confirmation.' },
    { name: 'network', type: 'string', arg: 'NAME', desc: 'The network, when the PSBT does not say (it must agree if it does).' },
    ...FEE_GUARD_OPTS,
    ...KEY_OPTS,
    HEX_OPT,
    ...OUT_OPTS,
  ],
  notes: [
    'Every input must carry its full previous transaction, whose txid must match what the input spends. The values and the fee are taken from those transactions only, never from anything else in the PSBT.',
    'Signs P2PKH inputs and P2SH multisig inputs that the keys belong to. Signatures are deterministic, identical to "dogejs sign".',
    'Signatures are added as partial signatures; run "dogejs psbt finalize" when enough are collected.',
  ],
  examples: ['dogejs psbt sign unsigned.psbt.txt --key-file key.txt --out signed.psbt.txt'],
  async run(ctx, a) {
    const out = new OutClass(ctx, a);
    const inPath = a.positionals[0] as string;
    const p = await readPsbtFile(ctx, inPath);
    const network = networkOf(p, a, true) as Network;
    const { file } = asTxFile(p, network);
    // Re-check the fee for every PSBT, whoever made it. Refuses before any key is read.
    const g = guardFile(out, a, file);
    const model = {
      title: 'PSBT to sign', network, mode: 'file' as const, analysis: g.analysis, changeIndex: file.changeIndex, feeRate: file.feeRate,
      sizeForRate: file.estimatedSize, feeCheck: g.feeCheck, feeGuardOverridden: g.overridden, listInputs: true, note: file.note,
    };
    out.info(`PSBT in ${inPath} (every figure below is computed from the transaction and the previous transactions inside the PSBT):`);
    out.lines(summaryBox(out, model));
    await confirmMainnet(ctx, out, a, network, summaryRows(out, model), 'signing');
    const keys = deriveSigningKeys(ctx, a, parseKeyMaterial(ctx, await readSecretText(ctx, a, out), network), network);
    let r;
    try {
      r = signPsbt(p, keys.map((k) => k.wif));
    } catch (e) {
      throw refused('CANNOT_SIGN', `Nothing was signed: ${e instanceof Error ? e.message : 'unknown error'}`);
    }
    const path = str(a, 'out') ?? defaultPsbtName(inPath, '.signed.psbt.txt');
    await writeOutputFile(ctx, path, psbtText(r.psbt, a), { force: flag(a, 'force') });
    const after = inspectPsbt(r.psbt, { network });
    const ready = after.inputs.every((i) => i.finalized || (i.required !== null && i.signatures >= i.required));
    out.info(`${out.ui.mark('ok')} Added ${r.signed.length} signature${r.signed.length === 1 ? '' : 's'}. Wrote ${path}.`);
    for (const s of r.skipped) out.info(`  input ${s.input + 1} not signed: ${s.reason}`);
    out.info(ready ? `Every input has enough signatures. Next: "dogejs psbt finalize ${path}".` : 'More signatures are needed: pass the PSBT to the next signer, or combine copies with "dogejs psbt combine".');
    out.done({
      file: path, network: network.name, signed: r.signed.map((s) => ({ input: s.input, publicKey: toHex(s.publicKey) })), skipped: r.skipped, readyToFinalize: ready,
      ...summaryData(model),
    });
    return EXIT.OK;
  },
};

export const psbtCombine: CommandDef = {
  name: 'psbt combine',
  summary: 'Merge several PSBTs of the same transaction (for example copies signed by different cosigners).',
  usage: 'dogejs psbt combine FILE FILE... [--out FILE] [--hex]',
  positionals: { min: 2, max: 50 },
  options: [HEX_OPT, ...OUT_OPTS],
  notes: ['All PSBTs must be for the same unsigned transaction. If two of them hold different values for the same field, nothing is written.'],
  examples: ['dogejs psbt combine a.psbt.txt b.psbt.txt --out combined.psbt.txt'],
  async run(ctx, a) {
    const out = new OutClass(ctx, a);
    const list: Psbt[] = [];
    for (const p of a.positionals) list.push(await readPsbtFile(ctx, p));
    const stated = new Set(list.map((p) => psbtNetwork(p)?.name).filter((n): n is NonNullable<typeof n> => n !== undefined));
    if (stated.size > 1) throw refused('WRONG_NETWORK', 'These PSBTs say they are for different networks.');
    const merged = combinePsbts(list);
    const path = str(a, 'out') ?? defaultPsbtName(a.positionals[0] as string, '.combined.psbt.txt');
    await writeOutputFile(ctx, path, psbtText(merged, a), { force: flag(a, 'force') });
    out.info(`Merged ${list.length} PSBTs into ${path}.`);
    out.done({ file: path, inputs: merged.inputs.map((x, i) => ({ input: i, signatures: x.partialSigs.length, finalized: x.finalScriptSig !== undefined })) });
    return EXIT.OK;
  },
};

export const psbtFinalize: CommandDef = {
  name: 'psbt finalize',
  summary: 'Build the final scriptSigs of every input that has enough valid signatures.',
  usage: 'dogejs psbt finalize FILE [--out FILE] [--hex]',
  positionals: { min: 1, max: 1 },
  options: [HEX_OPT, ...OUT_OPTS],
  notes: ['Each signature is verified first. Inputs without enough valid signatures are left as they are and listed.'],
  examples: ['dogejs psbt finalize signed.psbt.txt --out final.psbt.txt'],
  async run(ctx, a) {
    const out = new OutClass(ctx, a);
    const inPath = a.positionals[0] as string;
    const r = finalizePsbt(await readPsbtFile(ctx, inPath));
    const path = str(a, 'out') ?? defaultPsbtName(inPath, '.final.psbt.txt');
    await writeOutputFile(ctx, path, psbtText(r.psbt, a), { force: flag(a, 'force') });
    for (const s of r.skipped) out.info(`  input ${s.input + 1} not finalized: ${s.reason}`);
    out.info(r.complete ? `${out.ui.mark('ok')} Every input is final. Wrote ${path}. Next: "dogejs psbt extract ${path}".` : `${out.ui.mark('warn')} Not complete. Wrote ${path}.`);
    out.done({ file: path, complete: r.complete, finalized: r.finalized, skipped: r.skipped });
    return r.complete ? EXIT.OK : EXIT.PARTIAL;
  },
};

export const psbtExtract: CommandDef = {
  name: 'psbt extract',
  summary: 'Get the signed network transaction (hex) out of a finalized PSBT, after checking it and its fee.',
  usage: 'dogejs psbt extract FILE [--network NAME] [--out FILE] [--json]',
  positionals: { min: 1, max: 1 },
  options: [{ name: 'network', type: 'string', arg: 'NAME', desc: 'The network, when the PSBT does not say (it must agree if it does).' }, ...FEE_GUARD_OPTS, JSON_OPT, ...OUT_OPTS],
  notes: [
    'Every signature is verified and the fee re-checked. The hex is printed, or written to --out.',
    'To send it with this tool, run "dogejs psbt convert" on the finalized PSBT and then "dogejs broadcast" on the transaction file.',
  ],
  async run(ctx, a) {
    const out = new OutClass(ctx, a);
    const p = await readPsbtFile(ctx, a.positionals[0] as string);
    const network = networkOf(p, a, true) as Network;
    const tx = extractPsbtTransaction(p);
    const g = guardFile(out, a, asTxFile(p, network).file);
    const hex = encodeTransactionHex(tx);
    const path = str(a, 'out');
    if (path) {
      await writeOutputFile(ctx, path, hex + '\n', { force: flag(a, 'force') });
      out.info(`Wrote ${path} (transaction ${getTxid(tx)}, ${hex.length / 2} bytes, fee ${doge(g.analysis.fee)}).`);
    } else if (!out.json) ctx.stdout.write(hex + '\n');
    out.done({ txid: getTxid(tx), hex, size: hex.length / 2, feeKoinu: g.analysis.fee, network: network.name, ...(path ? { file: path } : {}) });
    return EXIT.OK;
  },
};
