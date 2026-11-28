/** Helpers shared by every command that builds, signs or sends a spend: network, fee guards, the boxed summary. */
import {
  HIGH_FEE_RATE, RECOMMENDED_FEE_RATE, checkTransactionFee, formatDoge, getNetwork, parseDoge,
  type BuilderOptions, type FeeCheckResult, type Network,
} from '@dogejs/core';
import { type ParsedArgs, flag, str } from './args.js';
import { type Out } from './io.js';
import { type TxAnalysis, type TxFile, analyze, describeMultisig } from './txfile.js';
import { type RunCtx, refused, usageError } from './types.js';

export const MAINNET_PHRASE = 'send on mainnet';

/** Testnet unless `--network` says otherwise. */
export function resolveNetwork(a: ParsedArgs): Network {
  return explicitNetwork(a) ?? getNetwork('testnet');
}

/** The network the user named with --network, or undefined (used to assert a file's network without defaulting). */
export function explicitNetwork(a: ParsedArgs): Network | undefined {
  const n = str(a, 'network');
  if (n === undefined) return undefined;
  if (n !== 'mainnet' && n !== 'testnet' && n !== 'regtest') throw usageError('--network must be mainnet, testnet or regtest.');
  return getNetwork(n);
}

export const doge = (k: bigint): string => `${formatDoge(k, { minDecimals: 2 })} DOGE`;
const plainDoge = (k: bigint): string => formatDoge(k, { minDecimals: 2 });

export function parseFeeRate(a: ParsedArgs): bigint | undefined {
  const v = str(a, 'fee-rate');
  if (v === undefined) return undefined;
  try {
    return parseDoge(v);
  } catch {
    throw usageError('--fee-rate must be a decimal number of DOGE per kB, for example 0.01.');
  }
}

/** Builder options used everywhere: previous transactions are always required and checked. */
export function builderOptions(network: Network, feeRate: bigint | undefined): BuilderOptions {
  return { network, requirePrevTx: true, ...(feeRate !== undefined ? { feeRate } : {}) };
}

export const DEFAULT_FEE_RATE = RECOMMENDED_FEE_RATE;

// Fee modes ---------------------------------------------------------------------------

/** Who pays the fee. `file` means the mode is not known (a file does not record it). */
export type FeeMode = 'standard' | 'subtract-fee' | 'sweep' | 'file';

export interface SummaryModel {
  title: string;
  network: Network;
  mode: FeeMode;
  analysis: TxAnalysis;
  changeIndex: number;
  /** The fee rate asked for when building, if known. */
  feeRate: bigint | null;
  /** Size to compute the effective fee rate from: the estimate for a transaction that is not signed yet. */
  sizeForRate?: number;
  /** subtract-fee: what the user typed for each output index (same order as the transaction outputs). */
  requested?: ReadonlyMap<number, bigint>;
  /** Output indexes that pay the fee (subtract-fee, sweep). */
  feeFrom?: readonly number[];
  /** Koinu taken from the first paying output to lift change to the dust threshold (subtract-fee only). */
  changeTopUp?: bigint;
  feeCheck?: FeeCheckResult | undefined;
  feeGuardOverridden?: boolean;
  /** Text of the file's `note` field. Shown as unverified text. */
  note?: string | undefined;
  /** Inputs to list with their signing status (sign, multisig, decode). */
  listInputs?: boolean;
  /** Where the file came from, when it is not a plain version 2 file. */
  source?: string | undefined;
}

function effectiveRate(m: SummaryModel): { rate: bigint; size: number } {
  const size = Math.max(m.analysis.size, m.sizeForRate ?? 0);
  return { rate: size > 0 ? (m.analysis.fee * 1000n) / BigInt(size) : 0n, size };
}

