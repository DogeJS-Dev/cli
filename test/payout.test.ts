import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { decodeTransaction, encodeAddress, mainnet, testnet } from '@dogejs/core';
import { describe, expect, it } from 'vitest';
import { BACKEND, DOGE, type Env, makeKey, withEnv } from './helpers.js';

const randomAddress = (): string => encodeAddress('p2pkh', randomBytes(20), testnet);

interface Setup {
  key: ReturnType<typeof makeKey>;
  keyFile: string;
  rows: { address: string; amount: string }[];
}

async function setup(env: Env, n: number, opts: { funds?: bigint; utxos?: number; amount?: string } = {}): Promise<Setup> {
  const key = makeKey();
  const keyFile = await env.keyFile('key.txt', key);
  env.chain.fund(key.address, opts.funds ?? 10_000n * DOGE, { count: opts.utxos ?? 1 });
  const rows = Array.from({ length: n }, (_v, i) => ({ address: randomAddress(), amount: opts.amount ?? `${i + 1}.5` }));
  await env.write('pay.csv', 'address,amount,label\n' + rows.map((r, i) => `${r.address},${r.amount},person ${i}`).join('\n') + '\n');
  return { key, keyFile, rows };
}

const koinu = (s: string): bigint => {
  const [w, f = ''] = s.split('.');
  return BigInt(w as string) * DOGE + BigInt(f.padEnd(8, '0'));
};
const payoutArgs = (s: Setup, env: Env, extra: string[] = []): string[] => ['payout', '--csv', env.p('pay.csv'), '--key-file', s.keyFile, ...BACKEND, '--report', env.p('report.csv'), ...extra];

