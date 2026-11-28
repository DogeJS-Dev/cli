import { chmod, stat } from 'node:fs/promises';
import { HDNode, decodeWif, generateMnemonic, mainnet, signMessage, testnet, verifyMessage } from '@dogejs/core';
import { describe, expect, it } from 'vitest';
import { Env, hex, makeKey, withEnv } from './helpers.js';

describe('key new', () => {
  it('writes a WIF with mode 0600 and never prints it', async () => {
    await withEnv(async (env) => {
      const r = await env.run('key', 'new', '--out', env.p('k.txt'), '--json');
      expect(r.code).toBe(0);
      const wif = (await env.read('k.txt')).trim();
      env.secrets.push(wif);
      expect(r.out).not.toContain(wif);
      expect((await stat(env.p('k.txt'))).mode & 0o777).toBe(0o600);
      const d = decodeWif(wif, testnet);
      expect(d.compressed).toBe(true);
      expect(r.json.address).toMatch(/^n/);
      expect(r.json.network).toBe('testnet');
      // never overwritten without --force
      const again = await env.run('key', 'new', '--out', env.p('k.txt'));
      expect(again.code).toBe(3);
      expect((await env.read('k.txt')).trim()).toBe(wif);
      const forced = await env.run('key', 'new', '--out', env.p('k.txt'), '--force');
      expect(forced.code).toBe(0);
      expect((await env.read('k.txt')).trim()).not.toBe(wif);
      expect((await stat(env.p('k.txt'))).mode & 0o777).toBe(0o600);
    });
  });

  it('makes a 24 word seed phrase, or 12, and derives the documented address', async () => {
    await withEnv(async (env) => {
      const r = await env.run('key', 'new', '--seed-phrase', '--out', env.p('s.txt'), '--json');
      expect(r.code).toBe(0);
      const words = (await env.read('s.txt')).trim();
      env.secrets.push(words);
      expect(words.split(' ').length).toBe(24);
      const root = HDNode.fromMnemonic(words, { network: testnet });
      expect(r.json.address).toBe(root.derive("m/44'/1'/0'/0/0").toAddress());
      expect(r.json.path).toBe("m/44'/1'/0'/0/0");
      const short = await env.run('key', 'new', '--seed-phrase', '--words', '12', '--out', env.p('s12.txt'));
      expect(short.code).toBe(0);
      expect((await env.read('s12.txt')).trim().split(' ').length).toBe(12);
      expect((await env.run('key', 'new', '--words', '12', '--out', env.p('x.txt'))).code).toBe(2);
    });
  });

  it('mainnet keys need --network mainnet', async () => {
    await withEnv(async (env) => {
      const r = await env.run('key', 'new', '--network', 'mainnet', '--out', env.p('m.txt'), '--json');
      env.secrets.push((await env.read('m.txt')).trim());
      expect(r.json.address).toMatch(/^D/);
      decodeWif((await env.read('m.txt')).trim(), mainnet);
    });
  });
});

