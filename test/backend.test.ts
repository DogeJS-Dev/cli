import { GENESIS_HASHES } from '@dogejs/backends';
import { describe, expect, it } from 'vitest';
import { BACKEND, DOGE, ESPLORA, type Env, makeKey, withEnv } from './helpers.js';

describe('balance and utxos', () => {
  it('report confirmed and unconfirmed amounts from the indexer', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      env.chain.fund(k.address, 12n * DOGE);
      env.chain.fund(k.address, 3n * DOGE, { confirmed: false });
      const b = await env.run('balance', k.address, ...BACKEND, '--json');
      expect(b.code, b.err).toBe(0);
      expect(b.json.addresses[0]).toMatchObject({ confirmedKoinu: '1200000000', unconfirmedKoinu: '300000000', totalKoinu: '1500000000', utxoCount: 2 });
      const h = await env.run('balance', k.address, ...BACKEND);
      expect(h.out).toMatch(/Confirmed DOGE\s+Unconfirmed DOGE\s+Outputs/);
      expect(h.out).toMatch(new RegExp(`${k.address}\\s+12\\.00\\s+3\\.00\\s+2`));
      const u = await env.run('utxos', k.address, ...BACKEND, '--json');
      expect(u.json.utxos.length).toBe(2);
      expect(u.json.utxos.find((x: any) => x.confirmed).confirmations).toBe(6);
      expect(u.json.utxos.find((x: any) => !x.confirmed).confirmations).toBe(0);
      expect((await env.run('utxos', makeKey().address, ...BACKEND)).out).toContain('No unspent outputs.');
    });
  });

  it('refuses addresses of another network and bad addresses', async () => {
    await withEnv(async (env) => {
      const r = await env.run('balance', 'DNotARealAddress', ...BACKEND);
      expect(r.code).toBe(2);
      const m = await env.run('balance', 'D64ipjHzU9X5xYUiTsoob7gTBKbvQYLt29', ...BACKEND);
      expect(m.code).toBe(2);
      expect(m.err).toMatch(/not a testnet address/);
      expect(env.chain.requests).toEqual([]);
    });
  });
});

describe('there is never a default endpoint', () => {
  it('every backend command needs --esplora or --rpc', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      const kf = await env.keyFile('k.txt', k);
      const dest = makeKey();
      await env.write('s.json', '{}');
      const cmds = [
        ['balance', k.address],
        ['utxos', k.address],
        ['build', '--from', k.address, '--to', `${dest.address}:5`],
        ['sweep', '--to', dest.address, '--key-file', kf],
        ['payout', '--csv', env.p('s.json'), '--key-file', kf],
        ['watch', k.address],
      ];
      for (const c of cmds) {
        const r = await env.run(...c, '--json');
        // payout reads its CSV first; it fails there. Everything else must say that no endpoint was given.
        if (c[0] !== 'payout') {
          expect(r.code, c.join(' ')).toBe(2);
          expect(r.json.error.message).toMatch(/no default endpoint|DogeJS has no default/i);
        }
      }
      expect(env.chain.requests).toEqual([]);
    });
  });

  it('address-history commands refuse a Core-only setup, and bad URLs are usage errors', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      const r = await env.run('balance', k.address, '--rpc', 'http://127.0.0.1:22555/');
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/address history/);
      const bad = await env.run('balance', k.address, '--esplora', 'not a url');
      expect(bad.code).toBe(2);
      const creds = await env.run('balance', k.address, '--esplora', 'https://user:hunter2@host.invalid');
      expect(creds.code).toBe(2);
      expect(creds.err).not.toContain('hunter2');
    });
  });
});

