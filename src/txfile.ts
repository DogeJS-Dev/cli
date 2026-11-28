/**
 * Transaction files. The format ("dogejs-tx" version 2, and every older DogeJS format) is defined and
 * validated by `@dogejs/core` (see its docs/FILE-FORMATS.md). This module only adds what the command line
 * needs on top: error mapping to exit codes, and the per-input / per-output analysis shown to the user.
 */
import { createHash } from 'node:crypto';
import {
  type Network, type Transaction, type TxFile, type TxFileInput,
  DogeError, checkStandardTx, checkTransaction, classifyScript, addTxFileSignatures, createTxFile, encodeTransaction, getTxid,
  inspectMultisigInput, parseTxFile as coreParseTxFile, scriptToAddress, serializeTxFile, txFileToJson, verifyInput,
} from '@dogejs/core';
import { toHex } from './hex.js';
import { CliError, EXIT } from './types.js';

export { addTxFileSignatures, createTxFile, serializeTxFile, txFileToJson };
export type { TxFile, TxFileInput };
/** A transaction file as read by core: the transaction, its inputs with signatures, and the derived summary. */
export type LoadedTxFile = TxFile;
export type TxState = TxFile['state'];

export const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Turns a core file error into a CLI error with the right exit code and the JSON pointer of the problem. */
export function fileError(e: unknown, what: string): never {
  if (e instanceof DogeError) {
    const path = (e as DogeError & { path?: string }).path;
    const where = path ? ` (at ${path})` : '';
    const text = `Invalid ${what}: ${e.message}${where}`;
    if (e.code === 'WRONG_NETWORK') throw new CliError(EXIT.REFUSED, 'WRONG_NETWORK', `${what[0]?.toUpperCase()}${what.slice(1)}: ${e.message}`);
    if (e.code === 'UTXO_UNVERIFIED') {
      throw new CliError(EXIT.REFUSED, 'UTXO_UNVERIFIED', `Refused: the ${what} does not carry the previous transaction of every input${where}, so the input values (and so the fee) cannot be checked. Rebuild the file with "dogejs build" or the browser tool that includes previous transactions.`);
    }
    if (e.code === 'FILE_CHECKSUM') {
      throw new CliError(EXIT.INVALID_INPUT, 'FILE_CHECKSUM', `Invalid ${what}: the checksum does not match. The file was edited after it was written, or it is corrupted. Do not use it; recreate it from the source.`);
    }
    throw new CliError(EXIT.INVALID_INPUT, e.code, text);
  }
  throw e;
}

export interface ReadOptions {
  /** Refuse unless the file is for this network (from --network, when the user gave it). */
  network?: Network | undefined;
  /** Every input must carry its previous transaction (default true: needed to trust the input values). */
  requirePrevTx?: boolean;
}

/** Reads a transaction file in any DogeJS format (version 2, or an older CLI or browser-tools file). */
export function readTxFile(text: string, opts: ReadOptions = {}): TxFile {
  try {
    return coreParseTxFile(text, { ...(opts.network ? { network: opts.network } : {}), requirePrevTx: opts.requirePrevTx ?? true });
  } catch (e) {
    return fileError(e, 'transaction file');
  }
}

/** Short name of the format a file was read from, for messages. */
export function sourceName(f: TxFile): string {
  const s = f.source;
  if (s.format === 'dogejs-tx' && s.version === 2) return 'transaction file version 2';
  if (s.format === 'dogejs-tx') return `older command-line file (version ${s.version}); it will be written as version 2`;
  if (s.format === 'dogejs-unsigned-tx') return 'browser tools file (no checksum); it will be written as version 2';
  return `${s.format} version ${s.version}`;
}

// Analysis ------------------------------------------------------------------------

export interface MultisigStatus {
  m: number;
  n: number;
  /** 1-based key numbers (position in the redeem script) that have a valid signature. */
  signedKeys: number[];
  missingKeys: number[];
  /** Signatures in the input that match no key of the redeem script. */
  invalid: number;
  complete: boolean;
}

export interface InputAnalysis {
  index: number;
  txid: string;
  vout: number;
  valueKoinu: bigint;
  address: string | null;
  kind: 'p2pkh' | 'p2sh-multisig';
  status: 'unsigned' | 'signed' | 'partial' | 'invalid';
  have?: number;
  need?: number;
  multisig?: MultisigStatus;
  reason?: string;
}

export interface OutputAnalysis {
  index: number;
  valueKoinu: bigint;
  address: string | null;
  scriptType: string;
}

export interface TxAnalysis {
  txid: string;
  size: number;
  inputTotal: bigint;
  outputTotal: bigint;
  fee: bigint;
  inputs: InputAnalysis[];
  outputs: OutputAnalysis[];
  state: TxState;
  standard: { standard: boolean; reason?: string };
  consensusOk: boolean;
  consensusReason?: string;
}

const addrOf = (script: Uint8Array, network: Network): string | null => {
  try {
    return scriptToAddress(script, network);
  } catch {
    return null;
  }
};