describe('payout csv checks come first and are strict', () => {
  it('shows the totals before anything else', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 3);
      const r = await env.run(...payoutArgs(s, env));
      expect(r.code, r.err).toBe(0);
      const first = r.out.split('\n')[0] as string;
      expect(first).toBe('Payout CSV: 3 payments to 3 addresses, total 7.50 DOGE on testnet.');
    });
  });

  const bad = (csv: string, network = testnet): string => csv.replace(/ADDR/g, () => randomAddress()).replace(/MAIN/g, () => encodeAddress('p2pkh', randomBytes(20), mainnet)) + (network ? '' : '');
  const cases: [string, string, RegExp][] = [
    ['float with exponent', 'address,amount\nADDR,1e3\n', /line 2: amount "1e3" is not a plain decimal/],
    ['too many decimals', 'address,amount\nADDR,1.123456789\n', /line 2: amount/],
    ['negative', 'address,amount\nADDR,-5\n', /line 2: amount/],
    ['no leading digit', 'address,amount\nADDR,.5\n', /line 2: amount/],
    ['thousands separator', 'address,amount\nADDR,"1,000"\n', /line 2: amount/],
    ['dust', 'address,amount\nADDR,0.001\n', /line 2: amount is below the 0.01 DOGE minimum/],
    ['zero', 'address,amount\nADDR,0\n', /line 2: amount is below/],
    ['wrong network', 'address,amount\nADDR,5\nMAIN,5\n', /line 3: address is not a testnet address/],
    ['invalid address', 'address,amount\nnotanaddress,5\n', /line 2: invalid address/],
    ['missing column', 'address,amount\nADDR\n', /line 2: expected 2 columns, found 1/],
    ['extra column', 'address,amount\nADDR,5,x\n', /line 2: expected 2 columns, found 3/],
    ['bad header', 'addr,amt\nADDR,5\n', /line 1: the first line must be the header/],
    ['empty line', 'address,amount\nADDR,5\n\nADDR,5\n', /line 3: empty line/],
    ['unterminated quote', 'address,amount,label\nADDR,5,"oops\n', /line 2: unterminated quote/],
    ['spaces', 'address,amount\nADDR, 5\n', /line 2: spaces around a value/],
    ['empty file', '', /the file is empty/],
    ['header only', 'address,amount\n', /no payments/],
    ['control characters in label', 'address,amount,label\nADDR,5,bad\u0007\n', /line 2: label has control/],
  ];
  for (const [name, csv, re] of cases) {
    it(`rejects: ${name} (exit 4, line number, nothing touched)`, async () => {
      await withEnv(async (env) => {
        const s = await setup(env, 1);
        await env.write('pay.csv', bad(csv));
        const r = await env.run(...payoutArgs(s, env), '--json');
        expect(r.code).toBe(4);
        expect(r.json.error.code).toBe('CSV_INVALID');
        expect(r.json.error.message).toMatch(re);
        expect(env.chain.requests).toEqual([]); // not even a backend request
        expect(await env.exists('report.csv')).toBe(false);
        expect(await env.exists('report.csv.plan.json')).toBe(false);
      });
    });
  }

  it('lists every problem, not just the first', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 1);
      await env.write('pay.csv', bad('address,amount\nADDR,1e3\nADDR,0.0001\nnope,5\nMAIN,2\n'));
      const r = await env.run(...payoutArgs(s, env));
      expect(r.code).toBe(4);
      expect(r.err).toMatch(/4 problems/);
      for (const n of [2, 3, 4, 5]) expect(r.err).toContain(`line ${n}:`);
    });
  });

  it('rejects duplicates unless --allow-duplicates, and accepts quoted labels and CRLF and a BOM', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 1);
      const a = randomAddress();
      await env.write('pay.csv', `﻿address,amount,label\r\n${a},5,"Smith, ""Jo"""\r\n${a},6,again\r\n`);
      const r = await env.run(...payoutArgs(s, env));
      expect(r.code).toBe(4);
      expect(r.err).toMatch(/line 3: duplicate address \(also on line 2\)/);
      const ok = await env.run(...payoutArgs(s, env), '--allow-duplicates', '--json');
      expect(ok.code, ok.err).toBe(0);
      expect(ok.json.totalSentKoinu).toBe('1100000000');
      expect(ok.err).toMatch(/appear more than once/);
      const report = await env.read('report.csv');
      expect(report).toContain('"Smith, ""Jo"""');
    });
  });

  it('neutralises spreadsheet formulas in labels of the report', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 1);
      await env.write('pay.csv', `address,amount,label\n${randomAddress()},5,"=HYPERLINK(""http://x"")"\n`);
      expect((await env.run(...payoutArgs(s, env))).code).toBe(0);
      expect(await env.read('report.csv')).toContain(`"'=HYPERLINK(""http://x"")"`);
    });
  });
});

