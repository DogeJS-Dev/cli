import {
  type Transaction, type Utxo as CoreUtxo, DogeError, MAX_STANDARD_TX_WEIGHT, TransactionBuilder,
  encodeTransactionHex, getTxid, signInputs, verifyTransaction,
} from '@dogejs/core';
import { BackendError } from '@dogejs/backends';
import { type CommandDef, BACKEND_OPTS, FEE_GUARD_OPTS, FEE_OPTS, KEY_OPTS, MAINNET_OPTS, flag, intOpt, str } from '../args.js';
import { type SourceAddress, createBackend, fetchSpendable } from '../backends.js';
import { type ParsedCsv, type PayoutRow, type RowStatus, type ReportRow, parsePayoutCsv, parseReport, renderReport } from '../csv.js';
import { Out, defaultName, readTextFile, replaceFile, writeOutputFile } from '../io.js';
import { type BatchState, type LoadedPlan, type PlanBatch, makePlan, parsePlan, reportRows } from '../plan.js';
import { type DerivedKey, deriveSigningKeys, parseKeyMaterial, readSecretText } from '../secrets.js';
import { broadcastOnce, checkInputsUnspent, isKnown } from '../send.js';
import { DEFAULT_FEE_RATE, builderOptions, confirmMainnet, doge, guardFile, parseFeeRate, resolveNetwork } from '../spend.js';
import { analyze, createTxFile, sha256Hex, txFileToJson } from '../txfile.js';
import { VERSION } from '../version.js';
import { type RunCtx, CliError, EXIT, invalidInput, refused, usageError } from '../types.js';
import { assertNetworkAddress } from './build.js';
import type { Network } from '@dogejs/core';

type Built = ReturnType<TransactionBuilder['build']>;

interface PlannedBatch {
  rows: number[];
  /** What each row's recipient receives (same order as `rows`). */
  paid: bigint[];
  signed: Transaction;
  built: Built;
}

const MAX_SIZE = MAX_STANDARD_TX_WEIGHT / 4; // a transaction must be smaller than this many bytes

function formatIssues(csv: ParsedCsv): string {
  const shown = csv.issues.slice(0, 50).map((i) => `  line ${i.line}: ${i.message}`);
  if (csv.issues.length > 50) shown.push(`  ...and ${csv.issues.length - 50} more`);
  return `The CSV has ${csv.issues.length} problem${csv.issues.length === 1 ? '' : 's'}. Nothing was done.\n${shown.join('\n')}`;
}

/** Builds and signs transactions until every row is covered. Change of one feeds the next (chained). */
function planBatches(
  network: Network, rows: PayoutRow[], pool: CoreUtxo[], keys: DerivedKey[], changeAddress: string, feeRate: bigint | undefined, maxOutputs: number, subtractFee: boolean,
): PlannedBatch[] {
  const result: PlannedBatch[] = [];
  let remaining = rows.slice();
  const wifs = keys.map((k) => k.wif);
  const changeKey = keys.find((k) => k.address === changeAddress);
  const attempt = (n: number): Built | null => {
    const count = Math.min(n, remaining.length);
    const b = new TransactionBuilder({ ...builderOptions(network, feeRate), ...(subtractFee ? { subtractFeeFrom: Array.from({ length: count }, (_x, i) => i) } : {}) });
    for (const u of pool) b.addUtxo(u);
    for (const r of remaining.slice(0, n)) b.addOutput(r.address, r.amountKoinu);
    try {
      return b.setChangeAddress(changeAddress).build();
    } catch (e) {
      if (e instanceof DogeError && e.code === 'NON_STANDARD') return null; // too big for one standard transaction
      throw e;
    }
  };
  while (remaining.length > 0) {
    const hi = Math.min(remaining.length, maxOutputs);
    let n = hi;
    let built = attempt(hi);
    if (!built) {
      let lo = 0; // known to fit (0 = unknown)
      let top = hi; // known not to fit
      let best: Built | null = null;
      while (top - lo > 1) {
        const mid = Math.floor((lo + top) / 2);
        const t = attempt(mid);
        if (t) {
          lo = mid;
          best = t;
        } else top = mid;
      }
      if (!best) throw refused('TOO_LARGE', 'Even a single payment does not fit into a standard transaction with the available outputs.');
      n = lo;
      built = best;
    }
    const signed = signInputs(built.tx, built.prevouts, wifs);
    if (!verifyTransaction(signed, built.prevouts).valid) throw new CliError(EXIT.FAILURE, 'SELF_CHECK', 'A signature failed its own check. Nothing was written.');
    result.push({ rows: remaining.slice(0, n).map((r) => r.row), paid: remaining.slice(0, n).map((_r, i) => (signed.outputs[i] as { value: bigint }).value), signed, built });
    remaining = remaining.slice(n);
    // Chain: spent outputs leave the pool, the change output joins it (its previous transaction is the signed one).
    const spent = new Set(built.prevouts.map((p) => `${p.txid}:${p.vout}`));
    pool = pool.filter((u) => !spent.has(`${u.txid}:${u.vout}`));
    if (built.changeIndex >= 0) {
      const o = signed.outputs[built.changeIndex] as { value: bigint; script: Uint8Array };
      pool.push({
        txid: getTxid(signed), vout: built.changeIndex, value: o.value, script: o.script, prevTxHex: encodeTransactionHex(signed),
        ...(changeKey && !changeKey.compressed ? { compressed: false } : {}),
      });
    }
  }
  return result;
}