/** One sentence: who pays the fee in this transaction. */
export function feePaidBy(m: SummaryModel): string {
  const payments = m.analysis.outputs.filter((o) => o.index !== m.changeIndex);
  if (m.mode === 'standard') return 'You pay it. It comes on top of the amounts, so every recipient gets the full amount.';
  if (m.mode === 'sweep') return 'The destination pays it. It receives the total of the inputs minus the fee.';
  if (m.mode === 'subtract-fee') {
    const who = (m.feeFrom ?? []).map((i) => i + 1);
    const lead = who.length === payments.length ? (payments.length === 1 ? 'The recipient pays it.' : `All ${payments.length} recipients pay it, split equally.`) : `Output${who.length === 1 ? '' : 's'} ${who.join(', ')} pay${who.length === 1 ? 's' : ''} it.`;
    return `${lead} It is taken out of the amounts you typed, so recipients get less.`;
  }
  return 'Inputs minus outputs: the fee is what the inputs hold beyond the outputs. Recipients get exactly the amounts listed above.';
}

/** The rows inside the summary box (also printed plain on stderr in --json mode for the mainnet prompt). */
export function summaryRows(out: Out, m: SummaryModel): string[] {
  const ui = out.ui;
  const a = m.analysis;
  const lines: string[] = [];
  const payments = a.outputs.filter((o) => o.index !== m.changeIndex);
  const change = m.changeIndex >= 0 ? a.outputs[m.changeIndex] : undefined;
  const sent = a.outputTotal - (change?.valueKoinu ?? 0n);
  const eff = effectiveRate(m);
  const kv = (k: string, v: string): string => ui.kv(k, v, 15);

  lines.push(kv('Network:', m.network.name === 'mainnet' ? `${ui.paint('bad', 'mainnet')}  ${ui.paint('bad', '(real DOGE, not audited)')}` : m.network.name));
  lines.push(kv('Inputs:', `${a.inputs.length} (${doge(a.inputTotal)})`));
  if (m.listInputs) {
    const rows = a.inputs.map((i) => [String(i.index + 1), plainDoge(i.valueKoinu), i.address ?? '(script)', i.multisig ? `${i.status}: ${describeMultisig(i.multisig)}` : i.status]);
    for (const l of ui.table(
      [{ header: '#', align: 'right', fixed: true }, { header: 'DOGE', align: 'right', fixed: true }, { header: 'From', fixed: true }, { header: 'Status', status: false, fixed: true }],
      rows.map((r) => [r[0] as string, r[1] as string, r[2] as string, (r[3] as string).replace(/^(\w+)/, (w) => ui.status(w))]),
      { indent: 2 },
    )) lines.push(l);
  }
  lines.push(kv('Total sent:', `${doge(sent)} in ${payments.length} output${payments.length === 1 ? '' : 's'}`));
  if (m.mode === 'subtract-fee' && m.requested) {
    const rows = payments.map((o) => {
      const typed = m.requested?.get(o.index) ?? o.valueKoinu;
      return [String(o.index + 1), plainDoge(typed), plainDoge(typed - o.valueKoinu), plainDoge(o.valueKoinu), o.address ?? `(${o.scriptType} script)`];
    });
    for (const l of ui.table(
      [{ header: '#', align: 'right', fixed: true }, { header: 'You typed', align: 'right', fixed: true }, { header: 'Fee share', align: 'right', fixed: true }, { header: 'Receives', align: 'right', fixed: true }, { header: 'To', fixed: true }],
      rows, { indent: 2 },
    )) lines.push(l);
  } else {
    const rows = payments.map((o) => [String(o.index + 1), plainDoge(o.valueKoinu), o.address ?? `(${o.scriptType} script)`]);
    for (const l of ui.table([{ header: '#', align: 'right', fixed: true }, { header: 'DOGE', align: 'right', fixed: true }, { header: 'To', fixed: true }], rows, { indent: 2 })) lines.push(l);
  }
  lines.push(kv('Fee:', doge(a.fee)));
  lines.push(...ui.kvWrap('Paid by:', feePaidBy(m)));
  if (m.changeTopUp !== undefined && m.changeTopUp > 0n) lines.push(...ui.kvWrap('', `A further ${doge(m.changeTopUp)} was taken from the first paying output so that change is not below the dust threshold.`));
  lines.push(kv('Fee rate:', `${doge(eff.rate)}/kB effective on ${eff.size} bytes${m.feeRate !== null ? ` (asked for ${doge(m.feeRate)}/kB)` : ''}`));
  lines.push(change ? kv('Change:', `${doge(change.valueKoinu)} to ${change.address ?? '(script)'}`) : kv('Change:', 'none (all inputs are spent into the outputs and the fee)'));
  lines.push(kv('Standard:', a.standard.standard ? `${ui.mark('ok')} ${ui.status('yes')}` : `${ui.mark('bad')} ${ui.paint('bad', `NO (${a.standard.reason})`)}`));
  if (m.feeCheck) {
    const c = m.feeCheck;
    const limit = c.relativeLimit === null ? '' : `, limit ${doge(c.relativeLimit)}`;
    if (c.ok) lines.push(...ui.kvWrap('Fee check:', `${ui.mark('ok')} ${ui.status('ok')} (expected about ${doge(c.expectedFee)}${limit})`));
    else lines.push(...ui.kvWrap('Fee check:', `${ui.mark('bad')} ${ui.paint('bad', m.feeGuardOverridden ? 'FAILED, OVERRIDDEN' : 'FAILED')} (${c.failures.map((f) => f.guard).join(', ')})`));
  }
  if (m.source) lines.push(...ui.kvWrap('File:', m.source));
  if (m.note) lines.push(...ui.kvWrap('Note in file:', `${JSON.stringify(m.note.length > 120 ? m.note.slice(0, 120) + '...' : m.note)} (unverified text)`));
  return lines;
}