describe('Core RPC backend with credentials from the environment or a file', () => {
  async function signedFile(env: Env): Promise<{ file: string; dest: string }> {
    const k = makeKey();
    const kf = await env.keyFile('k.txt', k);
    const dest = makeKey();
    env.chain.fund(k.address, 50n * DOGE);
    await env.run('build', '--from', k.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'));
    await env.run('sign', env.p('u.json'), '--key-file', kf, '--out', env.p('s.json'));
    return { file: env.p('s.json'), dest: dest.address };
  }
  function rpcFetch(env: Env, calls: { method: string; auth: string | null }[]) {
    env.rawFetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push({ method: body.method, auth: new Headers(init?.headers).get('authorization') });
      if (body.method === 'sendrawtransaction') {
        const r = await env.chain.fetch(`${ESPLORA}/tx`, { method: 'POST', body: body.params[0] });
        const text = await r.text();
        return r.status === 200
          ? new Response(JSON.stringify({ result: text, error: null, id: body.id }), { status: 200 })
          : new Response(JSON.stringify({ result: null, error: { code: -26, message: text }, id: body.id }), { status: 500 });
      }
      // The network check: Core reports the chain name and its genesis block hash.
      if (body.method === 'getblockhash') return new Response(JSON.stringify({ result: GENESIS_HASHES.testnet, error: null, id: body.id }), { status: 200 });
      if (body.method === 'getblockchaininfo') return new Response(JSON.stringify({ result: { chain: 'test' }, error: null, id: body.id }), { status: 200 });
      return new Response(JSON.stringify({ result: null, error: { code: -5, message: 'No such mempool or blockchain transaction' }, id: body.id }), { status: 500 });
    };
  }

  it('broadcasts through --rpc using user:password from an environment variable, never printing it', async () => {
    await withEnv(async (env) => {
      const { file, dest } = await signedFile(env);
      const calls: { method: string; auth: string | null }[] = [];
      rpcFetch(env, calls);
      const pw = 'throwaway-test-password-123';
      env.secrets.push(pw, `rpcuser:${pw}`, Buffer.from(`rpcuser:${pw}`).toString('base64'));
      env.vars.RPC_CREDS = `rpcuser:${pw}`;
      const r = await env.run('broadcast', file, '--broadcast', '--rpc', 'http://127.0.0.1:22555/', '--rpc-auth-env', 'RPC_CREDS', '--json');
      expect(r.code, r.out + r.err).toBe(0);
      expect(calls.some((c) => c.method === 'sendrawtransaction')).toBe(true);
      expect(calls.every((c) => c.auth === `Basic ${Buffer.from(`rpcuser:${pw}`).toString('base64')}`)).toBe(true);
      expect(env.chain.paidTo(dest)).toBe(5n * DOGE);
      // second time: the node says "already in block chain" -> reported as already known, not an error
      const again = await env.run('broadcast', file, '--broadcast', '--rpc', 'http://127.0.0.1:22555/', '--rpc-auth-env', 'RPC_CREDS', '--json');
      expect(again.code, again.out + again.err).toBe(0);
      expect(again.json.result).toBe('already-known');
    });
  });

  it('reads credentials from a file (with a permission warning) and rejects a malformed credential string', async () => {
    await withEnv(async (env) => {
      const { file } = await signedFile(env);
      const calls: { method: string; auth: string | null }[] = [];
      rpcFetch(env, calls);
      const pw = 'another-throwaway-pw-456';
      env.secrets.push(pw);
      const cf = await env.write('rpc.txt', `rpcuser:${pw}\n`, 0o644);
      const r = await env.run('broadcast', file, '--broadcast', '--rpc', 'http://127.0.0.1:22555/', '--rpc-auth-file', cf);
      expect(r.code, r.err).toBe(0);
      expect(r.err).toMatch(/readable by group or others/);
      env.vars.BAD = 'no-colon-here';
      const bad = await env.run('broadcast', file, '--broadcast', '--rpc', 'http://127.0.0.1:22555/', '--rpc-auth-env', 'BAD');
      expect(bad.code).toBe(2);
      const both = await env.run('broadcast', file, '--broadcast', '--rpc', 'http://127.0.0.1:22555/', '--rpc-auth-env', 'BAD', '--rpc-auth-file', cf);
      expect(both.code).toBe(2);
    });
  });

  it('a wrong password reports an HTTP 401 without the credentials', async () => {
    await withEnv(async (env) => {
      const { file } = await signedFile(env);
      env.rawFetch = async () => new Response('', { status: 401 });
      const pw = 'wrong-throwaway-pw-789';
      env.secrets.push(pw);
      env.vars.C = `u:${pw}`;
      const r = await env.run('broadcast', file, '--broadcast', '--rpc', 'http://127.0.0.1:22555/', '--rpc-auth-env', 'C', '--json');
      expect(r.code).toBe(1);
      expect(r.json.error.message).toMatch(/401/);
    });
  });
});

describe('redaction', () => {
  it('scrubs a registered secret even if a lower layer puts it in an error message', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      const kf = await env.keyFile('kk.txt', k);
      env.chain.fund(k.address, 10n * DOGE);
      await env.run('build', '--from', k.address, '--to', `${makeKey().address}:5`, ...BACKEND, '--out', env.p('u.json'));
      await env.run('sign', env.p('u.json'), '--key-file', kf, '--out', env.p('s.json'));
      const pw = 'leaky-throwaway-pw-000111';
      env.secrets.push(pw);
      env.vars.C = `u:${pw}`;
      env.rawFetch = async () => {
        throw new Error(`connect failed http://u:${pw}@host`);
      };
      const r = await env.run('broadcast', env.p('s.json'), '--broadcast', '--rpc', 'http://127.0.0.1:22555/', '--rpc-auth-env', 'C', '--json');
      expect(r.code).toBe(1);
      expect(r.out).not.toContain(pw);
    });
  });
});

describe('backend failures', () => {
  it('network and HTTP errors exit 1 and write nothing', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      const dest = makeKey();
      env.rawFetch = async () => {
        throw new TypeError('fetch failed');
      };
      const r = await env.run('build', '--from', k.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'), '--json');
      expect(r.code).toBe(1);
      expect(r.json.error.code).toBe('BACKEND_NETWORK');
      expect(await env.exists('u.json')).toBe(false);
      env.rawFetch = undefined;
      env.chain.failGet = true;
      const h = await env.run('balance', k.address, ...BACKEND);
      expect(h.code).toBe(1);
    });
  });

  it('a backend that does not know a funding transaction stops the build', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      const dest = makeKey();
      env.chain.fund(k.address, 20n * DOGE);
      const real = env.chain.fetch;
      env.rawFetch = async (url, init) => (/\/hex$/.test(url) ? new Response('Transaction not found', { status: 404 }) : real(url, init));
      const r = await env.run('build', '--from', k.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'), '--json');
      expect(r.code).toBe(1);
      expect(r.json.error.code).toBe('PREVTX_MISSING');
    });
  });
});