function statesFromReport(plan: LoadedPlan, report: ReportRow[] | null): Map<number, BatchState> {
  const m = new Map<number, BatchState>();
  for (const b of plan.batches) {
    const mine = (report ?? []).filter((r) => r.batch === b.index);
    const has = (s: RowStatus): ReportRow | undefined => mine.find((r) => r.status === s);
    let status: RowStatus = 'planned';
    if (mine.length > 0 && mine.every((r) => r.status === 'sent')) status = 'sent';
    else if (has('failed')) status = 'failed';
    else if (has('broadcasting')) status = 'broadcasting';
    m.set(b.index, { status, detail: (has(status === 'sent' ? 'sent' : status)?.detail) ?? '' });
  }
  return m;
}

const planPath = (report: string): string => `${report}.plan.json`;

async function runBatches(
  ctx: RunCtx, out: Out, a: Parameters<CommandDef['run']>[1], plan: LoadedPlan, states: Map<number, BatchState>, reportPath: string,
): Promise<void> {
  const backend = await createBackend(ctx, a, out, plan.network);
  const ui = out.ui;
  const save = (): Promise<void> => replaceFile(ctx, reportPath, renderReport(reportRows(plan, states)));
  const total = plan.batches.length;
  const alreadySent = (): number => [...states.values()].filter((s) => s.status === 'sent').length;
  for (const b of plan.batches) {
    if (states.get(b.index)?.status === 'sent') continue;
    const txid = getTxid(b.file.tx);
    out.progress.update(`Sending transaction ${b.index} of ${total}  ${ui.bar(alreadySent(), total)}`);
    // Write-ahead: record the intent before anything leaves this machine.
    states.set(b.index, { status: 'broadcasting', detail: 'sending' });
    await save();
    try {
      let how: string;
      if (await isKnown(backend, txid)) how = 'already known to the node';
      else {
        const spent = await checkInputsUnspent(backend, b.file.tx, txid, ctx.signal);
        if (spent) {
          states.set(b.index, { status: 'failed', detail: `input ${spent.outpoint} is already spent by ${spent.by}` });
          for (const later of plan.batches.filter((x) => x.index > b.index)) states.set(later.index, { status: 'blocked', detail: `waiting for batch ${b.index}` });
          await save();
          out.warn(`batch ${b.index} cannot be sent: input ${spent.outpoint} is already spent by transaction ${spent.by}. Nothing was sent for this batch.`);
          out.progress.clear();
          return;
        }
        how = (await broadcastOnce(backend, encodeTransactionHex(b.file.tx), txid)) === 'accepted' ? 'accepted by the node' : 'already known to the node';
      }
      states.set(b.index, { status: 'sent', detail: how });
      await save();
      out.progress.clear();
      out.info(`${ui.mark('ok')} batch ${b.index}/${total}: ${txid} ${how} (${b.rows.length} payments)`);
    } catch (e) {
      out.progress.clear();
      if (e instanceof BackendError && e.code === 'REJECTED') {
        states.set(b.index, { status: 'failed', detail: `rejected: ${e.message.slice(0, 160)}` });
        for (const later of plan.batches.filter((x) => x.index > b.index)) states.set(later.index, { status: 'blocked', detail: `waiting for batch ${b.index}` });
        await save();
        out.warn(`batch ${b.index} was rejected by the node: ${e.message}`);
        return;
      }
      // Unknown outcome (network trouble, timeout): the status stays "broadcasting"; resume checks the chain first.
      states.set(b.index, { status: 'broadcasting', detail: 'outcome unknown (backend error); run again with --resume' });
      await save().catch(() => undefined);
      throw e;
    }
  }
  out.progress.clear();
}

