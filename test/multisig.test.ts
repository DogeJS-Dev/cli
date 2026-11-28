import { parseTxFile, verifyTransaction } from '@dogejs/core';
import { describe, expect, it } from 'vitest';
import { BACKEND, DOGE, Env, makeKey, withEnv } from './helpers.js';

async function setup(env: Env) {
  const keys = [makeKey(), makeKey(), makeKey()];
  const files: string[] = [];
  for (const [i, k] of keys.entries()) files.push(await env.keyFile(`k${i}.txt`, k));
  const create = await env.run('multisig', 'create', '--m', '2', ...keys.flatMap((k) => ['--pubkey', k.publicKeyHex]), '--out', env.p('ms.json'), '--json');
  expect(create.code, create.err).toBe(0);
  const address: string = create.json.address;
  env.chain.fund(address, 80n * DOGE);
  const dest = makeKey();
  const b = await env.run('build', '--from', address, '--descriptor', env.p('ms.json'), '--to', `${dest.address}:20`, ...BACKEND, '--out', env.p('u.json'), '--json');
  expect(b.code, b.out + b.err).toBe(0);
  return { keys, files, address, dest };
}

const verifySigned = async (env: Env, name: string): Promise<boolean> => {
  const f = parseTxFile(await env.read(name));
  return verifyTransaction(f.tx, f.inputs).valid;
};

describe('multisig create', () => {
  it('writes a validated descriptor with the P2SH address and refuses bad input', async () => {
    await withEnv(async (env) => {
      const [a, b, c] = [makeKey(), makeKey(), makeKey()];
      const r = await env.run('multisig', 'create', '--m', '2', '--pubkey', `${a.publicKeyHex},${b.publicKeyHex}`, '--pubkey', c.publicKeyHex, '--out', env.p('d.json'), '--json');
      expect(r.code).toBe(0);
      expect(r.json.m).toBe(2);
      expect(r.json.n).toBe(3);
      expect(r.json.address).toMatch(/^2/); // testnet P2SH
      const d = await env.readJson('d.json');
      expect(d.format).toBe('dogejs-multisig');
      expect(d.version).toBe(2);
      expect(d.publicKeys).toEqual([a.publicKeyHex, b.publicKeyHex, c.publicKeyHex]);
      // order matters unless --sort
      const swapped = await env.run('multisig', 'create', '--m', '2', '--pubkey', c.publicKeyHex, '--pubkey', a.publicKeyHex, '--pubkey', b.publicKeyHex, '--out', env.p('d2.json'), '--json');
      expect(swapped.json.address).not.toBe(r.json.address);
      const s1 = await env.run('multisig', 'create', '--m', '2', '--sort', '--pubkey', c.publicKeyHex, '--pubkey', a.publicKeyHex, '--pubkey', b.publicKeyHex, '--out', env.p('d3.json'), '--json');
      const s2 = await env.run('multisig', 'create', '--m', '2', '--sort', '--pubkey', a.publicKeyHex, '--pubkey', b.publicKeyHex, '--pubkey', c.publicKeyHex, '--out', env.p('d4.json'), '--json');
      expect(s1.json.address).toBe(s2.json.address);
      // refusals
      expect((await env.run('multisig', 'create', '--m', '4', '--pubkey', a.publicKeyHex, '--pubkey', b.publicKeyHex, '--out', env.p('x.json'))).code).toBe(3);
      expect((await env.run('multisig', 'create', '--m', '1', '--pubkey', a.publicKeyHex, '--pubkey', a.publicKeyHex, '--out', env.p('x.json'))).code).toBe(3);
      expect((await env.run('multisig', 'create', '--m', '1', '--pubkey', 'nothex', '--out', env.p('x.json'))).code).toBe(4);
      expect((await env.run('multisig', 'create', '--pubkey', a.publicKeyHex, '--out', env.p('x.json'))).code).toBe(2);
      expect((await env.run('multisig', 'create', '--m', '2', '--pubkey', a.publicKeyHex, '--pubkey', b.publicKeyHex, '--out', env.p('d.json'))).code).toBe(3); // exists
      // a tampered descriptor is rejected where it is used
      const tampered = { ...d, m: 1 };
      await env.write('t.json', JSON.stringify(tampered));
      const key = makeKey();
      const bld = await env.run('build', '--from', r.json.address, '--descriptor', env.p('t.json'), '--to', `${key.address}:5`, ...BACKEND, '--out', env.p('u.json'));
      expect(bld.code).toBe(4);
    });
  });
});

