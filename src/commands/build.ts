import { TransactionBuilder, checkTransactionFee, decodeAddress, parseDoge, p2shAddressFromScript } from '@dogejs/core';
import { type CommandDef, type ParsedArgs, BACKEND_OPTS, FEE_OPTS, MAINNET_OPTS, OUT_OPTS, flag, str, strs } from '../args.js';
import { type SourceAddress, createBackend, fetchSpendable } from '../backends.js';
import { type Descriptor, parseDescriptor } from '../descriptor.js';
import { Out, defaultName, readTextFile, writeOutputFile } from '../io.js';
import { DEFAULT_FEE_RATE, builderOptions, confirmMainnet, parseFeeRate, resolveNetwork, summaryBox, summaryData, summaryRows } from '../spend.js';
import { analyze, createTxFile, serializeTxFile } from '../txfile.js';
import { type RunCtx, EXIT, refused, usageError } from '../types.js';
import { VERSION } from '../version.js';
import { PSBT_OUT_OPT, writePsbtCopy } from './psbt.js';
import type { Network } from '@dogejs/core';

/** `ADDRESS:AMOUNT`, amount a decimal DOGE string. */
export function parseTo(spec: string, network: Network): { address: string; value: bigint } {
  const i = spec.lastIndexOf(':');
  if (i < 1) throw usageError(`--to must look like ADDRESS:AMOUNT, for example nXXXX:12.5 (got "${spec}").`);
  const address = spec.slice(0, i);
  assertNetworkAddress(address, network);
  let value: bigint;
  try {
    value = parseDoge(spec.slice(i + 1));
  } catch {
    throw usageError(`The amount in --to "${spec}" is not a decimal DOGE amount with at most 8 decimals.`);
  }
  if (value <= 0n) throw usageError('Amounts must be greater than zero.');
  return { address, value };
}

export function assertNetworkAddress(address: string, network: Network): void {
  try {
    decodeAddress(address, network);
  } catch (e) {
    const wrong = (e as { code?: string }).code === 'WRONG_NETWORK';
    throw refused(wrong ? 'WRONG_NETWORK' : 'INVALID_ADDRESS', wrong ? `${address} is not a ${network.name} address. Nothing was built.` : `${address} is not a valid address.`);
  }
}

export async function loadDescriptors(ctx: RunCtx, a: ParsedArgs, network: Network): Promise<Descriptor[]> {
  const list: Descriptor[] = [];
  for (const p of strs(a, 'descriptor')) {
    const d = parseDescriptor(await readTextFile(ctx, p, 'descriptor file'));
    if (d.network.name !== network.name) throw refused('WRONG_NETWORK', `The descriptor ${p} is for ${d.network.name}, not ${network.name}.`);
    list.push(d);
  }
  return list;
}

