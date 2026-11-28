import { type Transaction, checkStandardTx, checkTransaction, checkTransactionFee, classifyScript, decodeTransaction, encodeTransaction, getTxid, scriptToAddress } from '@dogejs/core';
import { type CommandDef, FEE_GUARD_OPTS, NETWORK_OPTS } from '../args.js';
import { fromHex, toHex } from '../hex.js';
import { Out, readTextFile } from '../io.js';
import { DEFAULT_FEE_RATE, doge, explicitNetwork, feeCheckData, parseFeeRate, resolveNetwork } from '../spend.js';
import { type TxFileInput, analyze, describeMultisig, readTxFile, sourceName } from '../txfile.js';
import { type RunCtx, EXIT, invalidInput } from '../types.js';

async function readInput(ctx: RunCtx, arg: string): Promise<string> {
  if (arg === '-') return ctx.stdin.readAll();
  if (/^[0-9a-fA-F]{20,}$/.test(arg)) return arg;
  return readTextFile(ctx, arg, 'input file');
}

export const decodeCmd: CommandDef = {
  name: 'decode',
  summary: 'Pretty-print a transaction: raw hex, a file containing hex, "-" for stdin, or a DogeJS transaction file.',
  usage: 'dogejs decode (HEX | FILE | -) [--network NAME] [--json]',
  positionals: { min: 1, max: 1 },
  options: [...NETWORK_OPTS, FEE_GUARD_OPTS[0] as (typeof FEE_GUARD_OPTS)[number]],
  notes: [
    'For a DogeJS transaction file (any version, including the browser tools\' files) the network comes from the file, input values and the fee are shown (authenticated by the previous transactions when the file has them), signatures are checked, and the fee is re-checked against the same guards the builder uses. Multisig inputs say which keys have signed and how many more are needed.',
    'For raw hex the previous outputs are unknown: addresses are shown for --network (default testnet), and there is no fee and no fee check.',
    'decode only reports. It never refuses because of the fee; "sign" and "broadcast" do.',
  ],
  examples: ['dogejs decode signed.json', 'dogejs decode 0100000001...'],
  async run(ctx, a) {
    const out = new Out(ctx, a);
    const ui = out.ui;
    const text = (await readInput(ctx, a.positionals[0] as string)).trim();
    let tx: Transaction;
    let network = resolveNetwork(a);
    let prevouts: readonly TxFileInput[] | undefined;
    let fileState: string | undefined;
    let sourceText: string | undefined;
    let missingPrevTx = 0;
    if (text.startsWith('{')) {
      const f = readTxFile(text, { network: explicitNetwork(a), requirePrevTx: false });
      tx = f.tx;
      network = f.network;
      prevouts = f.inputs;
      fileState = f.state;
      sourceText = sourceName(f);
      missingPrevTx = f.inputs.filter((i) => i.prevTxHex === undefined).length;
    } else {
      const bytes = fromHex(text);
      if (!bytes) throw invalidInput('DECODE_INPUT', 'The input is neither hex nor a DogeJS transaction file.');
      try {
        tx = decodeTransaction(bytes);
      } catch (e) {
        throw invalidInput('DECODE_INPUT', `Not a valid legacy transaction: ${e instanceof Error ? e.message : 'unreadable'}`);
      }
    }
    const txid = getTxid(tx);
    const size = encodeTransaction(tx).length;
    const std = checkStandardTx(tx);
    let consensus: string | null = null;
    try {
      checkTransaction(tx);
    } catch (e) {
      consensus = e instanceof Error ? e.message : 'invalid';
    }
    const addr = (s: Uint8Array): string | null => {
      try {
        return scriptToAddress(s, network);
      } catch {
        return null;
      }
    };
    const outputs = tx.outputs.map((o, i) => ({ index: i, valueKoinu: o.value, address: addr(o.script), scriptType: classifyScript(o.script).type, scriptHex: toHex(o.script) }));
    const an = prevouts ? analyze(tx, prevouts, network) : undefined;
    const rate = parseFeeRate(a) ?? DEFAULT_FEE_RATE;
    const feeCheck = prevouts ? checkTransactionFee(tx, prevouts, { feeRate: rate }) : undefined;

    out.info(ui.kv('txid:', txid, 11));
    out.info(ui.kv('network:', `${network.name}${prevouts ? '' : ' (addresses shown for this network)'}`, 11));
    out.info(ui.kv('version:', `${tx.version}   locktime: ${tx.locktime}   size: ${size} bytes`, 11));
    if (fileState) out.info(ui.kv('state:', ui.status(fileState), 11));
    if (sourceText) out.info(ui.kv('file:', sourceText, 11));
    out.info('');
    out.info(ui.paint('bold', `Inputs (${tx.inputs.length})`));
    out.lines(
      ui.table(
        [
          { header: 'vin', align: 'right', fixed: true },
          { header: 'Outpoint', min: 14 },
          ...(an ? [{ header: 'DOGE', align: 'right' as const, fixed: true }, { header: 'From', fixed: true }, { header: 'Status', fixed: true }] : [{ header: 'scriptSig', fixed: true }]),
        ],
        tx.inputs.map((inp, i) => {
          const ai = an?.inputs[i];
          const outpoint = `${inp.txid}:${inp.vout}`;
          return an && ai
            ? [String(i), outpoint, doge(ai.valueKoinu).replace(' DOGE', ''), ai.address ?? '', ai.status === 'unsigned' ? ui.status('unsigned') : ui.status(ai.status)]
            : [String(i), outpoint, `${inp.scriptSig.length} bytes`];
        }),
        { indent: 2 },
      ),
    );
    if (an) {
      for (const i of an.inputs) if (i.multisig) out.info(`  vin ${i.index}: ${describeMultisig(i.multisig)}`);
    }
    out.info('');
    out.info(ui.paint('bold', `Outputs (${tx.outputs.length})`));
    out.lines(
      ui.table(
        [{ header: 'vout', align: 'right', fixed: true }, { header: 'DOGE', align: 'right', fixed: true }, { header: 'To', fixed: true }],
        outputs.map((o) => [String(o.index), doge(o.valueKoinu).replace(' DOGE', ''), o.address ?? `(${o.scriptType})`]),
        { indent: 2 },
      ),
    );
    out.info('');
    if (an) out.info(ui.kv('fee:', `${doge(an.fee)}  (inputs ${doge(an.inputTotal)} minus outputs ${doge(an.outputTotal)})`, 11));
    else out.info(ui.kv('fee:', 'unknown (raw hex does not say what the inputs are worth)', 11));
    if (feeCheck) {
      out.info(ui.kv('fee check:', feeCheck.ok
        ? `${ui.mark('ok')} ${ui.status('ok')} (about ${doge(feeCheck.expectedFee)} expected at ${doge(rate)}/kB; ceiling ${doge(feeCheck.maxFee)})`
        : `${ui.mark('bad')} ${ui.paint('bad', 'FAILED')}: ${feeCheck.failures.map((f) => f.message).join(' ')}`, 11));
    }
    if (missingPrevTx > 0) out.warn(`${missingPrevTx} input${missingPrevTx === 1 ? ' has' : 's have'} no previous transaction in the file, so the input values are not authenticated. Do not rely on the fee shown. "dogejs sign" refuses such a file.`);
    out.info(ui.kv('standard:', std.standard ? `${ui.mark('ok')} yes` : `${ui.mark('bad')} no (${std.reason})`, 11));
    out.info(ui.kv('checks:', consensus ? `${ui.mark('bad')} INVALID (${consensus})` : `${ui.mark('ok')} ok (CheckTransaction)`, 11));
    out.done({
      txid, network: network.name, version: tx.version, locktime: tx.locktime, size,
      ...(fileState ? { state: fileState } : {}),
      ...(sourceText ? { fileSource: sourceText } : {}),
      inputs: tx.inputs.map((inp, i) => ({
        txid: inp.txid, vout: inp.vout, scriptSigSize: inp.scriptSig.length,
        ...(an ? { valueKoinu: an.inputs[i]?.valueKoinu, address: an.inputs[i]?.address, status: an.inputs[i]?.status } : {}),
        ...(an?.inputs[i]?.multisig ? { multisig: an.inputs[i]?.multisig } : {}),
      })),
      outputs: outputs.map(({ scriptHex, ...rest }) => ({ ...rest, scriptHex })),
      feeKoinu: an ? an.fee : null,
      ...(feeCheck ? { feeCheck: feeCheckData(feeCheck, false) } : {}),
      standard: std.standard, ...(std.standard ? {} : { nonStandardReason: std.reason }),
      checkTransaction: consensus === null ? 'ok' : consensus,
    });
    return EXIT.OK;
  },
};