describe('payout dry run, broadcast and refusals', () => {
  it('dry run writes the signed plan and the report (mode 0600) and sends nothing', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 4);
      const r = await env.run(...payoutArgs(s, env), '--json');
      expect(r.code, r.err).toBe(0);
      expect(r.json.broadcast).toBe(false);
      expect(r.json.outputCount).toBe(4);
      expect(r.json.changeAddress).toBe(s.key.address);
      expect(BigInt(r.json.feeKoinu)).toBeGreaterThan(0n);
      expect(env.chain.posts).toBe(0);
      for (const f of ['report.csv', 'report.csv.plan.json']) expect((await stat(env.p(f))).mode & 0o777).toBe(0o600);
      const report = (await env.read('report.csv')).trim().split('\n');
      expect(report[0]).toBe('row,line,address,amount,label,batch,status,txid,detail');
      expect(report.length).toBe(5);
      expect(report.every((l, i) => i === 0 || l.includes(',planned,'))).toBe(true);
      const plan = await env.readJson('report.csv.plan.json');
      expect(plan.format).toBe('dogejs-payout-plan');
      expect(plan.batches[0].tx.state).toBe('signed');
      for (const f of ['report.csv', 'report.csv.plan.json']) {
        const text = await env.read(f);
        for (const secret of env.secrets) expect(text).not.toContain(secret);
      }
    });
  });

  it('broadcast pays every row exactly once and the report says sent', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 5);
      const r = await env.run(...payoutArgs(s, env, ['--broadcast']), '--json');
      expect(r.code, r.err).toBe(0);
      expect(r.json.sent).toBe(1);
      for (const row of s.rows) expect(env.chain.paidTo(row.address)).toBe(koinu(row.amount));
      expect(env.chain.accepted.length).toBe(1);
      expect((await env.read('report.csv')).match(/,sent,/g)?.length).toBe(5);
      // Resuming a finished payout sends nothing.
      const before = env.chain.posts;
      const again = await env.run('payout', '--resume', env.p('report.csv'), '--broadcast', ...BACKEND, '--json');
      expect(again.code, again.err).toBe(0);
      expect(env.chain.posts).toBe(before);
    });
  });

  it('never overwrites an existing report or plan, even with --force', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 2);
      await env.write('report.csv', 'old');
      const r = await env.run(...payoutArgs(s, env));
      expect(r.code).toBe(3);
      expect(await env.read('report.csv')).toBe('old');
      const forced = await env.run(...payoutArgs(s, env, ['--force']));
      expect(forced.code).toBe(2); // there is deliberately no --force for payout state
      expect(await env.read('report.csv')).toBe('old');
    });
  });

  it('refuses when the keys cannot cover the payments, a wrong-network change address, and mainnet without confirmation', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 3, { funds: 5n * DOGE });
      const r = await env.run(...payoutArgs(s, env), '--json');
      expect(r.code).toBe(3);
      expect(r.json.error.code).toBe('INSUFFICIENT_FUNDS');
      expect(await env.exists('report.csv')).toBe(false);
      const w = await env.run(...payoutArgs(s, env, ['--change', makeKey(mainnet).address]));
      expect(w.code).toBe(3);
    });
    await withEnv(async (env) => {
      const key = makeKey(mainnet);
      await env.keyFile('key.txt', key);
      env.chain.fund(key.address, 1000n * DOGE);
      const dest = encodeAddress('p2pkh', randomBytes(20), mainnet);
      await env.write('pay.csv', `address,amount\n${dest},5\n`);
      const base = ['payout', '--network', 'mainnet', '--csv', env.p('pay.csv'), '--key-file', env.p('key.txt'), ...BACKEND, '--report', env.p('report.csv'), '--broadcast'];
      const none = await env.run(...base);
      expect(none.code).toBe(3);
      expect(none.err).toMatch(/Mainnet was not confirmed/);
      expect(env.chain.posts).toBe(0);
      expect(await env.exists('report.csv')).toBe(false);
      env.answers = ['send on mainnet'];
      const ok = await env.run(...base);
      expect(ok.code, ok.err).toBe(0);
      expect(env.chain.posts).toBe(1);
    }, { network: mainnet });
  });

  it('a rejected transaction exits 6, blocks the later ones and pays nobody twice', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 4);
      await env.run(...payoutArgs(s, env, ['--max-outputs', '2']));
      // Someone moves the funds before we broadcast.
      const thief = makeKey();
      expect((await env.run('sweep', '--to', thief.address, '--key-file', s.keyFile, ...BACKEND, '--out', env.p('sw.json'), '--broadcast')).code).toBe(0);
      const r = await env.run('payout', '--resume', env.p('report.csv'), '--broadcast', ...BACKEND, '--json');
      expect(r.code).toBe(6);
      expect(r.json.transactions.map((t: any) => t.status)).toEqual(['failed', 'blocked']);
      const report = await env.read('report.csv');
      expect(report).toMatch(/failed/);
      expect(report).toMatch(/blocked/);
      for (const row of s.rows) expect(env.chain.paidTo(row.address)).toBe(0n);
    });
  });
});