/** "signed by keys 1 and 3 of 3; 1 more needed" */
export function describeMultisig(s: MultisigStatus): string {
  const list = (ks: number[]): string => (ks.length === 1 ? `${ks[0]}` : `${ks.slice(0, -1).join(', ')} and ${ks[ks.length - 1]}`);
  const who = s.signedKeys.length === 0 ? `no key has signed yet (${s.m} of ${s.n} needed)` : `signed by key${s.signedKeys.length === 1 ? '' : 's'} ${list(s.signedKeys)} of ${s.n}`;
  const more = Math.max(0, s.m - s.signedKeys.length);
  let tail = '';
  if (s.complete) tail = '; complete';
  else if (s.signedKeys.length > 0) tail = `; ${more} more needed`;
  else tail = '';
  const bad = s.invalid > 0 ? `; ${s.invalid} signature${s.invalid === 1 ? '' : 's'} match no key` : '';
  return who + tail + bad;
}

export function inspectInput(tx: Transaction, index: number, p: TxFileInput | (Pick<TxFileInput, 'script' | 'redeemScript'>)): MultisigStatus | null {
  if (!p.redeemScript) return null;
  const c = classifyScript(p.redeemScript);
  if (c.type !== 'multisig') return null;
  const st = inspectMultisigInput(tx, index, p.redeemScript, p.script);
  return {
    m: st.m,
    n: st.n,
    signedKeys: st.signed.map((x) => x.keyIndex + 1),
    missingKeys: st.missing.map((x) => x.keyIndex + 1),
    invalid: st.invalid.length,
    complete: st.complete,
  };
}

export function analyze(tx: Transaction, prevouts: readonly TxFileInput[], network: Network): TxAnalysis {
  const inputs: InputAnalysis[] = tx.inputs.map((inp, i) => {
    const p = prevouts[i] as TxFileInput;
    const kind = p.redeemScript ? 'p2sh-multisig' : 'p2pkh';
    const base = { index: i, txid: inp.txid, vout: inp.vout, valueKoinu: p.value, address: addrOf(p.script, network), kind } as const;
    if (p.redeemScript) {
      try {
        const ms = inspectInput(tx, i, p) as MultisigStatus;
        const status = inp.scriptSig.length === 0 ? ('unsigned' as const) : ms.complete ? ('signed' as const) : ms.invalid > 0 && ms.signedKeys.length === 0 ? ('invalid' as const) : ('partial' as const);
        return { ...base, status, have: ms.signedKeys.length, need: ms.m, multisig: ms };
      } catch {
        return { ...base, status: 'invalid' as const, reason: 'unreadable multisig scriptSig' };
      }
    }
    if (inp.scriptSig.length === 0) return { ...base, status: 'unsigned' as const };
    const r = verifyInput(tx, i, p.script);
    return r.valid ? { ...base, status: 'signed' as const } : { ...base, status: 'invalid' as const, reason: r.reason };
  });
  const outputs: OutputAnalysis[] = tx.outputs.map((o, index) => ({
    index,
    valueKoinu: o.value,
    address: addrOf(o.script, network),
    scriptType: classifyScript(o.script).type,
  }));
  const inputTotal = prevouts.reduce((s, p) => s + p.value, 0n);
  const outputTotal = tx.outputs.reduce((s, o) => s + o.value, 0n);
  const state: TxState = inputs.every((i) => i.status === 'unsigned') ? 'unsigned' : inputs.every((i) => i.status === 'signed') ? 'signed' : 'partial';
  const std = checkStandardTx(tx);
  let consensusOk = true;
  let consensusReason: string | undefined;
  try {
    checkTransaction(tx);
  } catch (e) {
    consensusOk = false;
    consensusReason = e instanceof Error ? e.message : 'invalid';
  }
  return {
    txid: getTxid(tx),
    size: encodeTransaction(tx).length,
    inputTotal,
    outputTotal,
    fee: inputTotal - outputTotal,
    inputs,
    outputs,
    state,
    standard: std.standard ? { standard: true } : { standard: false, reason: std.reason },
    consensusOk,
    ...(consensusReason ? { consensusReason } : {}),
  };
}

/** The multisig inputs of a file with their keys (hex), in redeem-script order. */
export function multisigInputs(prevouts: readonly TxFileInput[]): { input: number; m: number; n: number; pubkeys: string[] }[] {
  const res: { input: number; m: number; n: number; pubkeys: string[] }[] = [];
  prevouts.forEach((p, i) => {
    if (!p.redeemScript) return;
    const c = classifyScript(p.redeemScript);
    if (c.type === 'multisig') res.push({ input: i, m: c.m, n: c.n, pubkeys: c.pubkeys.map(toHex) });
  });
  return res;
}

/** Hex public keys that have signed `input` according to the file. */
export const signersOf = (f: TxFile, input: number): string[] => (f.inputs[input]?.signatures ?? []).map((s) => toHex(s.publicKey));
