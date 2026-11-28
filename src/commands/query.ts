import { decodeAddress } from '@dogejs/core';
import { type CommandDef, BACKEND_OPTS, NETWORK_OPTS } from '../args.js';
import { createBackend } from '../backends.js';
import { Out } from '../io.js';
import { doge, resolveNetwork } from '../spend.js';
import { type RunCtx, EXIT, usageError } from '../types.js';

function checkAddresses(addrs: string[], networkName: ReturnType<typeof resolveNetwork>): string[] {
  const seen = new Set<string>();
  for (const a of addrs) {
    try {
      decodeAddress(a, networkName);
    } catch (e) {
      const wrong = (e as { code?: string }).code === 'WRONG_NETWORK';
      throw usageError(`${a} is ${wrong ? `not a ${networkName.name} address (use --network to choose another network).` : 'not a valid address.'}`);
    }
    seen.add(a);
  }
  return [...seen];
}

const plain = (k: bigint): string => doge(k).replace(' DOGE', '');
const common = [...NETWORK_OPTS, ...BACKEND_OPTS];

export const balance: CommandDef = {
  name: 'balance',
  summary: 'Show confirmed and unconfirmed balance of addresses, from your own indexer.',
  usage: 'dogejs balance ADDRESS... --esplora URL [--network NAME] [--json]',
  positionals: { min: 1, max: 200 },
  options: common,
  notes: ['The balance is the sum of the unspent outputs the indexer reports. It is only as honest as that indexer.'],
  examples: ['dogejs balance nXXXX --esplora https://your-indexer.example'],
  async run(ctx: RunCtx, a) {
    const out = new Out(ctx, a);
    const network = resolveNetwork(a);
    const addrs = checkAddresses(a.positionals, network);
    const backend = await createBackend(ctx, a, out, network, { addressIndex: true });
    let total = 0n;
    const rows: Record<string, unknown>[] = [];
    const cells: string[][] = [];
    for (const addr of addrs) {
      const list = await backend.getAddressUtxos(addr);
      const conf = list.filter((u) => u.status.confirmed).reduce((s, u) => s + u.valueKoinu, 0n);
      const unconf = list.filter((u) => !u.status.confirmed).reduce((s, u) => s + u.valueKoinu, 0n);
      total += conf + unconf;
      rows.push({ address: addr, confirmedKoinu: conf, unconfirmedKoinu: unconf, totalKoinu: conf + unconf, utxoCount: list.length });
      cells.push([addr, plain(conf), plain(unconf), String(list.length)]);
    }
    out.info(`Network: ${network.name}`);
    out.lines(out.ui.table(
      [{ header: 'Address', fixed: true }, { header: 'Confirmed DOGE', align: 'right', fixed: true }, { header: 'Unconfirmed DOGE', align: 'right', fixed: true }, { header: 'Outputs', align: 'right', fixed: true }],
      cells,
    ));
    if (addrs.length > 1) out.info(`Total: ${doge(total)}`);
    out.done({ network: network.name, addresses: rows, totalKoinu: total });
    return EXIT.OK;
  },
};

export const utxos: CommandDef = {
  name: 'utxos',
  summary: 'List the unspent outputs of addresses, from your own indexer.',
  usage: 'dogejs utxos ADDRESS... --esplora URL [--network NAME] [--json]',
  positionals: { min: 1, max: 200 },
  options: common,
  examples: ['dogejs utxos nXXXX --esplora https://your-indexer.example'],
  async run(ctx: RunCtx, a) {
    const out = new Out(ctx, a);
    const network = resolveNetwork(a);
    const addrs = checkAddresses(a.positionals, network);
    const backend = await createBackend(ctx, a, out, network, { addressIndex: true });
    let tip: number | undefined;
    try {
      tip = await backend.getTipHeight();
    } catch {
      out.warn('Could not read the tip height; confirmation counts are not shown.');
    }
    const rows: Record<string, unknown>[] = [];
    const cells: string[][] = [];
    for (const addr of addrs) {
      for (const u of await backend.getAddressUtxos(addr)) {
        const conf = u.status.confirmed && u.status.blockHeight !== undefined && tip !== undefined ? Math.max(1, tip - u.status.blockHeight + 1) : u.status.confirmed ? undefined : 0;
        rows.push({ address: addr, txid: u.txid, vout: u.vout, valueKoinu: u.valueKoinu, confirmed: u.status.confirmed, confirmations: conf ?? null });
        cells.push([`${u.txid}:${u.vout}`, plain(u.valueKoinu), conf === undefined ? 'confirmed' : conf === 0 ? 'unconfirmed' : String(conf), addr]);
      }
    }
    out.info(`Network: ${network.name}`);
    if (rows.length === 0) out.info('No unspent outputs.');
    else {
      out.lines(out.ui.table(
        [{ header: 'Output', min: 16 }, { header: 'DOGE', align: 'right', fixed: true }, { header: 'Confirmations', align: 'right', fixed: true, status: false }, { header: 'Address', fixed: true }],
        cells.map((c) => [c[0] as string, c[1] as string, c[2] === 'unconfirmed' ? out.ui.status('unconfirmed') : (c[2] as string), c[3] as string]),
      ));
    }
    out.done({ network: network.name, utxos: rows });
    return EXIT.OK;
  },
};