describe('payout splitting', () => {
  it('splits by --max-outputs and chains the change of one transaction into the next', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 7);
      const r = await env.run(...payoutArgs(s, env, ['--max-outputs', '3', '--broadcast']), '--json');
      expect(r.code, r.err).toBe(0);
      expect(r.json.total).toBe(3);
      expect(r.json.transactions.map((t: any) => t.payments)).toEqual([3, 3, 1]);
      for (const row of s.rows) expect(env.chain.paidTo(row.address)).toBe(koinu(row.amount));
      expect(env.chain.accepted.length).toBe(3);
      expect(env.chain.rejected).toEqual([]);
    });
  });

  it('splits at the standard size limit taken from core (under 100000 bytes each)', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 3100, { amount: '0.5', funds: 5000n * DOGE });
      const r = await env.run(...payoutArgs(s, env, ['--broadcast']), '--json');
      expect(r.code, r.err).toBe(0);
      expect(r.json.total).toBe(2);
      const sizes = env.chain.accepted.map((id) => env.chain.txs.get(id)!.hex.length / 2);
      for (const size of sizes) expect(size).toBeLessThan(100_000);
      expect(sizes.length).toBe(2);
      const counts = env.chain.accepted.map((id) => decodeTransaction(Buffer.from(env.chain.txs.get(id)!.hex, 'hex')).outputs.length);
      expect(counts[0]! + counts[1]!).toBe(3100 + 2); // payments + two change outputs
      for (const row of s.rows.slice(0, 50)) expect(env.chain.paidTo(row.address)).toBe(koinu(row.amount));
      expect(env.chain.rejected).toEqual([]);
    });
  }, 120_000);
});

