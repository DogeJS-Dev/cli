/** Test harness: injected context, temp directory, scripted prompt and an in-memory Esplora chain. */
import { mkdtemp, readFile, rm, stat, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  type Network, addressToScript, decodeTransaction, encodeTransaction, encodeTransactionHex, encodeWif, generatePrivateKey,
  getPublicKey, getTxid, p2pkhAddress, scriptToAddress, testnet, verifyInput,
} from '@dogejs/core';
import { GENESIS_HASHES } from '@dogejs/backends';
import { expect } from 'vitest';
import { nodeFs } from '../src/io.js';
import { run } from '../src/run.js';
import type { Ctx, FsLike } from '../src/types.js';

export const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
export const DOGE = 100_000_000n;

export class CrashError extends Error {}

export interface Crash {
  /** 1-based index of the side-effecting event at which the "process" dies. */
  at: number;
  count: number;
  dead: boolean;
}

export interface RunResult {
  code: number;
  out: string;
  err: string;
  json: any;
}

export interface KeyPair {
  wif: string;
  address: string;
  publicKeyHex: string;
  privateKeyHex: string;
}

export const makeKey = (network: Network = testnet): KeyPair => {
  const priv = generatePrivateKey();
  const pub = getPublicKey(priv, true);
  return { wif: encodeWif(priv, { network }), address: p2pkhAddress(pub, network), publicKeyHex: hex(pub), privateKeyHex: hex(priv) };
};

/** An Esplora-like chain in memory. It validates every broadcast: inputs exist, are unspent, signatures verify. */
export class MockChain {
  txs = new Map<string, { hex: string; confirmed: boolean; height?: number }>();
  tip = 1000;
  accepted: string[] = [];
  rejected: { txid: string; reason: string }[] = [];
  posts = 0;
  failGet = false;
  /** What /block-height/0 reports, if it should differ from the chain's own network (to test the network check). */
  reportedNetwork: 'mainnet' | 'testnet' | 'regtest' | undefined;
  requests: string[] = [];
  /** Called at the start/end of every POST /tx (for crash injection). */
  onPost?: (phase: 'before' | 'after') => void;
  constructor(readonly network: Network = testnet) {}

  fund(address: string, value: bigint, opts: { confirmed?: boolean; count?: number } = {}): { txid: string; vouts: number[] } {
    const count = opts.count ?? 1;
    const tx = {
      version: 1,
      inputs: [{ txid: randomBytes(32).toString('hex'), vout: 0, scriptSig: Uint8Array.of(0x51), sequence: 0xffffffff }],
      outputs: Array.from({ length: count }, () => ({ value, script: addressToScript(address, this.network) })),
      locktime: 0,
    };
    const txid = getTxid(tx);
    this.txs.set(txid, { hex: encodeTransactionHex(tx), confirmed: opts.confirmed ?? true, height: this.tip - 5 });
    return { txid, vouts: tx.outputs.map((_o, i) => i) };
  }

  /** Confirms everything in the mempool. */
  mine(): void {
    this.tip++;
    for (const t of this.txs.values()) if (!t.confirmed) Object.assign(t, { confirmed: true, height: this.tip });
  }

  private spent(): Set<string> {
    const s = new Set<string>();
    for (const t of this.txs.values()) for (const i of decodeTransaction(Buffer.from(t.hex, 'hex')).inputs) s.add(`${i.txid}:${i.vout}`);
    return s;
  }

  private status(t: { confirmed: boolean; height?: number }): Record<string, unknown> {
    return t.confirmed ? { confirmed: true, block_height: t.height, block_hash: 'ab'.repeat(32), block_time: 1_700_000_000 + (t.height ?? 0) } : { confirmed: false };
  }

  utxosOf(address: string): { txid: string; vout: number; value: bigint; confirmed: boolean }[] {
    const script = hex(addressToScript(address, this.network));
    const spent = this.spent();
    const out: { txid: string; vout: number; value: bigint; confirmed: boolean }[] = [];
    for (const [txid, t] of this.txs) {
      decodeTransaction(Buffer.from(t.hex, 'hex')).outputs.forEach((o, vout) => {
        if (hex(o.script) === script && !spent.has(`${txid}:${vout}`)) out.push({ txid, vout, value: o.value, confirmed: t.confirmed });
      });
    }
    return out;
  }

  /** Total koinu paid to `address` by transactions that were broadcast (not the funding). */
  paidTo(address: string): bigint {
    const script = hex(addressToScript(address, this.network));
    let sum = 0n;
    for (const id of new Set(this.accepted)) {
      for (const o of decodeTransaction(Buffer.from((this.txs.get(id) as { hex: string }).hex, 'hex')).outputs) if (hex(o.script) === script) sum += o.value;
    }
    return sum;
  }