export const buildCmd: CommandDef = {
  name: 'build',
  summary: 'Build an UNSIGNED transaction file from your indexer data (run this on the online machine).',
  usage: 'dogejs build --from ADDRESS... --to ADDRESS:AMOUNT... --esplora URL [--change ADDRESS] [--subtract-fee] [--out FILE]',
  options: [
    ...MAINNET_OPTS,
    ...BACKEND_OPTS,
    { name: 'from', type: 'string', arg: 'ADDRESS', multiple: true, desc: 'Address to spend from (P2PKH, or the P2SH address of a --descriptor). Commas allowed.' },
    { name: 'to', type: 'string', arg: 'ADDRESS:AMOUNT', multiple: true, desc: 'A payment. The amount is a decimal DOGE string such as 12.5.' },
    { name: 'change', type: 'string', arg: 'ADDRESS', desc: 'Change address (default: the only --from address).' },
    { name: 'descriptor', type: 'string', arg: 'PATH', multiple: true, desc: 'Multisig descriptor file for a P2SH --from address.' },
    ...FEE_OPTS,
    { name: 'subtract-fee', type: 'boolean', desc: 'Take the fee out of the --to amounts (split equally) instead of adding it on top. Recipients then receive LESS than the amounts you typed; the summary shows each share.' },
    { name: 'uncompressed-keys', type: 'boolean', desc: 'The keys behind the P2PKH --from addresses are uncompressed (affects the size estimate only).' },
    ...OUT_OPTS,
    PSBT_OUT_OPT,
  ],
  notes: [
    'Nothing is signed or sent. The file holds the unsigned transaction and the previous transactions of every input, so that "dogejs sign" can run offline and check every input value.',
    'Every input is fetched with its full previous transaction and verified by txid, value and script (requirePrevTx): a lying indexer cannot make you overpay the fee unnoticed.',
    'Who pays the fee: by default you do, on top of the amounts. With --subtract-fee the recipients pay it, equally, out of the amounts you typed (the lowest-numbered output also pays any odd koinu). The summary says which mode was used.',
    'The file is written as DogeJS transaction file version 2, the format shared with the browser tools.',
  ],
  examples: ['dogejs build --from nXXXX --to nYYYY:5 --esplora https://your-indexer.example --out unsigned.json'],
  async run(ctx, a) {
    const out = new Out(ctx, a);
    const network = resolveNetwork(a);
    const tos = strs(a, 'to').map((t) => parseTo(t, network));
    if (tos.length === 0) throw usageError('Give at least one --to ADDRESS:AMOUNT.');
    const froms = strs(a, 'from').flatMap((s) => s.split(',')).filter((s) => s !== '');
    if (froms.length === 0) throw usageError('Give at least one --from ADDRESS.');
    const descriptors = await loadDescriptors(ctx, a, network);
    const sources: SourceAddress[] = [];
    for (const addr of new Set(froms)) {
      assertNetworkAddress(addr, network);
      if (decodeAddress(addr, network).type === 'p2sh') {
        const d = descriptors.find((x) => p2shAddressFromScript(x.redeemScript, network) === addr);
        if (!d) throw usageError(`${addr} is a P2SH address. Pass its multisig descriptor with --descriptor PATH.`);
        sources.push({ address: addr, redeemScript: d.redeemScript });
      } else {
        sources.push({ address: addr, ...(flag(a, 'uncompressed-keys') ? { compressed: false } : {}) });
      }
    }
    const change = str(a, 'change') ?? (sources.length === 1 ? (sources[0] as SourceAddress).address : undefined);
    if (!change) throw usageError('With several --from addresses, choose where change goes with --change ADDRESS.');
    assertNetworkAddress(change, network);
    const feeRate = parseFeeRate(a);
    const backend = await createBackend(ctx, a, out, network, { addressIndex: true });
    out.note('Reading unspent outputs and previous transactions from your backend...');
    const spendable = await fetchSpendable(backend, sources, network, { allowUnconfirmed: flag(a, 'allow-unconfirmed') });
    if (spendable.length === 0) throw refused('NO_FUNDS', 'No spendable outputs were found (unconfirmed outputs are ignored unless you pass --allow-unconfirmed).');

    const subtract = flag(a, 'subtract-fee');
    const b = new TransactionBuilder({ ...builderOptions(network, feeRate), ...(subtract ? { subtractFeeFrom: tos.map((_t, i) => i) } : {}) });
    for (const s of spendable) b.addUtxo(s.utxo);
    for (const t of tos) b.addOutput(t.address, t.value);
    const built = b.setChangeAddress(change).build();

    const rate = feeRate ?? DEFAULT_FEE_RATE;
    const mode = subtract ? 'subtract-fee' : 'standard';
    const file = createTxFile({
      network, tx: built.tx, prevouts: built.prevouts, changeIndex: built.changeIndex, feeRate: rate,
      created: new Date(ctx.now()).toISOString(), note: `Built by dogejs build ${VERSION}. Fee mode: ${mode}.`, requirePrevTx: true,
    });
    const analysis = analyze(file.tx, file.inputs, network);
    const model = {
      title: 'Unsigned transaction', network, mode, analysis, changeIndex: built.changeIndex, feeRate: rate, sizeForRate: built.estimatedSize,
      requested: new Map(tos.map((t, i) => [i, t.value] as const)), feeFrom: built.feeFromOutputs, changeTopUp: built.changeTopUp,
      feeCheck: checkTransactionFee(file.tx, file.inputs, { feeRate: rate, requirePrevTx: true, hasChange: built.changeIndex >= 0 }),
    } as const;
    out.lines(summaryBox(out, model));
    await confirmMainnet(ctx, out, a, network, summaryRows(out, model), 'transaction file');

    const path = str(a, 'out') ?? defaultName(ctx, 'build');
    await writeOutputFile(ctx, path, serializeTxFile(file), { force: flag(a, 'force') });
    const psbtPath = await writePsbtCopy(ctx, out, a, file);
    out.info(`Wrote ${path} (transaction file version 2). Next: copy it to the signing machine and run "dogejs sign ${path}".`);
    out.done({ file: path, ...(psbtPath ? { psbt: psbtPath } : {}), state: 'unsigned', fileVersion: 2, ...summaryData(model) });
    return EXIT.OK;
  },
};