function batchTable(out: Out, plan: LoadedPlan, states: ReadonlyMap<number, BatchState>): string[] {
  const rows = plan.batches.map((b) => {
    const an = analyze(b.file.tx, b.file.inputs, plan.network);
    return [String(b.index), String(b.rows.length), doge(an.fee).replace(' DOGE', ''), getTxid(b.file.tx), states.get(b.index)?.status ?? 'planned'];
  });
  return out.ui.table(
    [{ header: 'Tx', align: 'right', fixed: true }, { header: 'Payments', align: 'right', fixed: true }, { header: 'Fee DOGE', align: 'right', fixed: true }, { header: 'Txid', min: 16 }, { header: 'Status', status: true, fixed: true }],
    rows, { indent: 2 },
  );
}

/** First rows of the payment list as an aligned table (the report has all of them). */
function rowTable(out: Out, plan: LoadedPlan, states: ReadonlyMap<number, BatchState>, limit = 15): string[] {
  const batchOf = new Map<number, number>();
  for (const b of plan.batches) for (const r of b.rows) batchOf.set(r, b.index);
  const subtract = plan.rows.some((r) => r.paidKoinu !== undefined);
  const shown = plan.rows.slice(0, limit);
  const lines = out.ui.table(
    [
      { header: 'Row', align: 'right', fixed: true },
      { header: subtract ? 'Typed' : 'DOGE', align: 'right', fixed: true },
      ...(subtract ? [{ header: 'Receives', align: 'right' as const, fixed: true }] : []),
      { header: 'To', fixed: true },
      { header: 'Label', min: 6 },
      { header: 'Tx', align: 'right', fixed: true },
      { header: 'Status', status: true, fixed: true },
    ],
    shown.map((r) => [
      String(r.row), doge(r.amountKoinu).replace(' DOGE', ''), ...(subtract ? [doge(r.paidKoinu ?? r.amountKoinu).replace(' DOGE', '')] : []), r.address, r.label,
      String(batchOf.get(r.row) ?? ''), states.get(batchOf.get(r.row) ?? 0)?.status ?? 'planned',
    ]),
    { indent: 2 },
  );
  if (plan.rows.length > limit) lines.push(`  ${out.ui.sym.ellipsis} and ${plan.rows.length - limit} more rows (all of them are in the report CSV)`);
  return lines;
}

function finish(out: Out, plan: LoadedPlan, states: Map<number, BatchState>, reportPath: string, extra: Record<string, unknown>): number {
  const all = plan.batches.map((b) => ({ batch: b.index, txid: getTxid(b.file.tx), payments: b.rows.length, ...states.get(b.index)! }));
  const sent = all.filter((b) => b.status === 'sent').length;
  const failed = all.filter((b) => b.status === 'failed').length;
  out.info('');
  out.info(out.ui.paint('bold', 'Transactions'));
  out.lines(batchTable(out, plan, states));
  out.info('');
  out.info(`Report: ${reportPath}`);
  out.info(`${failed ? out.ui.mark('bad') : sent === all.length ? out.ui.mark('ok') : out.ui.mark('warn')} Transactions: ${sent} of ${all.length} sent${failed ? `, ${failed} ${out.ui.status('failed')}` : ''}.`);
  out.done({ report: reportPath, plan: planPath(reportPath), network: plan.network.name, transactions: all, sent, total: all.length, ...extra });
  if (failed) return EXIT.PARTIAL;
  return EXIT.OK;
}