  private txJson(txid: string): Record<string, unknown> {
    const t = this.txs.get(txid) as { hex: string; confirmed: boolean; height?: number };
    const tx = decodeTransaction(Buffer.from(t.hex, 'hex'));
    return {
      txid,
      vout: tx.outputs.map((o) => {
        let address: string | undefined;
        try {
          address = scriptToAddress(o.script, this.network);
        } catch {
          /* not an address */
        }
        return { scriptpubkey: hex(o.script), ...(address ? { scriptpubkey_address: address } : {}), value: Number(o.value) };
      }),
      status: this.status(t),
    };
  }

  fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(input);
    const path = u.pathname;
    this.requests.push(`${init.method ?? 'GET'} ${path}`);
    const text = (body: string, status = 200): Response => new Response(body, { status });
    const json = (v: unknown): Response => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
    if (this.failGet && (init.method ?? 'GET') === 'GET' && path !== '/block-height/0') return text('boom', 500);
    let m: RegExpExecArray | null;
    if (path === '/blocks/tip/height') return text(String(this.tip));
    // The CLI asks every server which network it is on (genesis block hash) before using it.
    if (path === '/block-height/0') return text(GENESIS_HASHES[this.reportedNetwork ?? (this.network.name as 'mainnet' | 'testnet' | 'regtest')]);
    if ((m = /^\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/.exec(path))) {
      const want = `${m[1]}:${m[2]}`;
      for (const [id, t] of this.txs) {
        const ins = decodeTransaction(Buffer.from(t.hex, 'hex')).inputs;
        const vin = ins.findIndex((i) => `${i.txid}:${i.vout}` === want);
        if (vin >= 0) return json({ spent: true, txid: id, vin, status: this.status(t) });
      }
      return json({ spent: false });
    }
    if ((m = /^\/address\/([^/]+)\/utxo$/.exec(path))) {
      return json(this.utxosOf(decodeURIComponent(m[1] as string)).map((x) => ({ txid: x.txid, vout: x.vout, value: Number(x.value), status: this.status(this.txs.get(x.txid)!) })));
    }
    if ((m = /^\/address\/([^/]+)\/txs$/.exec(path))) {
      const script = hex(addressToScript(decodeURIComponent(m[1] as string), this.network));
      const ids = [...this.txs.entries()]
        .filter(([, t]) => decodeTransaction(Buffer.from(t.hex, 'hex')).outputs.some((o) => hex(o.script) === script))
        .sort((a, b) => Number(a[1].confirmed) - Number(b[1].confirmed))
        .map(([id]) => id);
      return json(ids.map((id) => this.txJson(id)));
    }
    if ((m = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(path))) {
      const t = this.txs.get(m[1] as string);
      return t ? text(t.hex) : text('Transaction not found', 404);
    }
    if ((m = /^\/tx\/([0-9a-f]{64})$/.exec(path))) {
      return this.txs.has(m[1] as string) ? json(this.txJson(m[1] as string)) : text('Transaction not found', 404);
    }
    if (path === '/tx' && init.method === 'POST') {
      this.posts++;
      this.onPost?.('before');
      const res = this.accept(String(init.body));
      this.onPost?.('after');
      return res;
    }
    return text('not found', 404);
  };

  private accept(rawHex: string): Response {
    const tx = decodeTransaction(Buffer.from(rawHex, 'hex'));
    const txid = getTxid(tx);
    const bad = (reason: string): Response => {
      this.rejected.push({ txid, reason });
      return new Response(reason, { status: 400 });
    };
    if (this.txs.has(txid)) return bad('transaction already in block chain');
    const spent = this.spent();
    for (const [i, inp] of tx.inputs.entries()) {
      const prev = this.txs.get(inp.txid);
      if (!prev) return bad('bad-txns-inputs-missingorspent');
      if (spent.has(`${inp.txid}:${inp.vout}`)) return bad('txn-mempool-conflict');
      const out = decodeTransaction(Buffer.from(prev.hex, 'hex')).outputs[inp.vout];
      if (!out) return bad('bad-txns-inputs-missingorspent');
      if (!verifyInput(tx, i, out.script).valid) return bad('mandatory-script-verify-flag-failed');
    }
    this.txs.set(txid, { hex: rawHex.toLowerCase(), confirmed: false });
    this.accepted.push(txid);
    return new Response(txid, { status: 200 });
  }
}

export interface EnvOptions {
  network?: Network;
}

