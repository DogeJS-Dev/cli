import { describe, expect, it } from 'vitest';
import { BACKEND, DOGE, makeKey, withEnv } from './helpers.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const FAST = ['--poll', '0.05'];

describe('watch', () => {
  it('exits 0 once the payment has the confirmations, printing events', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      const run = env.run('watch', k.address, ...BACKEND, ...FAST, '--since', 'all', '--amount', '5', '--confirmations', '2', '--timeout', '10');
      await sleep(150);
      env.chain.fund(k.address, 5n * DOGE, { confirmed: false });
      await sleep(250);
      env.chain.mine();
      await sleep(250);
      env.chain.mine();
      const r = await run;
      expect(r.code, r.err).toBe(0);
      expect(r.out).toMatch(/Watching n\w+ on testnet for 5\.00 DOGE with 2 confirmations/);
      expect(r.out).toMatch(/detected [0-9a-f]{64}: 5\.00 DOGE/);
      expect(r.out).toMatch(/confirmed: 5\.00 DOGE with 2 confirmations/);
    });
  });

  it('prints one JSON object per event with --json', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      env.chain.fund(k.address, 7n * DOGE);
      const r = await env.run('watch', k.address, ...BACKEND, ...FAST, '--since', 'all', '--timeout', '10', '--json');
      expect(r.code, r.err).toBe(0);
      const lines = r.out.trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.map((l) => l.event ?? l.result)).toEqual(['detected', 'confirmed', 'confirmed']);
      expect(lines[1].amountKoinu).toBe('700000000');
      expect(lines.at(-1)).toMatchObject({ ok: true, result: 'confirmed' });
    });
  });

  it('exits 5 on timeout, also for an underpayment', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      env.chain.fund(k.address, 2n * DOGE);
      const r = await env.run('watch', k.address, ...BACKEND, ...FAST, '--since', 'all', '--amount', '5', '--timeout', '0.5', '--json');
      expect(r.code).toBe(5);
      expect(r.out).toMatch(/"satisfied":false/);
      expect(r.out.trim().split('\n').at(-1)).toContain('"result":"timeout"');
      const none = await env.run('watch', makeKey().address, ...BACKEND, ...FAST, '--timeout', '0.3');
      expect(none.code).toBe(5);
      expect(none.out).toMatch(/Timed out/);
    });
  });

  it('by default ignores payments confirmed before it started', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      env.chain.fund(k.address, 9n * DOGE); // block time is in 2023, "now" is 2026
      const r = await env.run('watch', k.address, ...BACKEND, ...FAST, '--timeout', '0.4');
      expect(r.code).toBe(5);
      const all = await env.run('watch', k.address, ...BACKEND, ...FAST, '--since', 'all', '--timeout', '5');
      expect(all.code).toBe(0);
    });
  });

  it('counts payments together towards --amount', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      env.chain.fund(k.address, 3n * DOGE);
      env.chain.fund(k.address, 4n * DOGE);
      const r = await env.run('watch', k.address, ...BACKEND, ...FAST, '--since', 'all', '--amount', '7', '--timeout', '5', '--json');
      expect(r.code, r.err).toBe(0);
    });
  });

  it('warns on stderr and keeps retrying while the backend is down', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      env.chain.fund(k.address, 3n * DOGE);
      env.chain.failGet = true;
      const run = env.run('watch', k.address, ...BACKEND, ...FAST, '--since', 'all', '--timeout', '10');
      await sleep(300);
      env.chain.failGet = false;
      const r = await run;
      expect(r.code, r.err).toBe(0);
      expect(r.err).toMatch(/backend problem, retrying/);
    });
  });

  it('can be stopped (Ctrl-C) and checks its arguments', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      const ac = new AbortController();
      env.signal = ac.signal;
      const run = env.run('watch', k.address, ...BACKEND, ...FAST);
      await sleep(200);
      ac.abort();
      const r = await run;
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/Stopped/);
      env.signal = undefined;
      expect((await env.run('watch', k.address, ...BACKEND, '--amount', '0')).code).toBe(2);
      expect((await env.run('watch', k.address, ...BACKEND, '--amount', '1.5.5')).code).toBe(2);
      expect((await env.run('watch', k.address, ...BACKEND, '--timeout', 'soon')).code).toBe(2);
      expect((await env.run('watch', k.address, ...BACKEND, '--since', 'yesterday')).code).toBe(2);
      expect((await env.run('watch', makeKey({ ...(await import('@dogejs/core')).mainnet }).address, ...BACKEND)).code).toBe(3);
    });
  });
});