function planSummary(out: Out, plan: LoadedPlan): { lines: string[]; box: string[]; data: Record<string, unknown> } {
  let fee = 0n;
  let sent = 0n;
  let change = 0n;
  let changeAddr: string | null = null;
  const subtract = plan.rows.some((r) => r.paidKoinu !== undefined);
  for (const b of plan.batches) {
    const an = analyze(b.file.tx, b.file.inputs, plan.network);
    fee += an.fee;
    const ci = b.file.changeIndex;
    if (ci >= 0) {
      change = an.outputs[ci]!.valueKoinu;
      changeAddr = an.outputs[ci]!.address;
    }
    sent += an.outputTotal - (ci >= 0 ? an.outputs[ci]!.valueKoinu : 0n);
  }
  const typed = plan.rows.reduce((s, r) => s + r.amountKoinu, 0n);
  const ui = out.ui;
  const kv = (k: string, v: string): string => ui.kv(k, v, 15);
  const lines = [
    kv('Network:', plan.network.name === 'mainnet' ? `${ui.paint('bad', 'mainnet')}  ${ui.paint('bad', '(real DOGE, not audited)')}` : plan.network.name),
    kv('Payments:', `${plan.rows.length} in ${plan.batches.length} transaction${plan.batches.length === 1 ? '' : 's'} (each under ${MAX_SIZE} bytes)`),
    kv('Total sent:', doge(sent)),
    ...(subtract ? [kv('You typed:', `${doge(typed)} in the CSV; recipients receive ${doge(sent)} (${doge(typed - sent)} less)`)] : []),
    kv('Fee:', `${doge(fee)} in total`),
    ...ui.kvWrap('Paid by:', subtract
      ? 'the recipients. In each transaction the fee is split equally between its payments and taken out of the amounts in the CSV, so every recipient receives less than the CSV says (the report shows what each receives).'
      : 'you. It comes on top of the amounts, so every recipient gets exactly the amount in the CSV.'),
    kv('Outputs:', `${plan.rows.length} payments + ${plan.batches.filter((b) => b.file.changeIndex >= 0).length} change`),
    changeAddr ? kv('Change:', `${doge(change)} to ${changeAddr} (after the last transaction)`) : kv('Change:', 'none'),
  ];
  return {
    lines,
    box: ui.box('Payout plan', lines),
    data: { totalSentKoinu: sent, feeKoinu: fee, outputCount: plan.rows.length, changeAddress: changeAddr, changeKoinu: change, feeMode: subtract ? 'subtract-fee' : 'standard' },
  };
}