export class Env {
  dir = '';
  chain: MockChain;
  secrets: string[] = [];
  now = Date.UTC(2026, 0, 2, 3, 4, 5);
  answers: (string | null)[] = [];
  asked: string[] = [];
  vars: Record<string, string | undefined> = {};
  stdin = '';
  stdinTTY = false;
  crash: Crash | undefined;
  signal: AbortSignal | undefined;
  rawFetch: ((i: string, init?: RequestInit) => Promise<Response>) | undefined;
  /** Pretend stdout / stderr are terminals of this width (default: piped, plain text). */
  tty: { stdout?: boolean; stderr?: boolean; columns?: number } = {};
  /** Every captured output of every run, for secret scans. */
  transcript: string[] = [];

  constructor(opts: EnvOptions = {}) {
    this.chain = new MockChain(opts.network ?? testnet);
  }

  async init(): Promise<this> {
    this.dir = await mkdtemp(join(tmpdir(), 'dogejs-cli-'));
    return this;
  }
  async cleanup(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
  }
  p(name: string): string {
    return join(this.dir, name);
  }
  async write(name: string, content: string, mode = 0o600): Promise<string> {
    const path = this.p(name);
    await writeFile(path, content, { mode });
    await chmod(path, mode);
    return path;
  }
  async read(name: string): Promise<string> {
    return readFile(this.p(name), 'utf8');
  }
  async readJson(name: string): Promise<any> {
    return JSON.parse(await this.read(name));
  }
  async exists(name: string): Promise<boolean> {
    return stat(this.p(name)).then(() => true, () => false);
  }
  async keyFile(name: string, key: KeyPair): Promise<string> {
    this.secrets.push(key.wif, key.privateKeyHex);
    return this.write(name, key.wif + '\n');
  }

  private step(kind: string): void {
    const c = this.crash;
    if (!c) return;
    if (c.dead) throw new CrashError(`dead (${kind})`);
    c.count++;
    if (c.count >= c.at) {
      c.dead = true;
      throw new CrashError(`crashed at event ${c.count} (${kind})`);
    }
  }

  private fs(): FsLike {
    return {
      readFile: (p) => nodeFs.readFile(p),
      stat: (p) => nodeFs.stat(p),
      unlink: (p) => nodeFs.unlink(p),
      writeFile: async (p, d, o) => {
        this.step('write');
        return nodeFs.writeFile(p, d, o);
      },
      rename: async (a, b) => {
        this.step('rename');
        return nodeFs.rename(a, b);
      },
    };
  }

  ctx(argv: string[], out: string[], err: string[]): Ctx {
    this.chain.onPost = (phase) => {
      if (this.crash?.dead) throw new CrashError('dead (post)');
      if (this.crash) this.step(`post-${phase}`);
    };
    return {
      argv,
      stdin: { isTTY: this.stdinTTY, readAll: async () => this.stdin },
      stdout: { write: (s) => void out.push(s) },
      stderr: { write: (s) => void err.push(s) },
      env: { ...this.vars },
      fs: this.fs(),
      fetch: this.rawFetch ?? this.chain.fetch,
      now: () => this.now,
      prompt: {
        ask: async (q) => {
          this.asked.push(q);
          return this.answers.length ? (this.answers.shift() as string | null) : null;
        },
      },
      ...(this.signal ? { signal: this.signal } : {}),
      ...(this.tty.stdout ? { stdoutTTY: true } : {}),
      ...(this.tty.stderr ? { stderrTTY: true } : {}),
      ...(this.tty.columns ? { columns: this.tty.columns } : {}),
    };
  }

  /** Runs the CLI and scans everything it printed for secrets. */
  async run(...argv: string[]): Promise<RunResult> {
    const out: string[] = [];
    const err: string[] = [];
    let code: number;
    try {
      code = await run(this.ctx(argv, out, err));
    } catch (e) {
      if (e instanceof CrashError) code = -1;
      else throw e;
    }
    if (this.crash?.dead) code = -1; // the simulated process died: whatever it returned is not real
    const o = out.join('');
    const e = err.join('');
    this.transcript.push(o, e);
    for (const s of this.secrets) {
      expect(o, 'stdout leaked a secret').not.toContain(s);
      expect(e, 'stderr leaked a secret').not.toContain(s);
    }
    let json: any;
    if (argv.includes('--json')) {
      try {
        json = JSON.parse(o);
      } catch {
        json = undefined;
      }
    }
    return { code, out: o, err: e, json };
  }
}

export async function withEnv<T>(fn: (env: Env) => Promise<T>, opts: EnvOptions = {}): Promise<T> {
  const env = await new Env(opts).init();
  try {
    return await fn(env);
  } finally {
    await env.cleanup();
  }
}

export const ESPLORA = 'https://indexer.invalid';
export const BACKEND = ['--esplora', ESPLORA];
export { decodeTransaction, encodeTransaction };