describe('key address', () => {
  it('derives from a WIF file, a seed file, an env var, a hidden prompt, an xpub and a pubkey', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      const kf = await env.keyFile('k.txt', key);
      const a = await env.run('key', 'address', '--key-file', kf, '--json');
      expect(a.json.addresses[0].address).toBe(key.address);
      expect(a.json.addresses[0].publicKey).toBe(key.publicKeyHex);

      const words = generateMnemonic(256);
      env.secrets.push(words);
      const sf = await env.write('s.txt', words + '\n');
      const root = HDNode.fromMnemonic(words, { network: testnet });
      const s = await env.run('key', 'address', '--key-file', sf, '--count', '3', '--json');
      expect(s.json.addresses.map((x: any) => x.address)).toEqual([0, 1, 2].map((i) => root.derive(`m/44'/1'/0'/0/${i}`).toAddress()));
      const acc = await env.run('key', 'address', '--key-file', sf, '--account', '2', '--change', '1', '--from', '5', '--count', '1', '--json');
      expect(acc.json.addresses[0].address).toBe(root.derive("m/44'/1'/2'/1/5").toAddress());
      expect(acc.json.addresses[0].path).toBe("m/44'/1'/2'/1/5");
      const ct = await env.run('key', 'address', '--key-file', sf, '--coin-type', '3', '--count', '1', '--json');
      expect(ct.json.addresses[0].address).toBe(root.derive("m/44'/3'/0'/0/0").toAddress());
      const one = await env.run('key', 'address', '--key-file', sf, '--path', "m/0'/3'/7'", '--json');
      expect(one.json.addresses[0].address).toBe(root.derive("m/0'/3'/7'").toAddress());
      const main = await env.run('key', 'address', '--key-file', sf, '--network', 'mainnet', '--count', '1', '--json');
      expect(main.json.addresses[0].address).toBe(HDNode.fromMnemonic(words, { network: mainnet }).derive("m/44'/3'/0'/0/0").toAddress());

      env.vars.MY_SEED = words;
      const e = await env.run('key', 'address', '--key-env', 'MY_SEED', '--count', '1', '--json');
      expect(e.json.addresses[0].address).toBe(root.derive("m/44'/1'/0'/0/0").toAddress());

      env.answers = [key.wif];
      const p = await env.run('key', 'address', '--key-prompt', '--json');
      expect(p.json.addresses[0].address).toBe(key.address);
      expect(env.asked[0]).toContain('hidden');

      const xpub = root.derive("m/44'/1'/0'").toExtendedPublicKey();
      const x = await env.run('key', 'address', '--xpub', xpub, '--count', '2', '--json');
      expect(x.json.addresses.map((r: any) => r.address)).toEqual([0, 1].map((i) => root.derive(`m/44'/1'/0'/0/${i}`).toAddress()));
      const pk = await env.run('key', 'address', '--pubkey', key.publicKeyHex, '--json');
      expect(pk.json.addresses[0].address).toBe(key.address);
    });
  });

  it('supports BIP39 passphrases through an environment variable', async () => {
    await withEnv(async (env) => {
      const words = generateMnemonic(128);
      env.secrets.push(words, 'correct horse battery staple');
      const sf = await env.write('s.txt', words);
      env.vars.PW = 'correct horse battery staple';
      const r = await env.run('key', 'address', '--key-file', sf, '--passphrase-env', 'PW', '--count', '1', '--json');
      expect(r.json.addresses[0].address).toBe(HDNode.fromMnemonic(words, { passphrase: 'correct horse battery staple', network: testnet }).derive("m/44'/1'/0'/0/0").toAddress());
    });
  });

  it('warns about a key file that group or others can read, but still works', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      env.secrets.push(key.wif);
      const kf = await env.write('open.txt', key.wif + '\n', 0o644);
      const r = await env.run('key', 'address', '--key-file', kf, '--json');
      expect(r.code).toBe(0);
      expect(r.err).toMatch(/readable by group or others \(mode 644\)/);
      expect(r.err).toContain('chmod 600');
      expect(r.json.warnings[0]).toMatch(/readable by group or others/);
      await chmod(kf, 0o600);
      const ok = await env.run('key', 'address', '--key-file', kf);
      expect(ok.err).toBe('');
    });
  });

  it('errors never contain the key material', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      env.secrets.push(key.wif);
      // A WIF with its last character altered: invalid checksum.
      const broken = key.wif.slice(0, -1) + (key.wif.endsWith('a') ? 'b' : 'a');
      env.secrets.push(broken);
      const kf = await env.write('b.txt', broken + '\n');
      const r = await env.run('key', 'address', '--key-file', kf);
      expect(r.code).toBe(4);
      expect(r.err).not.toContain(broken);
      const mainKf = await env.write('mk.txt', makeKey(mainnet).wif + '\n');
      const w = await env.run('key', 'address', '--key-file', mainKf);
      expect(w.code).toBe(4);
      expect(w.err).toMatch(/different network/);
      expect((await env.run('key', 'address')).code).toBe(2);
      expect((await env.run('key', 'address', '--key-file', kf, '--key-env', 'X')).code).toBe(2);
      expect((await env.run('key', 'address', '--key-file', env.p('nope.txt'))).code).toBe(4);
      expect((await env.run('key', 'address', '--key-env', 'UNSET_VAR')).code).toBe(2);
    });
  });
});

describe('secrets on the command line are refused', () => {
  it('rejects flags that carry secrets and values that look like them, without echoing', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      const words = generateMnemonic(256);
      const root = HDNode.fromMnemonic(words, { network: testnet });
      const xprv = root.toExtendedPrivateKey();
      env.secrets.push(key.wif, key.privateKeyHex, words, xprv);
      const cases: string[][] = [
        ['message', 'sign', '--wif', key.wif, '--message', 'hi'],
        ['message', 'sign', `--wif=${key.wif}`, '--message', 'hi'],
        ['message', 'sign', '--message', key.wif],
        ['key', 'address', key.wif],
        ['key', 'address', '--seed', words],
        ['key', 'address', '--mnemonic', words],
        ['key', 'address', '--passphrase', 'hunter22'],
        ['sweep', '--to', 'x', '--private-key', 'abc'],
        ['sweep', '--rpc-password', 'hunter22'],
        ['key', 'address', ...words.split(' ')], // unquoted words
        ['message', 'sign', '--message', words],
        ['key', 'address', '--xpub', xprv],
        ['decode', xprv],
      ];
      for (const argv of cases) {
        const r = await env.run(...argv);
        expect(r.code, argv.join(' ').slice(0, 40)).toBe(3);
        expect(r.err).toContain('Secrets on the command line');
        expect(r.err).toContain('--key-file');
        expect(r.out).toBe('');
      }
      const j = await env.run('key', 'address', key.wif, '--json');
      expect(j.json.error.code).toBe('SECRET_ON_ARGV');
    });
  });

  it('does not mistake public data (txids, addresses, public keys, xpubs) for secrets', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      const r = await env.run('address', 'check', key.address);
      expect(r.code).toBe(0);
      const x = await env.run('key', 'address', '--pubkey', key.publicKeyHex);
      expect(x.code).toBe(0);
      const t = await env.run('decode', 'ab'.repeat(32));
      expect(t.code).toBe(4); // not a secret, just not a transaction
    });
  });
});

