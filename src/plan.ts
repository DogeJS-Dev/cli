/**
 * The payout plan file ("dogejs-payout-plan"): every payment row, and the fully SIGNED
 * transaction for each batch (as a regular transaction file, version 2 when written; version 1 plans from
 * command-line tool 0.1, which embed version 1 transaction files, are still read). It is written, together with the report,
 * before anything is broadcast. Resuming only ever re-sends these exact transactions, so a crash can
 * never lead to a payment being built a second time with different inputs.
 */
import { type Network, formatDoge, getNetwork, getTxid, jsonChecksum } from '@dogejs/core';
import { type RowStatus, type ReportRow, type PayoutRow } from './csv.js';
import { type LoadedTxFile, readTxFile, txFileToJson } from './txfile.js';
import { invalidInput } from './types.js';

const checksumOf = jsonChecksum;
type TxFileJson = ReturnType<typeof txFileToJson>;

export interface PlanBatch {
  index: number;
  /** Row numbers paid by this batch, in output order. */
  rows: number[];
  tx: TxFileJson;
}

export interface PlanJson {
  format: 'dogejs-payout-plan';
  version: 1 | 2;
  network: string;
  created: string;
  csvSha256: string;
  /** `paidKoinu` is present only when the fee was taken from the payments (--subtract-fee): what the recipient really gets. */
  rows: { row: number; line: number; address: string; amountKoinu: string; paidKoinu?: string; label: string }[];
  batches: PlanBatch[];
  checksum: string;
}

export interface LoadedPlan {
  json: PlanJson;
  network: Network;
  rows: PayoutRow[];
  batches: (PlanBatch & { file: LoadedTxFile })[];
}

export function makePlan(p: { network: Network; created: string; csvSha256: string; rows: readonly PayoutRow[]; batches: PlanBatch[] }): PlanJson {
  const body = {
    format: 'dogejs-payout-plan' as const,
    version: 2 as const,
    network: p.network.name,
    created: p.created,
    csvSha256: p.csvSha256,
    rows: p.rows.map((r) => ({ row: r.row, line: r.line, address: r.address, amountKoinu: r.amountKoinu.toString(), ...(r.paidKoinu !== undefined ? { paidKoinu: r.paidKoinu.toString() } : {}), label: r.label })),
    batches: p.batches,
  };
  return { ...body, checksum: checksumOf(body) };
}

const bad = (m: string): never => {
  throw invalidInput('PLAN_INVALID', `Invalid payout plan: ${m}`);
};

export function parsePlan(text: string): LoadedPlan {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return bad('not valid JSON.');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return bad('the top level must be an object.');
  const o = raw as Record<string, unknown>;
  if (o.format !== 'dogejs-payout-plan' || (o.version !== 1 && o.version !== 2)) return bad('not a DogeJS payout plan (version 1 or 2).');
  const keys = ['format', 'version', 'network', 'created', 'csvSha256', 'rows', 'batches', 'checksum'];
  for (const k of Object.keys(o)) if (!keys.includes(k)) return bad(`unknown field "${k}".`);
  for (const k of keys) if (!(k in o)) return bad(`missing field "${k}".`);
  const { checksum, ...body } = o;
  if (checksumOf(body) !== checksum) throw invalidInput('PLAN_CHECKSUM', 'Invalid payout plan: the checksum does not match. The plan file was edited or is corrupted; do not resume from it.');
  if (o.network !== 'mainnet' && o.network !== 'testnet' && o.network !== 'regtest') return bad('"network" is not valid.');
  const network = getNetwork(o.network);
  if (!Array.isArray(o.rows) || !Array.isArray(o.batches)) return bad('"rows" and "batches" must be arrays.');
  const rows: PayoutRow[] = (o.rows as Record<string, unknown>[]).map((r, i) => {
    if (typeof r.address !== 'string' || typeof r.amountKoinu !== 'string' || !/^\d{1,19}$/.test(r.amountKoinu) || typeof r.label !== 'string' || r.row !== i + 1 || !Number.isInteger(r.line)) return bad(`rows[${i}] is malformed.`);
    const paid = r.paidKoinu;
    if (paid !== undefined && (typeof paid !== 'string' || !/^\d{1,19}$/.test(paid) || BigInt(paid) > BigInt(r.amountKoinu) || BigInt(paid) === 0n)) return bad(`rows[${i}] has an invalid paidKoinu.`);
    return { row: r.row as number, line: r.line as number, address: r.address, amountKoinu: BigInt(r.amountKoinu), ...(paid !== undefined ? { paidKoinu: BigInt(paid as string) } : {}), label: r.label };
  });
  const seen = new Set<number>();
  const batches = (o.batches as Record<string, unknown>[]).map((b, bi) => {
    if (b.index !== bi + 1 || !Array.isArray(b.rows) || b.tx === null || typeof b.tx !== 'object') return bad(`batches[${bi}] is malformed.`);
    let file: LoadedTxFile;
    try {
      file = readTxFile(JSON.stringify(b.tx));
    } catch (e) {
      return bad(`batch ${bi + 1} is not a valid transaction file (${e instanceof Error ? e.message : 'unreadable'}).`);
    }
    if (file.network.name !== network.name) return bad(`batch ${bi + 1} is for another network.`);
    if (file.state !== 'signed') return bad(`batch ${bi + 1} is not fully signed.`);
    const rowNums = b.rows as number[];
    const change = file.changeIndex;
    const payCount = file.tx.outputs.length - (change >= 0 ? 1 : 0);
    if (change >= 0 && change !== file.tx.outputs.length - 1) return bad(`batch ${bi + 1}: the change output must be last.`);
    if (payCount !== rowNums.length) return bad(`batch ${bi + 1}: the number of payments does not match its transaction.`);
    rowNums.forEach((rn, k) => {
      const r = rows[rn - 1];
      const out = file.summary.outputs[k];
      if (!r || seen.has(rn)) return bad(`batch ${bi + 1} lists row ${rn} twice or not at all.`);
      seen.add(rn);
      if (!out || out.address !== r.address || out.valueKoinu !== (r.paidKoinu ?? r.amountKoinu).toString()) return bad(`batch ${bi + 1}: output ${k} does not match row ${rn}.`);
    });
    return { index: bi + 1, rows: rowNums, tx: txFileToJson(file), file };
  });
  if (seen.size !== rows.length) return bad('some rows are not covered by any batch.');
  return { json: o as unknown as PlanJson, network, rows, batches };
}

export interface BatchState {
  status: RowStatus;
  detail: string;
}

/** Report rows for the current batch states. */
export function reportRows(plan: LoadedPlan, states: ReadonlyMap<number, BatchState>): ReportRow[] {
  const out: ReportRow[] = [];
  for (const b of plan.batches) {
    const st = states.get(b.index) ?? { status: 'planned' as RowStatus, detail: '' };
    const txid = txidOf(b.file); // once per batch: hashing a large transaction per row would be slow
    for (const rn of b.rows) {
      const r = plan.rows[rn - 1] as PayoutRow;
      out.push({
        row: r.row, line: r.line, address: r.address, amount: formatKoinu(r.paidKoinu ?? r.amountKoinu), label: r.label,
        batch: b.index, status: st.status, txid, detail: st.detail,
      });
    }
  }
  return out.sort((x, y) => x.row - y.row);
}

const txidOf = (f: LoadedTxFile): string => getTxid(f.tx);
const formatKoinu = (k: bigint): string => formatDoge(k, { minDecimals: 2 });
