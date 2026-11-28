import { HDNode, decodeTransaction, generateMnemonic, mainnet, testnet } from '@dogejs/core';
import { describe, expect, it } from 'vitest';
import { BACKEND, DOGE, makeKey, withEnv } from './helpers.js';

describe('sweep', () => {
  it('sends everything from two keys to the destination with the fee subtracted (dry run first)', async () => {
    await withEnv(async (env) => {
      const a = makeKey();
      const b = makeKey();
      const dest = makeKey();
      env.secrets.push(a.wif, b.wif);
      const kf = await env.write('keys.txt', `# two keys\n${a.wif}\n${b.wif}\n`);
      env.chain.fund(a.address, 30n * DOGE);
      env.chain.fund(b.address, 12n * DOGE, { count: 2 });
      const dry = await env.run('sweep', '--to', dest.address, '--key-file', kf, ...BACKEND, '--out', env.p('sweep.json'), '--json');
      expect(dry.code, dry.err).toBe(0);
      expect(dry.json.broadcast).toBe(false);
      expect(env.chain.posts).toBe(0);
      const t = dry.json.transactions[0];
      expect(t.inputs).toBe(3);
      expect(t.changeAddress).toBeNull();
      const total = 54n * DOGE;
      expect(BigInt(t.feeKoinu)).toBeGreaterThan(0n);
      expect(BigInt(t.totalSentKoinu)).toBe(total - BigInt(t.feeKoinu));
      expect(BigInt(t.feeKoinu)).toBeLessThan(DOGE / 100n); // about 0.0045 DOGE at 0.01 DOGE/kB for 3 inputs
      const file = await env.readJson('sweep.json');
      expect(file.state).toBe('signed');
      expect(JSON.stringify(file)).not.toContain(a.wif);

      const sent = await env.run('sweep', '--to', dest.address, '--key-file', kf, ...BACKEND, '--out', env.p('sweep2.json'), '--broadcast', '--json');
      expect(sent.code, sent.err).toBe(0);
      expect(env.chain.paidTo(dest.address)).toBe(total - BigInt(sent.json.transactions[0].feeKoinu));
      expect(env.chain.utxosOf(a.address)).toEqual([]);
      expect(env.chain.utxosOf(b.address)).toEqual([]);
      // Sweeping again finds nothing: it cannot pay twice.
      const again = await env.run('sweep', '--to', dest.address, '--key-file', kf, ...BACKEND, '--out', env.p('sweep3.json'), '--broadcast', '--json');
      expect(again.code).toBe(3);
      expect(again.json.error.code).toBe('NO_FUNDS');
    });
  });

  it('splits into several standard transactions with --max-inputs, writing numbered files', async () => {
    await withEnv(async (env) => {
      const a = makeKey();
      const dest = makeKey();
      const kf = await env.keyFile('k.txt', a);
      env.chain.fund(a.address, 5n * DOGE, { count: 5 });
      const r = await env.run('sweep', '--to', dest.address, '--key-file', kf, ...BACKEND, '--max-inputs', '2', '--out', env.p('s.json'), '--broadcast', '--json');
      expect(r.code, r.err).toBe(0);
      expect(r.json.transactions.length).toBe(3);
      for (const n of [1, 2, 3]) expect(await env.exists(`s.${n}.json`)).toBe(true);
      expect(env.chain.accepted.length).toBe(3);
      const fees = r.json.transactions.reduce((s: bigint, t: any) => s + BigInt(t.feeKoinu), 0n);
      expect(env.chain.paidTo(dest.address)).toBe(25n * DOGE - fees);
      for (const id of env.chain.accepted) expect(decodeTransaction(Buffer.from(env.chain.txs.get(id)!.hex, 'hex')).outputs.length).toBe(1);
    });
  });

  it('finds funds of a seed phrase on both chains within --gap', async () => {
    await withEnv(async (env) => {
      const words = generateMnemonic(256);
      env.secrets.push(words);
      const sf = await env.write('seed.txt', words);
      const root = HDNode.fromMnemonic(words, { network: testnet });
      const recv = root.derive("m/44'/1'/0'/0/2").toAddress();
      const change = root.derive("m/44'/1'/0'/1/1").toAddress();
      env.chain.fund(recv, 10n * DOGE);
      env.chain.fund(change, 5n * DOGE);
      const dest = makeKey();
      const r = await env.run('sweep', '--to', dest.address, '--key-file', sf, '--gap', '4', ...BACKEND, '--out', env.p('s.json'), '--broadcast', '--json');
      expect(r.code, r.err).toBe(0);
      expect(r.json.transactions[0].inputs).toBe(2);
      expect(env.chain.paidTo(dest.address)).toBe(15n * DOGE - BigInt(r.json.transactions[0].feeKoinu));
      // Outside the gap: nothing found.
      const far = root.derive("m/44'/1'/0'/0/9").toAddress();
      env.chain.fund(far, 7n * DOGE);
      const missed = await env.run('sweep', '--to', dest.address, '--key-file', sf, '--gap', '4', ...BACKEND, '--out', env.p('s2.json'));
      expect(missed.code).toBe(3);
      const found = await env.run('sweep', '--to', dest.address, '--key-file', sf, '--gap', '12', ...BACKEND, '--out', env.p('s3.json'));
      expect(found.code, found.err).toBe(0);
    });
  });

  it('refuses dust results, wrong-network destinations, a missing destination and overwriting', async () => {
    await withEnv(async (env) => {
      const a = makeKey();
      const dest = makeKey();
      const kf = await env.keyFile('k.txt', a);
      env.chain.fund(a.address, 11n * DOGE / 1000n); // 0.011 DOGE: after the fee less than the 0.01 dust limit
      const dust = await env.run('sweep', '--to', dest.address, '--key-file', kf, ...BACKEND, '--out', env.p('s.json'), '--json');
      expect(dust.code).toBe(3);
      expect(dust.json.error.code).toBe('DUST_OUTPUT');
      expect(await env.exists('s.json')).toBe(false);
      const wrong = await env.run('sweep', '--to', makeKey(mainnet).address, '--key-file', kf, ...BACKEND, '--out', env.p('s.json'));
      expect(wrong.code).toBe(3);
      expect(wrong.err).toMatch(/not a testnet address/);
      expect((await env.run('sweep', '--key-file', kf, ...BACKEND)).code).toBe(2);
      env.chain.fund(a.address, 20n * DOGE);
      await env.write('s.json', 'keep me');
      const over = await env.run('sweep', '--to', dest.address, '--key-file', kf, ...BACKEND, '--out', env.p('s.json'));
      expect(over.code).toBe(3);
      expect(await env.read('s.json')).toBe('keep me');
      const high = await env.run('sweep', '--to', dest.address, '--key-file', kf, ...BACKEND, '--fee-rate', '50', '--out', env.p('h.json'), '--json');
      expect(high.json.error.code).toBe('FEE_TOO_HIGH');
    });
  });

  it('on mainnet it needs the typed confirmation before anything is written or sent', async () => {
    await withEnv(async (env) => {
      const a = makeKey(mainnet);
      const dest = makeKey(mainnet);
      const kf = await env.keyFile('k.txt', a);
      env.chain.fund(a.address, 20n * DOGE);
      const args = ['sweep', '--network', 'mainnet', '--to', dest.address, '--key-file', kf, ...BACKEND, '--out', env.p('s.json'), '--broadcast'];
      const no = await env.run(...args);
      expect(no.code).toBe(3);
      expect(no.out).toMatch(/Total sent:/); // the summary was shown first
      expect(no.out).toMatch(/Fee:/);
      expect(env.chain.posts).toBe(0);
      expect(await env.exists('s.json')).toBe(false);
      env.answers = ['send on mainnet'];
      const ok = await env.run(...args);
      expect(ok.code, ok.err).toBe(0);
      expect(env.chain.posts).toBe(1);
    }, { network: mainnet });
  });

  it('works from an environment variable and a hidden prompt, and warns about a world-readable key file', async () => {
    await withEnv(async (env) => {
      const a = makeKey();
      const dest = makeKey();
      env.secrets.push(a.wif);
      env.chain.fund(a.address, 20n * DOGE);
      env.vars.SWEEP_KEY = a.wif;
      const e = await env.run('sweep', '--to', dest.address, '--key-env', 'SWEEP_KEY', ...BACKEND, '--out', env.p('e.json'));
      expect(e.code, e.err).toBe(0);
      env.answers = [a.wif];
      const p = await env.run('sweep', '--to', dest.address, '--key-prompt', ...BACKEND, '--out', env.p('p.json'));
      expect(p.code, p.err).toBe(0);
      expect(env.asked[0]).toMatch(/hidden/);
      const open = await env.write('open.txt', a.wif + '\n', 0o644);
      const w = await env.run('sweep', '--to', dest.address, '--key-file', open, ...BACKEND, '--out', env.p('w.json'));
      expect(w.code).toBe(0);
      expect(w.err).toMatch(/readable by group or others/);
      // no prompt answer (no terminal)
      const none = await env.run('sweep', '--to', dest.address, '--key-prompt', ...BACKEND, '--out', env.p('n.json'));
      expect(none.code).toBe(2);
    });
  });
});