/** The boxed summary, as lines. */
export function summaryBox(out: Out, m: SummaryModel): string[] {
  return out.ui.box(m.title, summaryRows(out, m));
}

export function summaryData(m: SummaryModel): Record<string, unknown> {
  const a = m.analysis;
  const change = m.changeIndex >= 0 ? a.outputs[m.changeIndex] : undefined;
  const eff = effectiveRate(m);
  return {
    network: m.network.name,
    inputs: a.inputs.length,
    inputTotalKoinu: a.inputTotal,
    totalSentKoinu: a.outputTotal - (change?.valueKoinu ?? 0n),
    outputs: a.outputs.filter((o) => o.index !== m.changeIndex).map((o) => ({ address: o.address, valueKoinu: o.valueKoinu })),
    outputCount: a.outputs.filter((o) => o.index !== m.changeIndex).length,
    feeKoinu: a.fee,
    feeRateKoinuPerKb: eff.rate,
    size: eff.size,
    changeAddress: change?.address ?? null,
    changeKoinu: change?.valueKoinu ?? 0n,
    // Added in 0.2.0:
    feeMode: m.mode,
    ...(m.feeFrom && m.feeFrom.length ? { feeFromOutputs: [...m.feeFrom] } : {}),
    ...(m.feeCheck ? { feeCheck: feeCheckData(m.feeCheck, m.feeGuardOverridden === true) } : {}),
  };
}

export function feeCheckData(c: FeeCheckResult, overridden: boolean): Record<string, unknown> {
  return {
    ok: c.ok,
    overridden,
    feeKoinu: c.fee,
    expectedFeeKoinu: c.expectedFee,
    maxFeeKoinu: c.maxFee,
    relativeLimitKoinu: c.relativeLimit,
    effectiveFeeRateKoinuPerKb: c.feeRate,
    size: c.size,
    sizeIsEstimate: c.sizeIsEstimate,
    failures: c.failures.map((f) => ({ code: f.code, guard: f.guard, message: f.message })),
  };
}

// Mainnet gate ------------------------------------------------------------------------

/**
 * Mainnet gate. On mainnet the summary has already been shown; the user must type the phrase, or the
 * script must pass --yes-mainnet. Anything else (no terminal, EOF, wrong text) refuses.
 */
