/** Chain backends from command-line options, and UTXO fetching with previous transactions. */
import { type Network, type Utxo as CoreUtxo, addressToScript } from '@dogejs/core';
import { type ChainBackend, BackendError, CoreRpcBackend, EsploraBackend, FallbackBackend, assertNetwork } from '@dogejs/backends';
import { type ParsedArgs, str } from './args.js';
import { type Out, readTextFile, registerSecret } from './io.js';
import { checkSecretFile } from './secrets.js';
import { type RunCtx, CliError, EXIT, refused, usageError } from './types.js';

export interface BackendNeeds {
  /** The command needs address history/UTXOs, which only an Esplora-style indexer provides. */
  addressIndex?: boolean;
}

/**
 * Builds the backend from --esplora / --rpc and then asks it which network it is on (genesis block hash).
 * If that is not `network`, or the server cannot say, the command is refused before anything is read or sent.
 */
export async function createBackend(ctx: RunCtx, a: ParsedArgs, out: Out, network: Network, needs: BackendNeeds = {}): Promise<ChainBackend> {
  const esploraUrl = str(a, 'esplora');
  const rpcUrl = str(a, 'rpc');
  if (!esploraUrl && !rpcUrl) {
    throw usageError('No chain backend. Pass --esplora URL (an Esplora-style indexer such as electrs-doge) or --rpc URL (your own Dogecoin Core node). DogeJS has no default endpoint.');
  }
  if (needs.addressIndex && !esploraUrl) {
    throw usageError('This command needs address history, which Dogecoin Core does not have. Pass --esplora URL (you can add --rpc too).');
  }
  const fetchFn = (input: string, init?: RequestInit): Promise<Response> => ctx.fetch(input, init);
  const members: ChainBackend[] = [];
  try {
    if (esploraUrl) members.push(new EsploraBackend({ baseUrl: esploraUrl, fetch: fetchFn, name: 'esplora' }));
    if (rpcUrl) {
      const auth = await readRpcAuth(ctx, a, out);
      members.push(new CoreRpcBackend({ url: rpcUrl, fetch: fetchFn, name: 'core', ...(auth ? { username: auth.user, password: auth.pass } : {}) }));
    }
  } catch (e) {
    if (e instanceof TypeError) throw usageError(e.message);
    throw e;
  }
  const backend = members.length === 1 ? (members[0] as ChainBackend) : new FallbackBackend(members);
  out.progress.update(`Checking that the server is on ${network.name}...`);
  try {
    await assertNetwork(backend, network.name as 'mainnet' | 'testnet' | 'regtest', ctx.signal ? { signal: ctx.signal } : {});
    out.progress.clear();
  } catch (e) {
    out.progress.clear();
    if (e instanceof BackendError && e.code === 'WRONG_NETWORK') {
      throw refused('WRONG_NETWORK', `The server is on a different network than --network ${network.name}: ${e.message} Nothing was read or sent. Point --esplora / --rpc at a ${network.name} server, or change --network.`);
    }
    if (e instanceof BackendError && e.code === 'UNSUPPORTED') {
      throw refused('NETWORK_UNKNOWN', `This server cannot tell which network it is on (${e.message}), so DogeJS will not use it. Nothing was read or sent.`);
    }
    throw e;
  }
  return backend;
}

async function readRpcAuth(ctx: RunCtx, a: ParsedArgs, out: Out): Promise<{ user: string; pass: string } | undefined> {
  const env = str(a, 'rpc-auth-env');
  const file = str(a, 'rpc-auth-file');
  if (env !== undefined && file !== undefined) throw usageError('Use only one of --rpc-auth-env and --rpc-auth-file.');
  let text: string | undefined;
  if (env !== undefined) {
    text = ctx.env[env];
    if (!text) throw usageError(`The environment variable ${env} is not set or is empty.`);
  } else if (file !== undefined) {
    await checkSecretFile(ctx, out, file, 'RPC credentials file');
    text = await readTextFile(ctx, file, 'RPC credentials file');
  }
  if (text === undefined) return undefined;
  text = text.replace(/\r?\n$/, '');
  const i = text.indexOf(':');
  if (i < 1) throw usageError('RPC credentials must look like "user:password".');
  const pass = text.slice(i + 1);
  registerSecret(ctx, pass, text);
  return { user: text.slice(0, i), pass };
}

export interface SourceAddress {
  address: string;
  /** For P2SH multisig addresses. */
  redeemScript?: Uint8Array;
  compressed?: boolean;
}

export interface FetchedUtxo {
  utxo: CoreUtxo;
  address: string;
  confirmed: boolean;
}

export interface FetchOptions {
  allowUnconfirmed: boolean;
  signal?: AbortSignal | undefined;
}

/**
 * Lists the spendable outputs of `sources` and attaches the full previous transaction to each, so that
 * core can authenticate value and script (`requirePrevTx`). Raw transactions are hash-checked by the
 * backend and again by core. Returns a deterministic order (txid, vout).
 */
export async function fetchSpendable(
  backend: ChainBackend,
  sources: readonly SourceAddress[],
  network: Network,
  opts: FetchOptions,
): Promise<FetchedUtxo[]> {
  const found: { src: SourceAddress; txid: string; vout: number; value: bigint; confirmed: boolean }[] = [];
  for (const src of sources) {
    const list = await backend.getAddressUtxos(src.address, opts.signal ? { signal: opts.signal } : {});
    for (const u of list) {
      if (!u.status.confirmed && !opts.allowUnconfirmed) continue;
      found.push({ src, txid: u.txid, vout: u.vout, value: u.valueKoinu, confirmed: u.status.confirmed });
    }
  }
  const txids = [...new Set(found.map((f) => f.txid))];
  const raw = new Map<string, string>();
  for (let i = 0; i < txids.length; i += 6) {
    await Promise.all(
      txids.slice(i, i + 6).map(async (id) => {
        const hex = await backend.getRawTransaction(id, opts.signal ? { signal: opts.signal } : {});
        if (hex === null) throw new CliError(EXIT.FAILURE, 'PREVTX_MISSING', `The backend does not know transaction ${id}, so its value cannot be verified. Is the indexer fully synced and does it keep raw transactions?`);
        raw.set(id, hex);
      }),
    );
  }
  const result: FetchedUtxo[] = found.map((f) => ({
    address: f.src.address,
    confirmed: f.confirmed,
    utxo: {
      txid: f.txid,
      vout: f.vout,
      value: f.value,
      script: addressToScript(f.src.address, network),
      prevTxHex: raw.get(f.txid) as string,
      ...(f.src.redeemScript ? { redeemScript: f.src.redeemScript } : {}),
      ...(f.src.compressed === false ? { compressed: false } : {}),
    },
  }));
  result.sort((x, y) => (x.utxo.txid < y.utxo.txid ? -1 : x.utxo.txid > y.utxo.txid ? 1 : x.utxo.vout - y.utxo.vout));
  return result;
}