describe('payout --resume: crash at every step never pays twice', () => {
  const runs = (s: Setup, env: Env) => payoutArgs(s, env, ['--max-outputs', '2', '--broadcast', '--json']);

  it('crash at each side-effecting step, then resume (or rerun if no plan exists yet)', async () => {
    // A clean run first, to count the side-effecting steps (file writes, renames, node requests).
    const steps = await withEnv(async (env) => {
      const s = await setup(env, 5);
      env.crash = { at: Number.MAX_SAFE_INTEGER, count: 0, dead: false };
      const r = await env.run(...runs(s, env));
      expect(r.code, r.err).toBe(0);
      return env.crash.count;
    });
    expect(steps).toBeGreaterThan(15);
    for (let k = 1; k <= steps; k++) {
      await withEnv(async (env) => {
        const s = await setup(env, 5);
        env.crash = { at: k, count: 0, dead: false };
        const crashed = await env.run(...runs(s, env));
        expect(crashed.code, `step ${k} should have crashed`).toBe(-1);
        // The process is gone. A new process starts with a working disk and network.
        env.crash = undefined;
        const planExists = await env.exists('report.csv.plan.json');
        let after;
        if (planExists) after = await env.run('payout', '--resume', env.p('report.csv'), '--broadcast', ...BACKEND, '--json');
        else {
          // Nothing could have been sent before the plan was written.
          expect(env.chain.accepted, `step ${k}: sent before the plan existed`).toEqual([]);
          after = await env.run(...runs(s, env));
        }
        expect(after.code, `step ${k}: ${after.err}`).toBe(0);
        for (const row of s.rows) expect(env.chain.paidTo(row.address), `step ${k}: ${row.address}`).toBe(koinu(row.amount));
        expect(env.chain.accepted.length, `step ${k}`).toBe(3);
        expect(new Set(env.chain.accepted).size).toBe(3);
        // No second spend of any output was ever attempted against the node.
        expect(env.chain.rejected.filter((r) => /conflict|missingorspent/.test(r.reason)), `step ${k}`).toEqual([]);
        expect((await env.read('report.csv')).match(/,sent,/g)?.length, `step ${k}`).toBe(5);
        // And one more resume is a no-op.
        const posts = env.chain.posts;
        expect((await env.run('payout', '--resume', env.p('report.csv'), '--broadcast', ...BACKEND)).code).toBe(0);
        expect(env.chain.posts).toBe(posts);
      });
    }
  }, 300_000);

  it('a network failure mid-way leaves "broadcasting", exit 1, and resume finishes without duplicates', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 5);
      const real = env.chain.fetch;
      let posts = 0;
      env.rawFetch = async (url, init) => {
        if (init?.method === 'POST' && ++posts === 2) {
          await real(url, init); // the node gets it...
          throw new TypeError('fetch failed'); // ...but we never see the answer
        }
        return real(url, init);
      };
      const r = await env.run(...runs(s, env));
      expect(r.code).toBe(1);
      expect(await env.read('report.csv')).toMatch(/broadcasting/);
      env.rawFetch = undefined;
      const fin = await env.run('payout', '--resume', env.p('report.csv'), '--broadcast', ...BACKEND, '--json');
      expect(fin.code, fin.err).toBe(0);
      for (const row of s.rows) expect(env.chain.paidTo(row.address)).toBe(koinu(row.amount));
      expect(env.chain.accepted.length).toBe(3);
      expect(env.chain.rejected).toEqual([]);
    });
  });

  it('resume works without the report file (rebuilt from the plan) and checks the chain first', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 3);
      const r = await env.run(...payoutArgs(s, env, ['--max-outputs', '2', '--broadcast']));
      expect(r.code).toBe(0);
      const { unlink } = await import('node:fs/promises');
      await unlink(env.p('report.csv'));
      const posts = env.chain.posts;
      const again = await env.run('payout', '--resume', env.p('report.csv'), '--broadcast', ...BACKEND);
      expect(again.code, again.err).toBe(0);
      expect(again.err).toMatch(/rebuilt from the plan/);
      expect(env.chain.posts).toBe(posts); // already on the chain: not sent again
      expect(await env.read('report.csv')).toMatch(/,sent,/);
    });
  });

  it('resume refuses an edited plan, a different CSV, and a missing plan', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 3);
      await env.run(...payoutArgs(s, env));
      const plan = await env.readJson('report.csv.plan.json');
      plan.rows[0].amountKoinu = '99999999999';
      await env.write('evil.csv.plan.json', JSON.stringify(plan));
      await env.write('evil.csv', await env.read('report.csv'));
      const r = await env.run('payout', '--resume', env.p('evil.csv'), '--broadcast', ...BACKEND, '--json');
      expect(r.code).toBe(4);
      expect(r.json.error.code).toBe('PLAN_CHECKSUM');
      expect(env.chain.posts).toBe(0);
      await env.write('other.csv', 'address,amount\n' + randomAddress() + ',5\n');
      const c = await env.run('payout', '--resume', env.p('report.csv'), '--csv', env.p('other.csv'), ...BACKEND, '--json');
      expect(c.code).toBe(3);
      expect(c.json.error.code).toBe('CSV_CHANGED');
      const m = await env.run('payout', '--resume', env.p('nothing.csv'), '--broadcast', ...BACKEND);
      expect(m.code).toBe(4);
      expect(env.chain.posts).toBe(0);
    });
  });

  it('resume without --broadcast is a dry run that only reads files', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 3);
      const first = await env.run(...payoutArgs(s, env));
      expect(first.code, first.err).toBe(0);
      const seen = env.chain.requests.length;
      const r = await env.run('payout', '--resume', env.p('report.csv'));
      expect(r.code, r.err).toBe(0);
      expect(r.out).toMatch(/Dry run: nothing was sent/);
      expect(env.chain.requests.length).toBe(seen);
      const sent = await env.run('payout', '--resume', env.p('report.csv'), '--broadcast', ...BACKEND);
      expect(sent.code).toBe(0);
      for (const row of s.rows) expect(env.chain.paidTo(row.address)).toBe(koinu(row.amount));
    });
  });
});
