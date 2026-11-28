/** Fee re-check (core's checkTransactionFee) on files this program did not build, and the override flag. */
import { parseTxFile } from '@dogejs/core';
import { describe, expect, it } from 'vitest';
import { createTxFile, serializeTxFile } from '../src/txfile.js';
import { BACKEND, DOGE, type Env, makeKey, withEnv } from './helpers.js';
import { testnet } from '@dogejs/core';

/** Builds a normal file, then writes a "foreign" copy whose change output is smaller by `burn` (a larger fee). */
async function forged(env: Env, burn: bigint, name: string): Promise<{ keyFile: string; path: string }> {
  const key = makeKey();
  const dest = makeKey();
  const keyFile = await env.keyFile('key.txt', key);
  env.chain.fund(key.address, 1000n * DOGE);
  const b = await env.run('build', '--from', key.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'));
  expect(b.code, b.err).toBe(0);
  const loaded = parseTxFile(await env.read('u.json'));
  const idx = loaded.changeIndex;
  const tx = { ...loaded.tx, outputs: loaded.tx.outputs.map((o, i) => (i === idx ? { ...o, value: o.value - burn } : o)) };
  const file = createTxFile({ network: testnet, tx, prevouts: loaded.inputs, changeIndex: idx, feeRate: null, requirePrevTx: true });
  await env.write(name, serializeTxFile(file));
  return { keyFile, path: env.p(name) };
}

describe('files the CLI did not build are fee-checked again', () => {
  it('sign refuses a fee far above what the size needs, names the override flag, and writes nothing', async () => {
    await withEnv(async (env) => {
      const { keyFile, path } = await forged(env, 1n * DOGE, 'f.json'); // about 1 DOGE fee on a 226-byte transaction
      const r = await env.run('sign', path, '--key-file', keyFile, '--out', env.p('s.json'), '--json');
      expect(r.code).toBe(3);
      expect(r.json.error.code).toBe('FEE_TOO_HIGH');
      expect(r.json.error.message).toMatch(/failed the fee check/);
      expect(r.json.error.message).toContain('--override-fee-guard');
      expect(await env.exists('s.json')).toBe(false);
      // the key was never read: no "key" prompt or read happened before the refusal
    });
  });

  it('--override-fee-guard signs anyway, says so loudly, and records it in the JSON', async () => {
    await withEnv(async (env) => {
      const { keyFile, path } = await forged(env, 1n * DOGE, 'f.json');
      const r = await env.run('sign', path, '--key-file', keyFile, '--out', env.p('s.json'), '--override-fee-guard', '--json');
      expect(r.code, r.out + r.err).toBe(0);
      expect(r.err).toMatch(/FEE GUARD OVERRIDDEN by --override-fee-guard/);
      expect(r.json.feeCheck).toMatchObject({ ok: false, overridden: true });
      expect(r.json.feeCheck.failures.length).toBeGreaterThan(0);
      expect(r.json.warnings.join(' ')).toMatch(/OVERRIDDEN/);
      expect(r.json.state).toBe('signed');
    });
  });

  it('no flag lifts an absurd fee rate (above the high-fee level of Core)', async () => {
    await withEnv(async (env) => {
      const { keyFile, path } = await forged(env, 30n * DOGE, 'huge.json'); // above Core's high-fee level per kB
      const r = await env.run('sign', path, '--key-file', keyFile, '--out', env.p('s.json'), '--override-fee-guard', '--json');
      expect(r.code).toBe(3);
      expect(r.json.error.code).toBe('FEE_TOO_HIGH');
      expect(r.json.error.message).toMatch(/No option lifts this limit/);
    });
  });

  it('broadcast refuses the same file, even as a dry run, and decode only reports it', async () => {
    await withEnv(async (env) => {
      const { keyFile, path } = await forged(env, 1n * DOGE, 'f.json');
      // sign it with the override, then try to send it without
      const s = await env.run('sign', path, '--key-file', keyFile, '--out', env.p('s.json'), '--override-fee-guard');
      expect(s.code, s.err).toBe(0);
      const dry = await env.run('broadcast', env.p('s.json'), ...BACKEND, '--json');
      expect(dry.code).toBe(3);
      expect(dry.json.error.code).toBe('FEE_TOO_HIGH');
      const send = await env.run('broadcast', env.p('s.json'), '--broadcast', ...BACKEND);
      expect(send.code).toBe(3);
      expect(env.chain.posts).toBe(0);
      const ok = await env.run('broadcast', env.p('s.json'), '--override-fee-guard', ...BACKEND, '--json');
      expect(ok.code, ok.out + ok.err).toBe(0);
      expect(ok.json.feeCheck.overridden).toBe(true);
      // decode never refuses on the fee, it reports
      const d = await env.run('decode', env.p('s.json'));
      expect(d.code).toBe(0);
      expect(d.out).toMatch(/fee check:\s+\[x\] FAILED/);
      const dj = await env.run('decode', env.p('s.json'), '--json');
      expect(dj.json.feeCheck.ok).toBe(false);
      expect(dj.json.feeCheck.failures[0].guard).toBe('relative');
    });
  });

  it('--fee-rate tells the check what rate you meant; a normal CLI build passes untouched', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      const dest = makeKey();
      const kf = await env.keyFile('k.txt', key);
      env.chain.fund(key.address, 100n * DOGE);
      // built with a 5x fee rate: inside the 10x relative guard, so a plain sign works
      expect((await env.run('build', '--from', key.address, '--to', `${dest.address}:5`, '--fee-rate', '0.05', ...BACKEND, '--out', env.p('u.json'))).code).toBe(0);
      const s = await env.run('sign', env.p('u.json'), '--key-file', kf, '--out', env.p('s.json'), '--json');
      expect(s.code, s.err).toBe(0);
      expect(s.json.feeCheck.ok).toBe(true);
      expect(s.json.feeCheck.overridden).toBe(false);
    });
  });

  it('a payout resume re-checks the signed plan (a tampered plan with a recomputed checksum is refused)', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      const kf = await env.keyFile('k.txt', key);
      env.chain.fund(key.address, 500n * DOGE);
      const dest = makeKey();
      await env.write('pay.csv', `address,amount\n${dest.address},5\n`);
      const r = await env.run('payout', '--csv', env.p('pay.csv'), '--key-file', kf, ...BACKEND, '--report', env.p('rep.csv'));
      expect(r.code, r.err).toBe(0);
      // Rebuild the plan with a much larger fee: unsign nothing, just re-sign by a forged builder is not possible
      // without the key, so use the key to craft a signed high-fee batch and re-checksum the plan like an attacker could.
      const plan = JSON.parse(await env.read('rep.csv.plan.json'));
      const orig = parseTxFile(JSON.stringify(plan.batches[0].tx));
      const idx = orig.changeIndex;
      const { signInputs, jsonChecksum } = await import('@dogejs/core');
      const tx = { ...orig.unsignedTx, outputs: orig.unsignedTx.outputs.map((o, i) => (i === idx ? { ...o, value: o.value - 1n * DOGE } : o)) };
      const signed = signInputs(tx, orig.inputs, [(await env.read('k.txt')).trim()]);
      const file = createTxFile({ network: testnet, tx: signed, prevouts: orig.inputs, changeIndex: idx, feeRate: null, requirePrevTx: true });
      plan.batches[0].tx = JSON.parse(serializeTxFile(file));
      const { checksum: _c, ...body } = plan;
      void _c;
      plan.checksum = jsonChecksum(body);
      await env.write('rep.csv.plan.json', JSON.stringify(plan));
      const res = await env.run('payout', '--resume', env.p('rep.csv'), '--broadcast', ...BACKEND, '--json');
      expect(res.code).toBe(3);
      expect(res.json.error.code).toBe('FEE_TOO_HIGH');
      expect(env.chain.posts).toBe(0);
    });
  });
});
