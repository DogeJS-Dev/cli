/** Who pays the fee: standard, --subtract-fee (build and payout) and the first-class sweep. */
import { randomBytes } from 'node:crypto';
import { encodeAddress, encodeTransactionHex, jsonChecksum, parseTxFile, testnet } from '@dogejs/core';
import { describe, expect, it } from 'vitest';
import { BACKEND, DOGE, makeKey, withEnv } from './helpers.js';

const randomAddress = (): string => encodeAddress('p2pkh', randomBytes(20), testnet);

describe('build --subtract-fee', () => {
  it('takes the fee out of the amounts, says so in the summary, and keeps inputs = outputs + fee', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      const a = randomAddress();
      const b = randomAddress();
      env.chain.fund(key.address, 100n * DOGE);
      const r = await env.run('build', '--from', key.address, '--to', `${a}:10`, '--to', `${b}:20`, '--subtract-fee', ...BACKEND, '--out', env.p('u.json'), '--json');
      expect(r.code, r.out + r.err).toBe(0);
      expect(r.json.feeMode).toBe('subtract-fee');
      expect(r.json.feeFromOutputs).toEqual([0, 1]);
      const f = parseTxFile(await env.read('u.json'));
      const fee = f.fee;
      const [oa, ob] = f.tx.outputs;
      expect(10n * DOGE - oa!.value + (20n * DOGE - ob!.value)).toBe(fee); // the shares add up to the fee
      expect(oa!.value).toBeLessThan(10n * DOGE);
      expect(f.inputs.reduce((s, i) => s + i.value, 0n)).toBe(f.tx.outputs.reduce((s, o) => s + o.value, 0n) + fee);
      expect(f.note).toMatch(/Fee mode: subtract-fee/);
      // the human summary states who pays and shows typed / share / receives per output
      const h = await env.run('build', '--from', key.address, '--to', `${a}:10`, '--to', `${b}:20`, '--subtract-fee', ...BACKEND, '--out', env.p('u2.json'));
      expect(h.out).toMatch(/Paid by:\s+All 2 recipients pay it, split equally\./);
      expect(h.out).toMatch(/You typed\s+Fee share\s+Receives\s+To/);
      expect(h.out).toMatch(/you typed, so\s+\|\s+\|\s+recipients get less/);
    });
  });

  it('without the flag the fee is on top and the summary says you pay it', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      env.chain.fund(key.address, 100n * DOGE);
      const a = randomAddress();
      const r = await env.run('build', '--from', key.address, '--to', `${a}:10`, ...BACKEND, '--out', env.p('u.json'), '--json');
      expect(r.json.feeMode).toBe('standard');
      expect(r.json.feeFromOutputs).toBeUndefined();
      const f = parseTxFile(await env.read('u.json'));
      expect(f.tx.outputs[0]!.value).toBe(10n * DOGE);
    });
  });

  it('refuses when the fee share would leave an output below the dust threshold', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      env.chain.fund(key.address, 100n * DOGE);
      const r = await env.run('build', '--from', key.address, '--to', `${randomAddress()}:0.01`, '--subtract-fee', ...BACKEND, '--out', env.p('u.json'), '--json');
      expect(r.code).toBe(3);
      expect(['DUST_OUTPUT', 'INSUFFICIENT_FUNDS']).toContain(r.json.error.code);
      expect(await env.exists('u.json')).toBe(false);
    });
  });

  it('a file built with --subtract-fee passes the sign-time fee check (the summary of a file says the fee is inputs minus outputs)', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      const kf = await env.keyFile('k.txt', key);
      env.chain.fund(key.address, 100n * DOGE);
      await env.run('build', '--from', key.address, '--to', `${randomAddress()}:10`, '--subtract-fee', ...BACKEND, '--out', env.p('u.json'));
      const s = await env.run('sign', env.p('u.json'), '--key-file', kf, '--out', env.p('s.json'));
      expect(s.code, s.err).toBe(0);
      expect(s.out).toMatch(/Paid by:\s+Inputs minus outputs/);
      expect(s.out).toMatch(/Note in file:.*Fee mode: subtract-fee.*unverified text/);
    });
  });
});

describe('sweep uses the first-class sweep mode', () => {
  it('sends everything to one output, the destination pays the fee, no change', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      const kf = await env.keyFile('k.txt', key);
      const dest = makeKey();
      env.chain.fund(key.address, 30n * DOGE);
      env.chain.fund(key.address, 12n * DOGE);
      const r = await env.run('sweep', '--to', dest.address, '--key-file', kf, ...BACKEND, '--out', env.p('s.json'), '--broadcast', '--json');
      expect(r.code, r.out + r.err).toBe(0);
      const t = r.json.transactions[0];
      expect(t.feeMode).toBe('sweep');
      expect(t.feeFromOutputs).toEqual([0]);
      expect(t.changeAddress).toBeNull();
      expect(env.chain.paidTo(dest.address)).toBe(42n * DOGE - BigInt(t.feeKoinu));
      expect(env.chain.utxosOf(key.address)).toEqual([]);
      const h = await env.run('sweep', '--to', dest.address, '--key-file', kf, ...BACKEND, '--out', env.p('s2.json'));
      expect(h.code).toBe(3); // nothing left
    });
  });

  it('the human summary says the destination pays the fee', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      const kf = await env.keyFile('k.txt', key);
      env.chain.fund(key.address, 5n * DOGE);
      const r = await env.run('sweep', '--to', randomAddress(), '--key-file', kf, ...BACKEND, '--out', env.p('s.json'));
      expect(r.code, r.err).toBe(0);
      expect(r.out).toMatch(/Paid by:\s+The destination pays it\. It receives the total of the inputs minus the fee\./);
      expect(r.out).toMatch(/Change:\s+none/);
    });
  });
});

