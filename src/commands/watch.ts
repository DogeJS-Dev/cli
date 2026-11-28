import { parseDoge } from '@dogejs/core';
import { watchAddress, watchTransaction } from '@dogejs/backends';
import { type CommandDef, BACKEND_OPTS, NETWORK_OPTS, intOpt, str } from '../args.js';
import { createBackend } from '../backends.js';
import { Out } from '../io.js';
import { doge, resolveNetwork } from '../spend.js';
import { EXIT, usageError } from '../types.js';
import { assertNetworkAddress } from './build.js';

function seconds(v: string | undefined, name: string, def: number | undefined): number | undefined {
  if (v === undefined) return def;
  const n = Number(v);
  if (!/^\d+(\.\d+)?$/.test(v) || !(n > 0)) throw usageError(`--${name} must be a positive number of seconds.`);
  return n;
}

const clock = (ms: number): string => new Date(ms).toISOString().slice(11, 19);

export const watchCmd: CommandDef = {
  name: 'watch',
  summary: 'Wait for a payment to an address, or follow a payment you sent (--txid). Exits 0 when confirmed, 5 on timeout.',
  usage: 'dogejs watch ADDRESS --esplora URL [--amount DOGE] [--confirmations N] [--timeout SECONDS]\n       dogejs watch --txid TXID (--esplora URL | --rpc URL) [--confirmations N] [--timeout SECONDS]',
  positionals: { min: 0, max: 1 },
  options: [
    ...NETWORK_OPTS,
    ...BACKEND_OPTS,
    { name: 'txid', type: 'string', arg: 'TXID', desc: 'Follow one transaction you sent (for example after "dogejs broadcast") instead of waiting for a payment to an address.' },
    { name: 'amount', type: 'string', arg: 'DOGE', desc: 'Address mode: total to wait for, summed over payments (default: any amount, at least 1 koinu).' },
    { name: 'confirmations', type: 'string', arg: 'N', desc: 'Confirmations needed (default 1).' },
    { name: 'timeout', type: 'string', arg: 'SECONDS', desc: 'Give up after this long (exit 5). Default: wait until you stop it.' },
    { name: 'poll', type: 'string', arg: 'SECONDS', desc: 'Seconds between checks (default 15).' },
    { name: 'since', type: 'string', arg: 'UNIX|all', desc: 'Address mode: ignore confirmed payments in blocks older than this unix time. Default: the moment you start. "all" counts older ones too.' },
  ],
  notes: [
    'Give an ADDRESS (a payment you expect to receive) or --txid (a payment you sent), not both. --txid works with an Esplora indexer or with Dogecoin Core (--rpc); an address needs an indexer.',
    'On a terminal a status line shows the last check. With --json each event is one JSON object per line, and the last line says how it ended.',
    'This trusts the indexer you point it at. For goods of real value, confirm on your own node as well.',
  ],
  examples: [
    'dogejs watch nXXXX --esplora https://your-indexer.example --amount 10 --confirmations 2 --timeout 900',
    'dogejs watch --txid 4f5e...a1 --esplora https://your-indexer.example --confirmations 6',
  ],
  async run(ctx, a) {
    const out = new Out(ctx, a);
    const ui = out.ui;
    const network = resolveNetwork(a);
    const txid = str(a, 'txid');
    const address = a.positionals[0];
    if (txid !== undefined && address !== undefined) throw usageError('Give an ADDRESS or --txid, not both.');
    if (txid === undefined && address === undefined) throw usageError('Give an ADDRESS to wait for, or --txid TXID to follow a payment you sent.');
    if (txid !== undefined) {
      if (!/^[0-9a-fA-F]{64}$/.test(txid)) throw usageError('--txid must be 64 hex characters.');
      if (str(a, 'amount') !== undefined || str(a, 'since') !== undefined) throw usageError('--amount and --since are for an ADDRESS. With --txid they do nothing; remove them.');
    } else assertNetworkAddress(address as string, network);
    let min = 1n;
    const amt = str(a, 'amount');
    if (amt !== undefined) {
      try {
        min = parseDoge(amt);
      } catch {
        throw usageError('--amount must be a decimal DOGE amount with at most 8 decimals.');
      }
      if (min < 1n) throw usageError('--amount must be greater than zero.');
    }
    const confirmations = intOpt(a, 'confirmations', 1, 0, 1000);
    const timeout = seconds(str(a, 'timeout'), 'timeout', undefined);
    const poll = seconds(str(a, 'poll'), 'poll', 15) as number;
    const sinceArg = str(a, 'since');
    const since = sinceArg === 'all' ? undefined : sinceArg !== undefined ? Number(sinceArg) : Math.floor(ctx.now() / 1000);
    if (since !== undefined && !Number.isFinite(since)) throw usageError('--since must be a unix time in seconds, or "all".');
    const backend = await createBackend(ctx, a, out, network, { addressIndex: txid === undefined });

    const ac = new AbortController();
    const onAbort = (): void => ac.abort();
    ctx.signal?.addEventListener('abort', onAbort);
    let timedOut = false;
    const timer = timeout !== undefined ? setTimeout(() => { timedOut = true; ac.abort(); }, timeout * 1000) : undefined;
    const ev = (event: string, data: Record<string, unknown>, human: string): void => {
      if (out.json) out.event({ event, ...data });
      else {
        out.progress.clear();
        out.info(human);
      }
    };
    const onError = (e: { error: unknown; retryInMs: number }): void => {
      const msg = e.error instanceof Error ? e.error.message : String(e.error);
      out.progress.clear();
      ctx.stderr.write(`${ui.paint('warn', 'warning:')} backend problem, retrying in ${Math.round(e.retryInMs / 1000)} s: ${msg}\n`);
    };
    const confs = (n: number): string => `${n} confirmation${n === 1 ? '' : 's'}`;
    const checks = { n: 0 };
    const tick = (at: number, state: string): void => {
      checks.n++;
      out.progress.update(`${ui.sym.bullet} ${state}  ${ui.paint('dim', `last check ${clock(at)} UTC, ${checks.n} check${checks.n === 1 ? '' : 's'}, every ${poll} s`)}`);
    };

    if (txid !== undefined) {
      let confirmedDetail: { txid: string; confirmations: number } | undefined;
      let current = 0;
      let seen = false;
      const w = watchTransaction(backend, {
        txid: txid.toLowerCase(), confirmations, pollSeconds: poll, signal: ac.signal, stopWhenConfirmed: true, maxBackoffSeconds: Math.max(300, poll),
      });
      out.info(`Following ${txid.toLowerCase()} on ${network.name} until it has ${confs(confirmations)}...`);
      w.on('seen', (d) => {
        seen = true;
        current = d.confirmations;
        ev('seen', { txid: d.txid, confirmations: d.confirmations }, `${ui.mark('ok')} seen ${d.txid}: ${d.confirmations === 0 ? ui.status('unconfirmed') : confs(d.confirmations)}`);
      });
      w.on('confirmation', (c) => {
        current = c.confirmations;
        ev('confirmation', { txid: c.txid, confirmations: c.confirmations }, `${c.txid}: ${confs(c.confirmations)} (${ui.bar(Math.min(c.confirmations, confirmations), confirmations, 10)})`);
      });
      w.on('reorged', (r) => ev('reorged', { txid: r.txid, reason: r.reason }, `${ui.paint('warn', 'warning:')} transaction ${r.txid} changed (${r.reason})`));
      w.on('confirmed', (c) => {
        confirmedDetail = c;
        ev('confirmed', { txid: c.txid, confirmations: c.confirmations, blockHeight: c.blockHeight ?? null }, `${ui.mark('ok')} ${ui.status('confirmed')}: ${c.txid} has ${confs(c.confirmations)}${c.blockHeight !== undefined ? ` (block ${c.blockHeight})` : ''}`);
      });
      w.on('poll', (p) => tick(p.at, seen ? `${confs(current)} of ${confirmations} needed ${ui.bar(Math.min(current, confirmations), confirmations, 10)}` : 'waiting for the server to know this transaction'));
      w.on('error', onError);
      await w.done;
      out.progress.clear();
      if (timer) clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onAbort);
      if (confirmedDetail) {
        if (out.json) out.event({ ok: true, result: 'confirmed', txid: confirmedDetail.txid, confirmations: confirmedDetail.confirmations });
        return EXIT.OK;
      }
      if (timedOut) {
        out.info(seen ? `${ui.status('timeout')}: the transaction was seen but did not reach ${confs(confirmations)} in time.` : `${ui.status('timeout')}: the server never knew this transaction.`);
        if (out.json) out.event({ ok: false, result: 'timeout', seen });
        return EXIT.TIMEOUT;
      }
      out.info('Stopped.');
      if (out.json) out.event({ ok: false, result: 'stopped', seen });
      return EXIT.FAILURE;
    }

    let confirmedDetail: { txid: string; txids: string[]; amountKoinu: bigint; confirmations: number } | undefined;
    let total = 0n;
    let best = 0;
    const w = watchAddress(backend, {
      address: address as string, minAmountKoinu: min, confirmations, pollSeconds: poll, ...(since !== undefined ? { since } : {}),
      signal: ac.signal, stopWhenConfirmed: true, maxBackoffSeconds: Math.max(300, poll),
    });
    out.info(`Watching ${address} on ${network.name} for ${doge(min)} with ${confirmations} confirmation${confirmations === 1 ? '' : 's'}...`);
    w.on('detected', (d) => {
      total = d.totalKoinu;
      best = d.confirmations;
      ev('detected', { txid: d.txid, amountKoinu: d.amountKoinu, totalKoinu: d.totalKoinu, confirmations: d.confirmations, satisfied: d.satisfied }, `detected ${d.txid}: ${doge(d.amountKoinu)} (total ${doge(d.totalKoinu)}, ${d.confirmations} confirmations${d.satisfied ? '' : ', not enough yet'})`);
    });
    w.on('confirmation', (c) => {
      best = c.confirmations;
      ev('confirmation', { txid: c.txid, confirmations: c.confirmations }, `${c.txid}: ${c.confirmations} confirmations`);
    });
    w.on('reorged', (r) => ev('reorged', { txid: r.txid, reason: r.reason }, `warning: payment ${r.txid} changed (${r.reason})`));
    w.on('error', onError);
    w.on('confirmed', (c) => {
      confirmedDetail = c;
      ev('confirmed', { txid: c.txid, txids: c.txids, amountKoinu: c.amountKoinu, confirmations: c.confirmations }, `${ui.mark('ok')} ${ui.status('confirmed')}: ${doge(c.amountKoinu)} with ${c.confirmations} confirmations (${c.txids.join(', ')})`);
    });
    w.on('poll', (p) => tick(p.at, total === 0n ? `waiting for ${doge(min)}` : `${doge(total)} of ${doge(min)} seen, ${best} of ${confirmations} confirmations`));
    await w.done;
    out.progress.clear();
    if (timer) clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', onAbort);
    if (confirmedDetail) {
      if (out.json) out.event({ ok: true, result: 'confirmed', txid: confirmedDetail.txid, amountKoinu: confirmedDetail.amountKoinu });
      return EXIT.OK;
    }
    if (timedOut) {
      out.info('Timed out before the payment was confirmed.');
      if (out.json) out.event({ ok: false, result: 'timeout' });
      return EXIT.TIMEOUT;
    }
    out.info('Stopped.');
    if (out.json) out.event({ ok: false, result: 'stopped' });
    return EXIT.FAILURE;
  },
};