describe('watch --txid (follow a payment you sent)', () => {
  it('waits for the transaction to be seen and to reach the confirmations', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      const funded = env.chain.fund(k.address, 5n * DOGE, { confirmed: false });
      const run = env.run('watch', '--txid', funded.txid, ...BACKEND, ...FAST, '--confirmations', '2', '--timeout', '10');
      await sleep(250);
      env.chain.mine();
      await sleep(250);
      env.chain.mine();
      const r = await run;
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain(`Following ${funded.txid} on testnet until it has 2 confirmations`);
      expect(r.out).toMatch(new RegExp(`seen ${funded.txid}: unconfirmed`));
      expect(r.out).toMatch(new RegExp(`confirmed: ${funded.txid} has 2 confirmations`));
    });
  });

  it('prints one JSON object per event and ends with a result line', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      const funded = env.chain.fund(k.address, 7n * DOGE);
      const r = await env.run('watch', '--txid', funded.txid, ...BACKEND, ...FAST, '--timeout', '10', '--json');
      expect(r.code, r.err).toBe(0);
      const lines = r.out.trim().split('\n').map((l) => JSON.parse(l));
      const kinds = lines.map((l) => l.event ?? l.result);
      expect(kinds[0]).toBe('seen');
      expect(kinds).toContain('confirmed');
      expect(lines.at(-1)).toMatchObject({ ok: true, result: 'confirmed', txid: funded.txid });
      // no progress line and no colour in JSON mode, even on a terminal
      env.tty = { stdout: true, stderr: true, columns: 100 };
      const t = await env.run('watch', '--txid', funded.txid, ...BACKEND, ...FAST, '--timeout', '10', '--json');
      expect(t.err).not.toContain('\u001b');
      expect(t.out).not.toContain('\u001b');
    });
  });

  it('exits 5 when the server never knows the transaction, and says so', async () => {
    await withEnv(async (env) => {
      const r = await env.run('watch', '--txid', 'cd'.repeat(32), ...BACKEND, ...FAST, '--timeout', '0.4', '--json');
      expect(r.code).toBe(5);
      expect(r.out.trim().split('\n').at(-1)).toContain('"result":"timeout"');
      const h = await env.run('watch', '--txid', 'cd'.repeat(32), ...BACKEND, ...FAST, '--timeout', '0.4');
      expect(h.out).toMatch(/the server never knew this transaction/);
    });
  });

  it('refuses a bad txid, both an address and --txid, none, and address-only options', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      expect((await env.run('watch', '--txid', 'xyz', ...BACKEND)).code).toBe(2);
      expect((await env.run('watch', k.address, '--txid', 'ab'.repeat(32), ...BACKEND)).code).toBe(2);
      expect((await env.run('watch', ...BACKEND)).code).toBe(2);
      expect((await env.run('watch', '--txid', 'ab'.repeat(32), '--amount', '5', ...BACKEND)).code).toBe(2);
    });
  });

  it('shows a progress line on a terminal (stderr only), nothing when piped', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      const funded = env.chain.fund(k.address, 5n * DOGE, { confirmed: false });
      env.tty = { stdout: true, stderr: true, columns: 100 };
      const run = env.run('watch', '--txid', funded.txid, ...BACKEND, ...FAST, '--confirmations', '1', '--timeout', '10');
      await sleep(300);
      env.chain.mine();
      const r = await run;
      expect(r.code, r.err).toBe(0);
      expect(r.err).toContain('\r\u001b[K');
      expect(r.err).toMatch(/last check \d\d:\d\d:\d\d UTC/);
      expect(r.out).not.toContain('\r');
      env.tty = {};
      const piped = env.chain.fund(k.address, 1n * DOGE);
      const p = await env.run('watch', '--txid', piped.txid, ...BACKEND, ...FAST, '--timeout', '10');
      expect(p.err).not.toContain('\r');
      expect(p.err).not.toContain('\u001b');
    });
  });
});
