/** Files written by the browser tools and by command-line tool 0.1 work in the CLI, and what the CLI writes is version 2. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeWif, parseMultisigDescriptor, parseTxFile, testnet, verifyTransaction } from '@dogejs/core';
import { describe, expect, it } from 'vitest';
import { BACKEND, DOGE, type Env, makeKey, withEnv } from './helpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): Promise<string> => readFile(join(here, 'fixtures', name), 'utf8');
const fixtureKey = (label: string): string => encodeWif(createHash('sha256').update(`dogejs txfile fixture key ${label}`).digest(), { network: testnet });

async function put(env: Env, name: string, as = name): Promise<string> {
  return env.write(as, await fixture(name));
}
async function keyOf(env: Env, label: string): Promise<string> {
  const wif = fixtureKey(label);
  env.secrets.push(wif);
  return env.write(`key-${label}.txt`, wif + '\n');
}

describe('a file written by the browser tools (dogejs-unsigned-tx version 1)', () => {
  it('decodes, signs and broadcasts (dry run) in the CLI, and the result is version 2', async () => {
    await withEnv(async (env) => {
      const f = await put(env, 'web-v1-unsigned.json');
      const kA = await keyOf(env, 'A');
      const d = await env.run('decode', f);
      expect(d.code, d.err).toBe(0);
      expect(d.out).toMatch(/file:\s+browser tools file/);
      expect(d.out).toMatch(/fee check:\s+\[ok\]/);
      const s = await env.run('sign', f, '--key-file', kA, '--out', env.p('signed.json'), '--json');
      expect(s.code, s.out + s.err).toBe(0);
      expect(s.json.state).toBe('signed');
      expect(s.json.fileVersion).toBe(2);
      // no checksum in the old file: the CLI says so
      expect(s.err).toMatch(/no checksum/);
      const out = JSON.parse(await env.read('signed.json'));
      expect(out.format).toBe('dogejs-tx');
      expect(out.version).toBe(2);
      const parsed = parseTxFile(await env.read('signed.json'));
      expect(verifyTransaction(parsed.tx, parsed.inputs).valid).toBe(true);
      const dry = await env.run('broadcast', env.p('signed.json'), ...BACKEND, '--json');
      expect(dry.code, dry.out + dry.err).toBe(0);
      expect(dry.json.broadcast).toBe(false);
      expect(env.chain.posts).toBe(0);
    });
  });

  it('refuses a file for another network when --network says so', async () => {
    await withEnv(async (env) => {
      const f = await put(env, 'web-v1-unsigned.json');
      const kA = await keyOf(env, 'A');
      const r = await env.run('sign', f, '--network', 'mainnet', '--key-file', kA, '--out', env.p('x.json'), '--json');
      expect(r.code).toBe(3);
      expect(r.json.error.code).toBe('WRONG_NETWORK');
      expect(await env.exists('x.json')).toBe(false);
      expect((await env.run('decode', f, '--network', 'mainnet')).code).toBe(3);
    });
  });

  it('a tampered browser file that no longer matches its previous transaction is rejected', async () => {
    await withEnv(async (env) => {
      const j = JSON.parse(await fixture('web-v1-unsigned.json'));
      j.prevouts[0].valueKoinu = '900000000'; // claims more than the previous transaction holds
      await env.write('t.json', JSON.stringify(j));
      const kA = await keyOf(env, 'A');
      const r = await env.run('sign', env.p('t.json'), '--key-file', kA, '--out', env.p('x.json'), '--json');
      expect(r.code).toBe(4);
      expect(r.json.error.code).toBe('UTXO_MISMATCH');
    });
  });

  it('a browser file without previous transactions can be decoded (with a warning) but never signed', async () => {
    await withEnv(async (env) => {
      const j = JSON.parse(await fixture('web-v1-unsigned.json'));
      delete j.prevouts[0].prevTxHex;
      await env.write('np.json', JSON.stringify(j));
      const d = await env.run('decode', env.p('np.json'));
      expect(d.code, d.err).toBe(0);
      expect(d.err).toMatch(/no previous transaction/);
      const kA = await keyOf(env, 'A');
      const r = await env.run('sign', env.p('np.json'), '--key-file', kA, '--out', env.p('x.json'), '--json');
      expect(r.code).toBe(3);
      expect(r.json.error.code).toBe('UTXO_UNVERIFIED');
    });
  });
});

describe('files written by command-line tool 0.1 (dogejs-tx version 1)', () => {
  it('signs an unsigned v1 file and writes version 2', async () => {
    await withEnv(async (env) => {
      const f = await put(env, 'cli-v1-p2pkh-unsigned.json');
      const kA = await keyOf(env, 'A');
      const s = await env.run('sign', f, '--key-file', kA, '--out', env.p('s.json'), '--json');
      expect(s.code, s.out + s.err).toBe(0);
      expect(s.json.state).toBe('signed');
      expect(JSON.parse(await env.read('s.json')).version).toBe(2);
    });
  });

  it('reads signed v1 files (compressed, uncompressed and multisig) and checks them with the broadcast dry run', async () => {
    await withEnv(async (env) => {
      for (const name of ['cli-v1-p2pkh-signed.json', 'cli-v1-uncompressed-signed.json', 'cli-v1-multisig-signed.json']) {
        const f = await put(env, name);
        const r = await env.run('broadcast', f, ...BACKEND, '--json');
        expect(r.code, `${name}: ${r.out}${r.err}`).toBe(0);
        expect(r.json.feeCheck.ok, name).toBe(true);
        expect(r.json.broadcast).toBe(false);
      }
    });
  });

  it('shows who has signed a v1 multisig file, then completes it with another key', async () => {
    await withEnv(async (env) => {
      const f = await put(env, 'cli-v1-multisig-partial.json');
      const d = await env.run('decode', f);
      expect(d.code, d.err).toBe(0);
      // the 2-of-3 was signed by key 3 (C): "signed by key 3 of 3; 1 more needed"
      expect(d.out).toContain('signed by key 3 of 3; 1 more needed');
      const dj = await env.run('decode', f, '--json');
      const ms = dj.json.inputs.find((i: any) => i.multisig).multisig;
      expect(ms).toMatchObject({ m: 2, n: 3, signedKeys: [3], missingKeys: [1, 2], complete: false });
      const kA = await keyOf(env, 'A');
      const s = await env.run('multisig', 'sign', f, '--key-file', kA, '--out', env.p('done.json'));
      // this fixture also has a P2PKH input, so the multisig-only command refuses it ...
      expect(s.code).toBe(3);
      // ... and plain sign completes both inputs with key A
      const p = await env.run('sign', f, '--key-file', kA, '--out', env.p('done.json'), '--json');
      expect(p.code, p.out + p.err).toBe(0);
      expect(p.json.state).toBe('signed');
      const parsed = parseTxFile(await env.read('done.json'));
      expect(verifyTransaction(parsed.tx, parsed.inputs).valid).toBe(true);
    });
  });

  it('refuses an edited v1 file by its checksum', async () => {
    await withEnv(async (env) => {
      const j = JSON.parse(await fixture('cli-v1-p2pkh-unsigned.json'));
      j.summary.feeKoinu = '1';
      await env.write('e.json', JSON.stringify(j));
      const r = await env.run('decode', env.p('e.json'), '--json');
      expect(r.code).toBe(4);
      expect(r.json.error.code).toBe('FILE_CHECKSUM');
    });
  });
});

describe('version 2 files', () => {
  it('the example from the format document decodes, shows the multisig state and reads as v2', async () => {
    await withEnv(async (env) => {
      const f = await put(env, 'v2-multisig-partial.json');
      const d = await env.run('decode', f);
      expect(d.code, d.err).toBe(0);
      expect(d.out).toContain('signed by key 3 of 3; 1 more needed');
      expect(d.out).not.toMatch(/file:\s+older/);
    });
  });

  it('combine merges a v1 and a v2 copy of the same transaction', async () => {
    await withEnv(async (env) => {
      const a = await put(env, 'cli-v1-multisig-partial.json');
      // sign the same unsigned v1 file with key A and combine: key C (from the partial) + key A
      const unsigned = await put(env, 'cli-v1-multisig-unsigned.json');
      const kA = await keyOf(env, 'A');
      const sA = await env.run('sign', unsigned, '--key-file', kA, '--out', env.p('a.json'));
      expect(sA.code, sA.err).toBe(0);
      const c = await env.run('multisig', 'combine', a, env.p('a.json'), '--out', env.p('c.json'), '--json');
      expect(c.code, c.out + c.err).toBe(0);
      expect(c.json.state).toBe('signed');
      expect(JSON.parse(await env.read('c.json')).version).toBe(2);
    });
  });

  it('everything the CLI writes is version 2 and reads back with core', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      const dest = makeKey();
      const kf = await env.keyFile('k.txt', key);
      env.chain.fund(key.address, 100n * DOGE);
      expect((await env.run('build', '--from', key.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'))).code).toBe(0);
      expect((await env.run('sign', env.p('u.json'), '--key-file', kf, '--out', env.p('s.json'))).code).toBe(0);
      expect((await env.run('sweep', '--to', dest.address, '--key-file', kf, ...BACKEND, '--out', env.p('sw.json'))).code).toBe(0);
      for (const n of ['u.json', 's.json', 'sw.json']) {
        const j = JSON.parse(await env.read(n));
        expect(j.version, n).toBe(2);
        expect(parseTxFile(await env.read(n)).source.version, n).toBe(2);
      }
    });
  });
});

describe('multisig descriptors', () => {
  it('reads the browser-tools descriptor, the v1 command-line descriptor and v2 in build --descriptor', async () => {
    await withEnv(async (env) => {
      for (const name of ['descriptor-web-v1.json', 'descriptor-cli-v1.json', 'descriptor-v2.json']) {
        const text = await fixture(name);
        const d = parseMultisigDescriptor(text);
        await env.write(name, text);
        if (d.network.name !== 'testnet') continue;
        env.chain.fund(d.address, 60n * DOGE);
        const dest = makeKey();
        const b = await env.run('build', '--from', d.address, '--descriptor', env.p(name), '--to', `${dest.address}:10`, ...BACKEND, '--out', env.p(`b-${name}`), '--json');
        expect(b.code, `${name}: ${b.out}${b.err}`).toBe(0);
        expect(b.json.state).toBe('unsigned');
      }
    });
  });

  it('writes version 2 that core (and so the browser tools) reads', async () => {
    await withEnv(async (env) => {
      const keys = [makeKey(), makeKey(), makeKey()];
      const r = await env.run('multisig', 'create', '--m', '2', ...keys.flatMap((k) => ['--pubkey', k.publicKeyHex]), '--out', env.p('d.json'), '--json');
      expect(r.code, r.err).toBe(0);
      const d = parseMultisigDescriptor(await env.read('d.json'));
      expect(d.source.version).toBe(2);
      expect(d.address).toBe(r.json.address);
      expect(r.json.fileVersion).toBe(2);
    });
  });
});