describe('multisig 2-of-3 across separate sign invocations', () => {
  const orders: [number, number][] = [[0, 1], [2, 0], [1, 2], [2, 1]];
  for (const [first, second] of orders) {
    it(`keys ${first} then ${second}: partial, then complete, then spendable on the (mock) chain`, async () => {
      await withEnv(async (env) => {
        const { files, address, dest, keys } = await setup(env);
        const s1 = await env.run('multisig', 'sign', env.p('u.json'), '--key-file', files[first] as string, '--out', env.p('s1.json'), '--json');
        expect(s1.code, s1.err).toBe(0);
        expect(s1.json.state).toBe('partial');
        expect(s1.json.signatures).toMatchObject([{ input: 0, have: 1, need: 2, signedKeys: [first + 1], complete: false }]);
        expect(s1.json.signatures[0].description).toBe(`signed by key ${first + 1} of 3; 1 more needed`);
        const human = await env.run('multisig', 'sign', env.p('u.json'), '--key-file', files[first] as string, '--out', env.p('s1h.json'));
        expect(human.out).toContain(`signed by key ${first + 1} of 3; 1 more needed`);
        expect(human.out).toMatch(/partial/);
        const f1 = await env.readJson('s1.json');
        expect(f1.inputs[0].signatures.map((x: any) => x.publicKey)).toEqual([keys[first]!.publicKeyHex]);
        expect(await verifySigned(env, 's1.json')).toBe(false);
        // the same key twice is refused
        const dup = await env.run('multisig', 'sign', env.p('s1.json'), '--key-file', files[first] as string, '--out', env.p('dup.json'), '--json');
        expect(dup.code).toBe(3);
        expect(dup.json.error.code).toBe('ALREADY_SIGNED_BY_KEY');
        // a broadcast of a partial file is refused
        expect((await env.run('broadcast', env.p('s1.json'), '--broadcast', ...BACKEND)).code).toBe(3);

        const s2 = await env.run('multisig', 'sign', env.p('s1.json'), '--key-file', files[second] as string, '--out', env.p('s2.json'), '--json');
        expect(s2.code, s2.err).toBe(0);
        expect(s2.json.state).toBe('signed');
        expect(s2.json.txid).toMatch(/^[0-9a-f]{64}$/);
        const f2 = await env.readJson('s2.json');
        expect(f2.inputs[0].signatures.map((x: any) => x.publicKey).sort()).toEqual([keys[first]!.publicKeyHex, keys[second]!.publicKeyHex].sort());
        expect(await verifySigned(env, 's2.json')).toBe(true);

        // the third cosigner finds nothing left to do
        const third = [0, 1, 2].find((i) => i !== first && i !== second) as number;
        const s3 = await env.run('multisig', 'sign', env.p('s2.json'), '--key-file', files[third] as string, '--out', env.p('s3.json'), '--json');
        expect(s3.code).toBe(3);
        expect(s3.json.error.code).toBe('ALREADY_SIGNED');

        const sent = await env.run('broadcast', env.p('s2.json'), '--broadcast', ...BACKEND, '--json');
        expect(sent.code, sent.out + sent.err).toBe(0);
        expect(env.chain.paidTo(dest.address)).toBe(20n * DOGE);
        expect(env.chain.paidTo(address)).toBeGreaterThan(0n); // change back to the multisig
      });
    });
  }

  it('signing copies in parallel and merging gives the same result, in any order', async () => {
    await withEnv(async (env) => {
      const { files, dest } = await setup(env);
      await env.run('multisig', 'sign', env.p('u.json'), '--key-file', files[0] as string, '--out', env.p('a.json'));
      await env.run('multisig', 'sign', env.p('u.json'), '--key-file', files[2] as string, '--out', env.p('c.json'));
      await env.run('multisig', 'sign', env.p('u.json'), '--key-file', files[1] as string, '--out', env.p('b.json'));
      const ac = await env.run('multisig', 'combine', env.p('a.json'), env.p('c.json'), '--out', env.p('ac.json'), '--json');
      expect(ac.code, ac.err).toBe(0);
      expect(ac.json.state).toBe('signed');
      expect(await verifySigned(env, 'ac.json')).toBe(true);
      const ca = await env.run('multisig', 'combine', env.p('c.json'), env.p('a.json'), '--out', env.p('ca.json'), '--json');
      expect(ca.json.state).toBe('signed');
      expect(await verifySigned(env, 'ca.json')).toBe(true);
      // more distinct signatures than the m that are needed: refused, nothing written
      const all = await env.run('multisig', 'combine', env.p('a.json'), env.p('b.json'), env.p('c.json'), '--out', env.p('all.json'), '--json');
      expect(all.code).toBe(3);
      expect(all.json.error.code).toBe('TOO_MANY_SIGNATURES');
      expect(await env.exists('all.json')).toBe(false);
      // incomplete merges stay partial
      const aa = await env.run('multisig', 'combine', env.p('a.json'), env.p('a.json'), '--out', env.p('aa.json'), '--json');
      expect(aa.code, aa.err).toBe(0);
      expect(aa.json.state).toBe('partial');
      expect(aa.json.signatures).toMatchObject([{ input: 0, have: 1, need: 2 }]);
      const sent = await env.run('broadcast', env.p('ac.json'), '--broadcast', ...BACKEND);
      expect(sent.code, sent.err).toBe(0);
      expect(env.chain.paidTo(dest.address)).toBe(20n * DOGE);
    });
  });

  it('refuses keys that are not cosigners, mixed-up files and a non-multisig file', async () => {
    await withEnv(async (env) => {
      const { files } = await setup(env);
      const outsider = await env.keyFile('out.txt', makeKey());
      const r = await env.run('multisig', 'sign', env.p('u.json'), '--key-file', outsider, '--out', env.p('x.json'), '--json');
      expect(r.code).toBe(3);
      expect(r.json.error.code).toBe('NOT_A_COSIGNER');
      expect(await env.exists('x.json')).toBe(false);

      // combine two different transactions
      const keys = [makeKey(), makeKey()];
      env.chain.fund(keys[0]!.address, 40n * DOGE);
      await env.run('build', '--from', keys[0]!.address, '--to', `${keys[1]!.address}:5`, ...BACKEND, '--out', env.p('plain.json'));
      await env.run('multisig', 'sign', env.p('u.json'), '--key-file', files[0] as string, '--out', env.p('a.json'));
      const mix = await env.run('multisig', 'combine', env.p('a.json'), env.p('plain.json'), '--out', env.p('mix.json'));
      expect(mix.code).toBe(3);
      const notMs = await env.run('multisig', 'sign', env.p('plain.json'), '--key-file', files[0] as string, '--out', env.p('y.json'));
      expect(notMs.code).toBe(3);
      expect(notMs.err).toMatch(/only multisig/);
      // an edited signature list is caught by the checksum
      const j = await env.readJson('a.json');
      j.inputs[0].signatures = [];
      await env.write('edited.json', JSON.stringify(j));
      expect((await env.run('multisig', 'sign', env.p('edited.json'), '--key-file', files[1] as string, '--out', env.p('z.json'))).code).toBe(4);
    });
  });

  it('plain `sign` also adds signatures to a multisig file', async () => {
    await withEnv(async (env) => {
      const { files } = await setup(env);
      const a = await env.run('sign', env.p('u.json'), '--key-file', files[1] as string, '--out', env.p('a.json'), '--json');
      expect(a.code, a.err).toBe(0);
      expect(a.json.state).toBe('partial');
      const b = await env.run('sign', env.p('a.json'), '--key-file', files[2] as string, '--out', env.p('b.json'), '--json');
      expect(b.json.state).toBe('signed');
      expect(await verifySigned(env, 'b.json')).toBe(true);
    });
  });
});
