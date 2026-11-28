import { encodeTransactionHex } from '@dogejs/core';
import { type CommandDef, BACKEND_OPTS, FEE_GUARD_OPTS, NETWORK_OPTS_ASSERT, flag } from '../args.js';
import { createBackend } from '../backends.js';
import { Out } from '../io.js';
import { broadcastOnce, checkInputsUnspent } from '../send.js';
import { confirmMainnet, guardFile, summaryBox, summaryData, summaryRows } from '../spend.js';
import { sourceName } from '../txfile.js';
import { EXIT, refused } from '../types.js';
import { loadTxFile } from './sign.js';

export const broadcastCmd: CommandDef = {
  name: 'broadcast',
  summary: 'Check a fully signed transaction file and, with --broadcast, send it through your own backend.',
  usage: 'dogejs broadcast FILE [--broadcast] (--esplora URL | --rpc URL) [--yes-mainnet]',
  positionals: { min: 1, max: 1 },
  options: [
    ...BACKEND_OPTS,
    ...NETWORK_OPTS_ASSERT,
    ...FEE_GUARD_OPTS,
    { name: 'broadcast', type: 'boolean', desc: 'Actually send it. Without this flag the command only checks the file and prints the summary (a dry run).' },
    { name: 'yes-mainnet', type: 'boolean', desc: 'For scripts: skip the typed mainnet confirmation (the network comes from the file).' },
  ],
  notes: [
    'The file must be fully signed. Its signatures, input values, fee and standardness are re-checked here, with the same fee guards the builder uses, even for a file this program did not build. A file that fails is refused; --override-fee-guard lifts only that fee check.',
    'The server must be on the same network as the file. Its genesis block is checked before anything is sent.',
    'Before sending, each input is looked up: if the server says it is already spent by another transaction, nothing is sent.',
    'If the node already knows the transaction, that is reported as success: the same transaction cannot be paid twice.',
  ],
  examples: ['dogejs broadcast signed.json --esplora https://your-indexer.example', 'dogejs broadcast signed.json --esplora https://your-indexer.example --broadcast'],
  async run(ctx, a) {
    const out = new Out(ctx, a);
    const f = await loadTxFile(ctx, a.positionals[0] as string, a);
    if (f.state !== 'signed') throw refused('NOT_SIGNED', `The file is ${f.state}, not fully signed. Sign it first.`);
    const g = guardFile(out, a, f);
    const model = {
      title: 'Transaction to send', network: f.network, mode: 'file' as const, analysis: g.analysis, changeIndex: f.changeIndex, feeRate: f.feeRate,
      feeCheck: g.feeCheck, feeGuardOverridden: g.overridden, note: f.note, source: f.source.format === 'dogejs-tx' && f.source.version === 2 ? undefined : sourceName(f),
    };
    out.info(`Transaction ${g.analysis.txid}`);
    out.lines(summaryBox(out, model));
    const data = summaryData(model);
    if (!flag(a, 'broadcast')) {
      out.info('Dry run: nothing was sent. Add --broadcast to send it.');
      out.done({ broadcast: false, txid: g.analysis.txid, ...data });
      return EXIT.OK;
    }
    await confirmMainnet(ctx, out, a, f.network, summaryRows(out, model), 'broadcast');
    const backend = await createBackend(ctx, a, out, f.network);
    const spent = await checkInputsUnspent(backend, f.tx, g.analysis.txid, ctx.signal);
    if (spent) {
      throw refused('INPUT_SPENT', `Input ${spent.input} (${spent.outpoint}) is already spent by transaction ${spent.by}. This transaction cannot be mined. Nothing was sent.`);
    }
    const result = await broadcastOnce(backend, encodeTransactionHex(f.tx), g.analysis.txid);
    out.info(result === 'accepted' ? `${out.ui.mark('ok')} ${out.ui.status('sent')}. txid ${g.analysis.txid}` : `The node already knew this transaction. txid ${g.analysis.txid}`);
    out.info(`Follow it with: dogejs watch --txid ${g.analysis.txid} --network ${f.network.name} --esplora URL`);
    out.done({ broadcast: true, result, txid: g.analysis.txid, ...data });
    return EXIT.OK;
  },
};
