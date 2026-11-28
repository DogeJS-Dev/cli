/** Every command that talks to a server first asks which network it is on, and refuses on a mismatch. */
import { mainnet } from '@dogejs/core';
import { describe, expect, it } from 'vitest';
import { BACKEND, DOGE, makeKey, withEnv } from './helpers.js';

describe('the server and --network must agree (genesis block hash check)', () => {
  it('every data-source command refuses a mainnet server when the network is testnet, before reading anything else', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      const dest = makeKey();
      const kf = await env.keyFile('k.txt', k);
      env.chain.fund(k.address, 50n * DOGE);
      // a signed file for the broadcast case, made while the server still tells the truth
      await env.run('build', '--from', k.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'));
      await env.run('sign', env.p('u.json'), '--key-file', kf, '--out', env.p('s.json'));
      await env.write('pay.csv', `address,amount\n${dest.address},5\n`);
      env.chain.reportedNetwork = 'mainnet';
      const cases: string[][] = [
        ['balance', k.address],
        ['utxos', k.address],
        ['build', '--from', k.address, '--to', `${dest.address}:5`, '--out', env.p('x1.json')],
        ['sweep', '--to', dest.address, '--key-file', kf, '--out', env.p('x2.json')],
        ['payout', '--csv', env.p('pay.csv'), '--key-file', kf, '--report', env.p('x3.csv')],
        ['watch', k.address, '--timeout', '1'],
        ['watch', '--txid', 'ab'.repeat(32), '--timeout', '1'],
        ['broadcast', env.p('s.json'), '--broadcast'],
      ];
      for (const c of cases) {
        env.chain.requests.length = 0;
        const r = await env.run(...c, ...BACKEND, '--json');
        expect(r.code, `${c[0]}: ${r.out}${r.err}`).toBe(3);
        expect(r.json.error.code, c[0]).toBe('WRONG_NETWORK');
        expect(r.json.error.message, c[0]).toMatch(/different network than --network testnet/);
        expect(r.json.error.message, c[0]).toMatch(/mainnet/);
        // nothing but the genesis look-up reached the server
        expect(env.chain.requests, c[0]).toEqual(['GET /block-height/0']);
      }
      expect(env.chain.posts).toBe(0);
    });
  });

  it('the check uses the network of the file for broadcast, and --network for the others', async () => {
    await withEnv(async (env) => {
      const k = makeKey(mainnet);
      const dest = makeKey(mainnet);
      const kf = await env.keyFile('k.txt', k);
      env.chain.fund(k.address, 50n * DOGE);
      // the server is a testnet server, the user says mainnet
      env.chain.reportedNetwork = 'testnet';
      const r = await env.run('build', '--network', 'mainnet', '--from', k.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'), '--yes-mainnet', '--json');
      expect(r.code).toBe(3);
      expect(r.json.error.code).toBe('WRONG_NETWORK');
      env.chain.reportedNetwork = undefined;
      const ok = await env.run('build', '--network', 'mainnet', '--from', k.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'), '--yes-mainnet', '--json');
      expect(ok.code, ok.err).toBe(0);
      await env.run('sign', env.p('u.json'), '--key-file', kf, '--out', env.p('s.json'), '--yes-mainnet');
      env.chain.reportedNetwork = 'testnet';
      const b = await env.run('broadcast', env.p('s.json'), '--broadcast', '--yes-mainnet', ...BACKEND, '--json');
      expect(b.code).toBe(3);
      expect(b.json.error.message).toMatch(/different network than --network mainnet/);
      expect(env.chain.posts).toBe(0);
    }, { network: mainnet });
  });

  it('a server that cannot say which network it is on is refused too', async () => {
    await withEnv(async (env) => {
      const k = makeKey();
      env.rawFetch = async (url) => (new URL(url).pathname === '/block-height/0' ? new Response('Block not found', { status: 404 }) : env.chain.fetch(url));
      const r = await env.run('balance', k.address, ...BACKEND, '--json');
      expect(r.code).not.toBe(0);
      expect(r.json.ok).toBe(false);
      // and an unknown genesis hash is refused with the network named as unknown
      env.rawFetch = async (url) => (new URL(url).pathname === '/block-height/0' ? new Response('00'.repeat(32), { status: 200 }) : env.chain.fetch(url));
      const u = await env.run('balance', k.address, ...BACKEND, '--json');
      expect(u.code).toBe(3);
      expect(u.json.error.code).toBe('WRONG_NETWORK');
      expect(u.json.error.message).toMatch(/genesis block is not the Dogecoin/);
    });
  });
});