export const payoutCmd: CommandDef = {
  name: 'payout',
  summary: 'Pay many addresses from a CSV. Dry run by default; resumable without ever paying twice.',
  usage: 'dogejs payout --csv FILE (--key-file PATH | ...) --esplora URL [--broadcast] [--report FILE]\n       dogejs payout --resume REPORT.csv [--broadcast] (--esplora URL | --rpc URL)',
  options: [
    ...MAINNET_OPTS,
    ...BACKEND_OPTS,
    ...KEY_OPTS,
    ...FEE_OPTS,
    { name: 'csv', type: 'string', arg: 'FILE', desc: 'Payments: header "address,amount" or "address,amount,label". Amounts are decimal DOGE strings.' },
    { name: 'report', type: 'string', arg: 'FILE', desc: 'Result report CSV to create (default: timestamped). The plan goes to FILE.plan.json. Existing files are never overwritten.' },
    { name: 'resume', type: 'string', arg: 'REPORT', desc: 'Continue a payout from its report. Re-sends only the transactions already signed in the plan.' },
    { name: 'allow-duplicates', type: 'boolean', desc: 'Allow the same address on several rows (default: refuse).' },
    { name: 'max-outputs', type: 'string', arg: 'N', desc: 'Pay at most N addresses per transaction (default: as many as a standard transaction allows).' },
    { name: 'change', type: 'string', arg: 'ADDRESS', desc: 'Where change goes (default: the first address of your key).' },
    { name: 'subtract-fee', type: 'boolean', desc: 'Take the fee out of the CSV amounts (split equally inside each transaction) instead of adding it on top. Recipients then receive LESS than the CSV says; the report shows what each receives.' },
    FEE_GUARD_OPTS[1] as (typeof FEE_GUARD_OPTS)[number],
    { name: 'broadcast', type: 'boolean', desc: 'Send the transactions. Without it nothing is sent: you get the summary, the signed plan and the report.' },
  ],
  notes: [
    'Order of work: the CSV is checked and its totals are shown first, then the transactions are built and signed in memory, then (on mainnet) you confirm, then the plan and report are written, then, only with --broadcast, the transactions are sent.',
    'Safe to repeat: after a crash run the same command with --resume REPORT --broadcast. It checks the chain before sending and never builds a new transaction.',
    'Who pays the fee: by default you do, on top of the CSV amounts. With --subtract-fee the recipients pay it, equally within each transaction, so they receive less than the CSV says; the summary and the report show what each receives. Rows near the minimum output (0.01 DOGE) can make this refuse.',
    'Before a resumed transaction is sent, the fee guards are checked again on the signed transaction in the plan, and its inputs are looked up: if one is already spent by another transaction, that batch is not sent. --override-fee-guard lifts only the fee check.',
    'Exit 6 means some transactions were rejected; the report says which rows are unpaid.',
  ],
  examples: [
    'dogejs payout --csv payouts.csv --key-file key.txt --esplora https://your-indexer.example',
    'dogejs payout --resume payout-report.csv --broadcast --esplora https://your-indexer.example',
  ],
  async run(ctx, a) {
    const out = new Out(ctx, a);
    const resume = str(a, 'resume');
    const broadcast = flag(a, 'broadcast');
    if (resume !== undefined) {
      if (str(a, 'report') !== undefined) throw usageError('--resume takes the report path; do not combine it with --report.');
      const pp = planPath(resume);
      if (!(await ctx.fs.stat(pp))) throw invalidInput('PLAN_MISSING', `The plan file ${pp} is missing, so this payout cannot be resumed safely.`);
      const plan = parsePlan(await readTextFile(ctx, pp, 'plan file'));
      const csvArg = str(a, 'csv');
      if (csvArg !== undefined && sha256Hex(await readTextFile(ctx, csvArg, 'CSV')) !== plan.json.csvSha256) throw refused('CSV_CHANGED', 'The CSV is not the one this payout was planned from. Nothing was done.');
      let report: ReportRow[] | null = null;
      if (await ctx.fs.stat(resume)) {
        const r = parseReport(await readTextFile(ctx, resume, 'report'));
        if ('error' in r) throw invalidInput('REPORT_INVALID', `Invalid report: ${r.error}.`);
        report = r;
      } else out.warn('The report file is missing; it will be rebuilt from the plan, and the chain is checked before anything is sent.');
      const states = statesFromReport(plan, report);
      for (const b of plan.batches) guardFile(out, a, b.file); // refuses before anything is sent
      const { lines, box, data } = planSummary(out, plan);
      out.info(`Resuming payout of ${plan.rows.length} payments (${doge(plan.rows.reduce((s, r) => s + r.amountKoinu, 0n))}).`);
      out.lines(box);
      out.lines(rowTable(out, plan, states));
      if (!broadcast) {
        out.info('Dry run: nothing was sent. Add --broadcast to send the remaining transactions.');
        return finish(out, plan, states, resume, { broadcast: false, ...data });
      }
      await confirmMainnet(ctx, out, a, plan.network, lines, 'payout');
      await runBatches(ctx, out, a, plan, states, resume);
      return finish(out, plan, states, resume, { broadcast: true, ...data });
    }

    // --- new payout
    const network = resolveNetwork(a);
    const csvPath = str(a, 'csv');
    if (!csvPath) throw usageError('Give --csv FILE (or --resume REPORT).');
    const csvText = await readTextFile(ctx, csvPath, 'CSV');
    const csv = parsePayoutCsv(csvText, network, { allowDuplicates: flag(a, 'allow-duplicates') });
    if (csv.issues.length > 0) throw invalidInput('CSV_INVALID', formatIssues(csv));
    const total = csv.rows.reduce((s, r) => s + r.amountKoinu, 0n);
    out.info(`Payout CSV: ${csv.rows.length} payments to ${new Set(csv.rows.map((r) => r.address)).size} address${new Set(csv.rows.map((r) => r.address)).size === 1 ? '' : 'es'}, total ${doge(total)} on ${network.name}.`);
    if (csv.duplicateAddresses.length) out.warn(`${csv.duplicateAddresses.length} address(es) appear more than once (allowed by --allow-duplicates).`);
    const reportPath = str(a, 'report') ?? defaultName(ctx, 'payout-report', 'csv');
    for (const p of [reportPath, planPath(reportPath)]) {
      if (await ctx.fs.stat(p)) throw refused('EXISTS', `"${p}" already exists. Payout state is never overwritten (that could cause a double payment). Use another --report name, or --resume.`);
    }
    const feeRate = parseFeeRate(a);
    const maxOutputs = intOpt(a, 'max-outputs', Number.MAX_SAFE_INTEGER, 1);
    const change = str(a, 'change');
    if (change) assertNetworkAddress(change, network);

    const text = await readSecretText(ctx, a, out);
    const keys = deriveSigningKeys(ctx, a, parseKeyMaterial(ctx, text, network), network);
    const changeAddress = change ?? (keys[0] as DerivedKey).address;
    const backend = await createBackend(ctx, a, out, network, { addressIndex: true });
    const sources: SourceAddress[] = [...new Map(keys.map((k) => [k.address, k])).values()].map((k) => ({ address: k.address, ...(k.compressed ? {} : { compressed: false }) }));
    out.note('Reading unspent outputs and previous transactions from your backend...');
    const spendable = await fetchSpendable(backend, sources, network, { allowUnconfirmed: flag(a, 'allow-unconfirmed') });
    const available = spendable.reduce((s, x) => s + x.utxo.value, 0n);
    const subtractFee = flag(a, 'subtract-fee');
    if (available < total) throw refused('INSUFFICIENT_FUNDS', `The payments need ${doge(total)}${subtractFee ? '' : ' plus fees'}, but your keys have only ${doge(available)} spendable (confirmed outputs${flag(a, 'allow-unconfirmed') ? ' and unconfirmed' : ' only'}).`);
    let planned: PlannedBatch[];
    try {
      planned = planBatches(network, csv.rows, spendable.map((s) => s.utxo), keys, changeAddress, feeRate, maxOutputs, subtractFee);
    } catch (e) {
      if (e instanceof DogeError) throw refused(e.code, e.message);
      throw e;
    }
    const created = new Date(ctx.now()).toISOString();
    const paidOf = new Map<number, bigint>();
    if (subtractFee) for (const p of planned) p.rows.forEach((rn, k) => paidOf.set(rn, p.paid[k] as bigint));
    const planRows = csv.rows.map((r) => (paidOf.has(r.row) ? { ...r, paidKoinu: paidOf.get(r.row) as bigint } : r));
    const batches: PlanBatch[] = planned.map((p, i) => ({
      index: i + 1,
      rows: p.rows,
      tx: txFileToJson(createTxFile({
        network, tx: p.signed, prevouts: p.built.prevouts, changeIndex: p.built.changeIndex, feeRate: feeRate ?? DEFAULT_FEE_RATE, created,
        note: `Built by dogejs payout ${VERSION}, batch ${i + 1} of ${planned.length}. Fee mode: ${subtractFee ? 'subtract-fee' : 'standard'}.`, requirePrevTx: true,
      })),
    }));
    const planJson = makePlan({ network, created, csvSha256: sha256Hex(csvText), rows: planRows, batches });
    const plan = parsePlan(JSON.stringify(planJson)); // the exact checks that resume will apply
    for (const b of plan.batches) guardFile(out, a, b.file);
    const { lines, box, data } = planSummary(out, plan);
    out.lines(box);
    if (plan.batches.length > 20) out.warn(`${plan.batches.length} chained transactions: nodes limit unconfirmed chains (Dogecoin Core default: 25). Use --resume later to send the rest after confirmations.`);
    await confirmMainnet(ctx, out, a, network, lines, 'payout');

    const states = new Map<number, BatchState>(plan.batches.map((b) => [b.index, { status: 'planned' as RowStatus, detail: '' }]));
    await writeOutputFile(ctx, planPath(reportPath), JSON.stringify(planJson, null, 2) + '\n');
    await writeOutputFile(ctx, reportPath, renderReport(reportRows(plan, states)));
    out.lines(rowTable(out, plan, states));
    out.info(`Wrote ${planPath(reportPath)} (signed transactions) and ${reportPath}.`);
    if (!broadcast) {
      out.info(`Dry run: nothing was sent. To send: dogejs payout --resume ${reportPath} --broadcast --esplora URL`);
      return finish(out, plan, states, reportPath, { broadcast: false, ...data });
    }
    await runBatches(ctx, out, a, plan, states, reportPath);
    return finish(out, plan, states, reportPath, { broadcast: true, ...data });
  },
};