describe('payout --subtract-fee', () => {
  async function setup(env: Parameters<Parameters<typeof withEnv>[0]>[0], n: number) {
    const key = makeKey();
    const keyFile = await env.keyFile('key.txt', key);
    env.chain.fund(key.address, 1000n * DOGE);
    const rows = Array.from({ length: n }, (_v, i) => ({ address: randomAddress(), amount: `${i + 2}.25` }));
    await env.write('pay.csv', 'address,amount,label\n' + rows.map((r, i) => `${r.address},${r.amount},p${i}`).join('\n') + '\n');
    return { key, keyFile, rows };
  }

  it('recipients get the amounts minus an equal fee share, the report shows what they receive, and resume works', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 4);
      const r = await env.run('payout', '--csv', env.p('pay.csv'), '--key-file', s.keyFile, ...BACKEND, '--report', env.p('rep.csv'), '--subtract-fee', '--max-outputs', '2', '--json');
      expect(r.code, r.out + r.err).toBe(0);
      expect(r.json.feeMode).toBe('subtract-fee');
      const plan = JSON.parse(await env.read('rep.csv.plan.json'));
      expect(plan.version).toBe(2);
      expect(plan.rows.every((x: any) => BigInt(x.paidKoinu) < BigInt(x.amountKoinu))).toBe(true);
      expect(plan.batches[0].tx.version).toBe(2);
      // dry run: nothing sent. Human summary says who pays
      const h = await env.run('payout', '--resume', env.p('rep.csv'));
      expect(h.out).toMatch(/Paid by:\s+the recipients/);
      expect(h.out).toMatch(/You typed:/);
      expect(h.out).toMatch(/Typed\s+Receives\s+To\s+Label\s+Tx\s+Status/);
      const sent = await env.run('payout', '--resume', env.p('rep.csv'), '--broadcast', ...BACKEND, '--json');
      expect(sent.code, sent.out + sent.err).toBe(0);
      let totalPaid = 0n;
      for (const row of plan.rows) {
        expect(env.chain.paidTo(row.address)).toBe(BigInt(row.paidKoinu));
        totalPaid += BigInt(row.paidKoinu);
      }
      // the report lists what each recipient received
      const report = await env.read('rep.csv');
      for (const row of plan.rows) {
        const amountCell = report.split('\n').find((l) => l.includes(`,${row.address},`))!.split(',')[3] as string;
        expect(BigInt(Math.round(Number(amountCell) * 1e8))).toBe(BigInt(row.paidKoinu)); // the report shows what each one received
      }
      expect(totalPaid).toBeLessThan(plan.rows.reduce((t: bigint, x: any) => t + BigInt(x.amountKoinu), 0n));
    });
  });

  it('a payout without the flag still pays the full amounts and says you pay the fee', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 2);
      const r = await env.run('payout', '--csv', env.p('pay.csv'), '--key-file', s.keyFile, ...BACKEND, '--report', env.p('rep.csv'), '--broadcast');
      expect(r.code, r.err).toBe(0);
      expect(r.out).toMatch(/Paid by:\s+you\. It comes on top of the amounts/);
      for (const row of s.rows) expect(env.chain.paidTo(row.address)).toBe(BigInt(Math.round(Number(row.amount) * 1e8)));
    });
  });

  it('a version 1 plan (embedded version 1 transaction files, as tool 0.1 wrote them) still resumes and sends', async () => {
    await withEnv(async (env) => {
      const s = await setup(env, 2);
      const r = await env.run('payout', '--csv', env.p('pay.csv'), '--key-file', s.keyFile, ...BACKEND, '--report', env.p('rep.csv'));
      expect(r.code, r.err).toBe(0);
      const plan = JSON.parse(await env.read('rep.csv.plan.json'));
      // Rewrite every embedded file the way command-line tool 0.1 wrote it.
      plan.version = 1;
      plan.batches = plan.batches.map((b: any) => {
        const f = parseTxFile(JSON.stringify(b.tx));
        const body = {
          format: 'dogejs-tx', version: 1, network: 'testnet', state: 'signed', created: new Date(Date.UTC(2026, 0, 2)).toISOString(),
          tx: encodeTransactionHex(f.tx),
          prevouts: f.inputs.map((i) => ({ txid: i.txid, vout: i.vout, valueKoinu: i.value.toString(), script: Buffer.from(i.script).toString('hex'), prevTx: i.prevTxHex })),
          signers: [],
          summary: { ...f.summary, feeRateKoinuPerKb: '1000000' },
        };
        return { ...b, tx: { ...body, checksum: jsonChecksum(body) } };
      });
      const { checksum: _c, ...rest } = plan;
      void _c;
      plan.checksum = jsonChecksum(rest);
      await env.write('rep.csv.plan.json', JSON.stringify(plan));
      const sent = await env.run('payout', '--resume', env.p('rep.csv'), '--broadcast', ...BACKEND, '--json');
      expect(sent.code, sent.out + sent.err).toBe(0);
      for (const row of s.rows) expect(env.chain.paidTo(row.address)).toBe(BigInt(Math.round(Number(row.amount) * 1e8)));
    });
  });
});