describe('address check', () => {
  it('reports type and network, exit 1 when invalid', async () => {
    await withEnv(async (env) => {
      const t = makeKey();
      const m = makeKey(mainnet);
      const ok = await env.run('address', 'check', t.address, '--json');
      expect(ok.code).toBe(0);
      expect(ok.json).toMatchObject({ valid: true, type: 'p2pkh', networks: ['testnet'] });
      expect((await env.run('address', 'check', m.address, '--json')).json.networks).toEqual(['mainnet']);
      expect((await env.run('address', 'check', m.address, '--network', 'testnet')).code).toBe(1);
      expect((await env.run('address', 'check', m.address, '--network', 'mainnet')).code).toBe(0);
      const bad = await env.run('address', 'check', t.address.slice(0, -1) + (t.address.endsWith('z') ? 'y' : 'z'), '--json');
      expect(bad.code).toBe(1);
      expect(bad.json.valid).toBe(false);
      expect((await env.run('address', 'check')).code).toBe(2);
      expect((await env.run('address', 'check', t.address, '--network', 'moon')).code).toBe(2);
    });
  });
});

describe('message sign / verify (Core signmessage compatible)', () => {
  it('signs, verifies with core, and fails on a changed message or address', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      const kf = await env.keyFile('k.txt', key);
      const s = await env.run('message', 'sign', '--key-file', kf, '--message', 'Sign in with Doge: nonce 8f3a1c', '--json');
      expect(s.code).toBe(0);
      expect(s.json.signature).toBe(signMessage('Sign in with Doge: nonce 8f3a1c', key.wif));
      expect(verifyMessage('Sign in with Doge: nonce 8f3a1c', key.address, s.json.signature)).toBe(true);
      const v = await env.run('message', 'verify', '--address', key.address, '--signature', s.json.signature, '--message', 'Sign in with Doge: nonce 8f3a1c', '--json');
      expect(v.code).toBe(0);
      expect(v.json.valid).toBe(true);
      const bad = await env.run('message', 'verify', '--address', key.address, '--signature', s.json.signature, '--message', 'another', '--json');
      expect(bad.code).toBe(1);
      expect(bad.json.valid).toBe(false);
      const other = makeKey();
      expect((await env.run('message', 'verify', '--address', other.address, '--signature', s.json.signature, '--message', 'Sign in with Doge: nonce 8f3a1c')).code).toBe(1);
      expect((await env.run('message', 'verify', '--address', key.address, '--signature', 'AAAA', '--message', 'x')).code).toBe(1);
      expect((await env.run('message', 'verify', '--address', key.address, '--network', 'mainnet', '--signature', s.json.signature, '--message', 'Sign in with Doge: nonce 8f3a1c')).code).toBe(1);
    });
  });

  it('reads the message from a file or stdin, and signs with an HD key', async () => {
    await withEnv(async (env) => {
      const words = generateMnemonic(256);
      env.secrets.push(words);
      const sf = await env.write('s.txt', words);
      await env.write('m.txt', 'line one\nline two\n');
      const root = HDNode.fromMnemonic(words, { network: testnet });
      const a = await env.run('message', 'sign', '--key-file', sf, '--message-file', env.p('m.txt'), '--index', '2', '--json');
      const addr = root.derive("m/44'/1'/0'/0/2").toAddress();
      expect(a.json.address).toBe(addr);
      expect(verifyMessage('line one\nline two\n', addr, a.json.signature)).toBe(true);
      env.stdin = 'from stdin';
      const b = await env.run('message', 'sign', '--key-file', sf, '--json');
      expect(verifyMessage('from stdin', b.json.address, b.json.signature)).toBe(true);
      env.stdin = '';
      expect((await env.run('message', 'sign', '--key-file', sf)).code).toBe(2);
      expect((await env.run('message', 'sign', '--key-file', sf, '--message', 'a', '--message-file', env.p('m.txt'))).code).toBe(2);
    });
  });

  it('refuses a key file with several keys', async () => {
    await withEnv(async (env) => {
      const a = makeKey();
      const b = makeKey();
      env.secrets.push(a.wif, b.wif);
      const kf = await env.write('two.txt', `${a.wif}\n${b.wif}\n`);
      expect((await env.run('message', 'sign', '--key-file', kf, '--message', 'x')).code).toBe(2);
    });
  });
});

void Env;
void hex;
