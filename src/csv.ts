/** Strict CSV for payouts and the payout report. No floats: amounts are decimal strings parsed to koinu. */
import { DISCARD_THRESHOLD, MAX_MONEY, decodeAddress, parseDoge, type Network } from '@dogejs/core';

export interface PayoutRow {
  /** 1-based data row number (the stable id of a payment). */
  row: number;
  /** Line number in the CSV file. */
  line: number;
  address: string;
  amountKoinu: bigint;
  /** Set by `payout --subtract-fee`: what the recipient really gets (the amount minus the fee share). */
  paidKoinu?: bigint;
  label: string;
}

export interface CsvIssue {
  line: number;
  message: string;
}

/** Splits one CSV line (RFC 4180 subset: quotes, "" escapes, no multi-line fields). Returns null with a reason on error. */
export function splitCsvLine(line: string): { fields: string[] } | { error: string } {
  const fields: string[] = [];
  let i = 0;
  for (;;) {
    let field = '';
    if (line[i] === '"') {
      i++;
      for (;;) {
        if (i >= line.length) return { error: 'unterminated quote' };
        const c = line[i] as string;
        if (c === '"') {
          if (line[i + 1] === '"') {
            field += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        field += c;
        i++;
      }
      if (i < line.length && line[i] !== ',') return { error: 'text after a closing quote' };
    } else {
      while (i < line.length && line[i] !== ',') {
        if (line[i] === '"') return { error: 'a quote inside an unquoted field' };
        field += line[i];
        i++;
      }
    }
    fields.push(field);
    if (i >= line.length) return { fields };
    i++; // comma
    if (i >= line.length) {
      fields.push('');
      return { fields };
    }
  }
}

export function csvEscape(v: string): string {
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v; // spreadsheet formula injection
  return /[",\n\r]/.test(safe) || safe !== safe.trim() ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export interface ParsedCsv {
  rows: PayoutRow[];
  issues: CsvIssue[];
  duplicateAddresses: string[];
}

const HEADERS = ['address,amount', 'address,amount,label'];

export function parsePayoutCsv(text: string, network: Network, opts: { allowDuplicates: boolean }): ParsedCsv {
  const issues: CsvIssue[] = [];
  const rows: PayoutRow[] = [];
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (/\r(?!\n)/.test(src)) issues.push({ line: 1, message: 'a bare carriage return; use LF or CRLF line endings' });
  const lines = src.split(/\r\n|\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) return { rows, issues: [{ line: 1, message: 'the file is empty' }], duplicateAddresses: [] };
  const header = lines[0] as string;
  if (!HEADERS.includes(header)) {
    issues.push({ line: 1, message: 'the first line must be the header "address,amount" or "address,amount,label"' });
    return { rows, issues, duplicateAddresses: [] };
  }
  const cols = header.split(',').length;
  const seen = new Map<string, number[]>();
  for (let idx = 1; idx < lines.length; idx++) {
    const line = idx + 1;
    const text1 = lines[idx] as string;
    const err = (message: string): void => void issues.push({ line, message });
    if (text1 === '') {
      err('empty line');
      continue;
    }
    const sp = splitCsvLine(text1);
    if ('error' in sp) {
      err(sp.error);
      continue;
    }
    if (sp.fields.length !== cols) {
      err(`expected ${cols} columns, found ${sp.fields.length}`);
      continue;
    }
    const [address, amount, label = ''] = sp.fields as [string, string, string?];
    if (address !== address.trim() || amount !== amount.trim()) {
      err('spaces around a value');
      continue;
    }
    let ok = true;
    try {
      decodeAddress(address, network);
    } catch (e) {
      ok = false;
      err((e as { code?: string }).code === 'WRONG_NETWORK' ? `address is not a ${network.name} address` : 'invalid address');
    }
    let value = 0n;
    try {
      value = parseDoge(amount);
    } catch {
      ok = false;
      err(`amount "${amount.length > 30 ? amount.slice(0, 30) + '...' : amount}" is not a plain decimal DOGE amount with at most 8 decimals (no exponents, signs or separators)`);
    }
    if (ok && value < DISCARD_THRESHOLD) {
      ok = false;
      err(`amount is below the 0.01 DOGE minimum output`);
    }
    if (ok && value > MAX_MONEY) {
      ok = false;
      err('amount is too large');
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(label) || label.length > 200) {
      ok = false;
      err('label has control characters or is longer than 200 characters');
    }
    const list = seen.get(address) ?? [];
    list.push(line);
    seen.set(address, list);
    if (ok) rows.push({ row: rows.length + 1, line, address, amountKoinu: value, label });
  }
  const duplicateAddresses: string[] = [];
  for (const [addr, ls] of seen) {
    if (ls.length > 1) {
      duplicateAddresses.push(addr);
      if (!opts.allowDuplicates) issues.push({ line: ls[1] as number, message: `duplicate address (also on line ${ls[0]}); pass --allow-duplicates if paying twice is intended` });
    }
  }
  issues.sort((a, b) => a.line - b.line);
  if (rows.length === 0 && issues.length === 0) issues.push({ line: 1, message: 'the file has no payments' });
  // Row numbers must be dense and stable; with errors nothing proceeds anyway.
  return { rows, issues, duplicateAddresses };
}

// Report ------------------------------------------------------------------------------

export const REPORT_HEADER = 'row,line,address,amount,label,batch,status,txid,detail';
export type RowStatus = 'planned' | 'broadcasting' | 'sent' | 'failed' | 'blocked';
const STATUSES: RowStatus[] = ['planned', 'broadcasting', 'sent', 'failed', 'blocked'];

export interface ReportRow {
  row: number;
  line: number;
  address: string;
  amount: string;
  label: string;
  batch: number;
  status: RowStatus;
  txid: string;
  detail: string;
}

export function renderReport(rows: readonly ReportRow[]): string {
  const out = [REPORT_HEADER];
  for (const r of rows) {
    out.push([r.row, r.line, r.address, r.amount, csvEscape(r.label), r.batch, r.status, r.txid, csvEscape(r.detail)].join(','));
  }
  return out.join('\n') + '\n';
}

export function parseReport(text: string): ReportRow[] | { error: string } {
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines[0] !== REPORT_HEADER) return { error: 'not a DogeJS payout report (unexpected header)' };
  const rows: ReportRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const sp = splitCsvLine(lines[i] as string);
    if ('error' in sp || sp.fields.length !== 9) return { error: `line ${i + 1} is malformed` };
    const [row, line, address, amount, label, batch, status, txid, detail] = sp.fields as string[] as [string, string, string, string, string, string, string, string, string];
    if (!STATUSES.includes(status as RowStatus) || !/^\d+$/.test(row) || !/^\d+$/.test(line) || !/^\d+$/.test(batch)) return { error: `line ${i + 1} has an invalid value` };
    rows.push({ row: Number(row), line: Number(line), address, amount, label, batch: Number(batch), status: status as RowStatus, txid, detail });
  }
  return rows;
}