export async function confirmMainnet(ctx: RunCtx, out: Out, a: ParsedArgs, network: Network, lines: string[], action: string): Promise<void> {
  if (network.name !== 'mainnet') return;
  if (flag(a, 'yes-mainnet')) {
    out.note('Mainnet: confirmation skipped because of --yes-mainnet.');
    return;
  }
  if (out.json) for (const l of lines) ctx.stderr.write(l + '\n');
  const answer = await ctx.prompt.ask(`MAINNET: this ${action} uses real DOGE. This software is not audited. Type "${MAINNET_PHRASE}" to continue: `);
  if (answer === null || answer.trim() !== MAINNET_PHRASE) {
    throw refused('MAINNET_NOT_CONFIRMED', `Mainnet was not confirmed, so nothing was done. Type "${MAINNET_PHRASE}" at the prompt, or pass --yes-mainnet in scripts.`);
  }
}

// Fee guards for files --------------------------------------------------------------------

export const OVERRIDE_FLAG = 'override-fee-guard';

export interface Guarded {
  analysis: TxAnalysis;
  feeCheck: FeeCheckResult;
  overridden: boolean;
}

/**
 * Re-checks a transaction file that this run did not build (a file from another machine, the browser tools,
 * or yesterday). Two layers:
 *  1. Hard refusals that no flag can lift: the transaction is invalid or non-standard, outputs exceed inputs,
 *     or the effective fee rate is above Core's high-fee warning level.
 *  2. Core's `checkTransactionFee` guards (funds, absolute ceiling, relative to the expected fee, relay minimum).
 *     These can be lifted with --override-fee-guard, which is loud on purpose.
 * The fee rate used for the expected fee is `--fee-rate` or the recommended 0.01 DOGE/kB. The file's own statement
 * about the rate is NOT trusted: whoever edited the file could have raised it to widen the guard.
 */
export function guardFile(out: Out, a: ParsedArgs, f: TxFile, opts: { feeRate?: bigint | undefined } = {}): Guarded {
  const analysis = analyze(f.tx, f.inputs, f.network);
  if (!analysis.consensusOk) throw refused('INVALID_TX', `The transaction is invalid: ${analysis.consensusReason}.`);
  if (!analysis.standard.standard) throw refused('NON_STANDARD', `The transaction is not standard (${analysis.standard.reason}); nodes would not relay it.`);
  if (analysis.fee < 0n) throw refused('NEGATIVE_FEE', 'The outputs are worth more than the inputs.');
  const size = Math.max(analysis.size, f.estimatedSize);
  if (size > 0 && (analysis.fee * 1000n) / BigInt(size) > HIGH_FEE_RATE) {
    throw refused('FEE_TOO_HIGH', `The effective fee rate is above ${doge(HIGH_FEE_RATE)}/kB. No option lifts this limit.`);
  }
  const rate = opts.feeRate ?? parseFeeRate(a) ?? DEFAULT_FEE_RATE;
  const feeCheck = checkTransactionFee(f.tx, f.inputs, { feeRate: rate, requirePrevTx: true });
  if (feeCheck.ok) return { analysis, feeCheck, overridden: false };
  const lines = feeCheck.failures.map((x) => `  - ${x.message}`).join('\n');
  if (flag(a, OVERRIDE_FLAG) && feeCheck.failures.every((x) => x.guard !== 'funds')) {
    out.warn(`FEE GUARD OVERRIDDEN by --${OVERRIDE_FLAG}. The fee check failed and you chose to continue:\n${lines}`);
    return { analysis, feeCheck, overridden: true };
  }
  const first = feeCheck.failures[0];
  throw refused(
    first?.code ?? 'FEE_TOO_HIGH',
    `This transaction file failed the fee check (fee ${doge(feeCheck.fee)}, size ${feeCheck.size} bytes, checked against ${doge(rate)}/kB):\n${lines}\n` +
      `Nothing was ${'signed or sent'}. If the file was made with a different fee rate, pass the same --fee-rate. ` +
      `Only if you have checked the fee yourself and accept the risk, add --${OVERRIDE_FLAG}.`,
  );
}

