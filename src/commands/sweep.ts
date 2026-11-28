import {
  DogeError, MAX_STANDARD_TX_WEIGHT, TransactionBuilder, checkTransactionFee, encodeTransactionHex, getTxid,
  signInputs, verifyTransaction, type Transaction, type Utxo as CoreUtxo,
} from '@dogejs/core';
import { type CommandDef, BACKEND_OPTS, FEE_OPTS, KEY_OPTS, MAINNET_OPTS, OUT_OPTS, flag, intOpt, str } from '../args.js';
import { createBackend, fetchSpendable } from '../backends.js';
import { Out, defaultName, writeOutputFile } from '../io.js';
import { deriveSigningKeys, parseKeyMaterial, readSecretText } from '../secrets.js';
import { broadcastOnce } from '../send.js';
import { DEFAULT_FEE_RATE, builderOptions, confirmMainnet, doge, parseFeeRate, resolveNetwork, summaryBox, summaryData, summaryRows } from '../spend.js';
import { analyze, createTxFile, serializeTxFile } from '../txfile.js';
import { VERSION } from '../version.js';
import { CliError, EXIT, refused, usageError } from '../types.js';
import { assertNetworkAddress } from './build.js';

export const sweepCmd: CommandDef = {
  name: 'sweep',
  summary: 'Send everything from one or more keys to one destination. The destination pays the fee. Dry run by default.',
  usage: 'dogejs sweep --to ADDRESS (--key-file PATH | --key-env NAME | --key-prompt) --esplora URL [--broadcast] [--out FILE]',
  options: [
    ...MAINNET_OPTS,
    ...BACKEND_OPTS,
    ...KEY_OPTS,
    ...FEE_OPTS,
    { name: 'to', type: 'string', arg: 'ADDRESS', desc: 'Destination address.' },
    { name: 'max-inputs', type: 'string', arg: 'N', desc: 'Spend at most N outputs per transaction (default: as many as fit in a standard transaction).' },
    { name: 'broadcast', type: 'boolean', desc: 'Send the signed transactions. Without it they are only written to files.' },
    ...OUT_OPTS,
  ],
  notes: [
    'Who pays the fee: the destination. It receives the total of the inputs minus the fee (the sweep mode of @dogejs/core: one output, no change, every output spent).',
    'Spends every spendable output of every key. If they do not fit one standard transaction there are several; they are independent, so a repeated sweep only ever picks up what is left.',
    'Unconfirmed outputs are skipped unless you pass --allow-unconfirmed.',
  ],
  examples: ['dogejs sweep --to nXXXX --key-file old-key.txt --esplora https://your-indexer.example --out sweep.json'],
  async run(ctx, a) {
    const out = new Out(ctx, a);
    const network = resolveNetwork(a);
    const to = str(a, 'to');
    if (!to) throw usageError('Give the destination with --to ADDRESS.');
    assertNetworkAddress(to, network);
    const feeRate = parseFeeRate(a) ?? DEFAULT_FEE_RATE;
    const text = await readSecretText(ctx, a, out);
    const keys = deriveSigningKeys(ctx, a, parseKeyMaterial(ctx, text, network), network);
    const backend = await createBackend(ctx, a, out, network, { addressIndex: true });
    const sources = [...new Map(keys.map((k) => [k.address, k])).values()].map((k) => ({ address: k.address, ...(k.compressed ? {} : { compressed: false }) }));
    out.note('Reading unspent outputs and previous transactions from your backend...');
    const spendable = await fetchSpendable(backend, sources, network, { allowUnconfirmed: flag(a, 'allow-unconfirmed') });
    if (spendable.length === 0) throw refused('NO_FUNDS', 'Nothing to sweep: no spendable outputs were found for these keys.');

    // Group into standard-size transactions.
    const perTx = Math.max(1, Math.min(intOpt(a, 'max-inputs', Number.MAX_SAFE_INTEGER, 1), Math.floor((MAX_STANDARD_TX_WEIGHT / 4 - 100) / 180)));
    const groups: CoreUtxo[][] = [];
    for (let i = 0; i < spendable.length; i += perTx) groups.push(spendable.slice(i, i + perTx).map((s) => s.utxo));
    const wifs = keys.map((k) => k.wif);
    const txs: { signed: Transaction; built: ReturnType<TransactionBuilder['build']> }[] = [];
    try {
      for (const g of groups) {
        const total = g.reduce((s, u) => s + u.value, 0n);
        const b = new TransactionBuilder(builderOptions(network, feeRate));
        for (const u of g) b.addUtxo(u);
        let built: ReturnType<TransactionBuilder['build']>;
        try {
          built = b.sweepTo(to).build();
        } catch (e) {
          // Too little to sweep: the fee is not smaller than the outputs. (What is left being dust stays DUST_OUTPUT.)
          if (e instanceof DogeError && e.code === 'INSUFFICIENT_FUNDS') {
            throw refused('NOTHING_TO_SWEEP', `These outputs (${doge(total)}) are worth too little to sweep: the fee would leave nothing for the destination (${e.message}).`);
          }
          throw e;
        }
        const signed = signInputs(built.tx, built.prevouts, wifs);
        if (!verifyTransaction(signed, built.prevouts).valid) throw new CliError(EXIT.FAILURE, 'SELF_CHECK', 'A signature failed its own check. Nothing was written.');
        txs.push({ signed, built });
      }
    } catch (e) {
      if (e instanceof DogeError) throw refused(e.code, e.message);
      throw e;
    }

    const results: Record<string, unknown>[] = [];
    const created = new Date(ctx.now()).toISOString();
    const base = str(a, 'out') ?? defaultName(ctx, 'sweep');
    const names = txs.map((_t, i) => (txs.length === 1 ? base : base.replace(/\.json$/i, '') + `.${i + 1}.json`));
    let allLines: string[] = [];
    const files = txs.map((t) => createTxFile({
      network, tx: t.signed, prevouts: t.built.prevouts, changeIndex: -1, feeRate, created, note: `Built by dogejs sweep ${VERSION}. Fee mode: sweep.`, requirePrevTx: true,
    }));
    for (const [i, t] of txs.entries()) {
      const f = files[i] as (typeof files)[number];
      const an = analyze(f.tx, f.inputs, network);
      const model = {
        title: txs.length > 1 ? `Sweep, transaction ${i + 1} of ${txs.length}` : 'Sweep', network, mode: 'sweep' as const, analysis: an, changeIndex: -1, feeRate,
        feeFrom: t.built.feeFromOutputs, feeCheck: checkTransactionFee(f.tx, f.inputs, { feeRate, requirePrevTx: true }),
      };
      out.lines(summaryBox(out, model));
      allLines = allLines.concat(summaryRows(out, model));
      results.push({ file: names[i], txid: an.txid, ...summaryData(model) });
    }
    await confirmMainnet(ctx, out, a, network, allLines, 'sweep');
    for (const [i, f] of files.entries()) await writeOutputFile(ctx, names[i] as string, serializeTxFile(f), { force: flag(a, 'force') });
    out.info(`Wrote ${names.join(', ')}.`);
    if (!flag(a, 'broadcast')) {
      out.info('Dry run: nothing was sent. Add --broadcast to send, or later: dogejs broadcast FILE --broadcast.');
      out.done({ broadcast: false, transactions: results });
      return EXIT.OK;
    }
    for (const [i, t] of txs.entries()) {
      const txid = getTxid(t.signed);
      out.progress.update(`Sending ${i + 1} of ${txs.length}  ${out.ui.bar(i, txs.length)}`);
      const r = await broadcastOnce(backend, encodeTransactionHex(t.signed), txid);
      (results[i] as Record<string, unknown>).result = r;
      out.info(`${out.ui.mark('ok')} ${out.ui.status('sent')} ${txid} (${r === 'accepted' ? 'accepted' : 'already known'})`);
    }
    out.progress.clear();
    out.done({ broadcast: true, transactions: results });
    return EXIT.OK;
  },
};
