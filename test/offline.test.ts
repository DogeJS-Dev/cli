import { readFile } from 'node:fs/promises';
import { decodeTransaction, getTxid, mainnet, parseTxFile as coreParse, verifyTransaction, testnet, addressToScript, encodeTransactionHex, encodeWif, generatePrivateKey, p2pkhAddress, getPublicKey } from '@dogejs/core';
import { describe, expect, it } from 'vitest';
import { BACKEND, DOGE, Env, hex, makeKey, withEnv } from './helpers.js';

async function setup(env: Env, value = 100n * DOGE) {
  const key = makeKey();
  const dest = makeKey();
  const keyFile = await env.keyFile('key.txt', key);
  env.chain.fund(key.address, value);
  return { key, dest, keyFile };
}

describe('offline workflow: build -> sign -> broadcast', () => {
  it('round trips and the signature verifies with core', async () => {
    await withEnv(async (env) => {
      const { key, dest, keyFile } = await setup(env);
      const b = await env.run('build', '--from', key.address, '--to', `${dest.address}:25.5`, ...BACKEND, '--out', env.p('unsigned.json'), '--json');
      expect(b.code, b.out + b.err).toBe(0);
      expect(b.json.state).toBe('unsigned');
      expect(b.json.totalSentKoinu).toBe('2550000000');
      expect(b.json.changeAddress).toBe(key.address);
      const unsigned = await env.readJson('unsigned.json');
      expect(unsigned.format).toBe('dogejs-tx');
      expect(unsigned.version).toBe(2);
      expect(unsigned.state).toBe('unsigned');
      expect(unsigned.checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(unsigned.inputs[0].prevTx).toMatch(/^[0-9a-f]+$/);

      const s = await env.run('sign', env.p('unsigned.json'), '--key-file', keyFile, '--out', env.p('signed.json'), '--json');
      expect(s.code, s.out + s.err).toBe(0);
      expect(s.json.state).toBe('signed');
      const signedFile = coreParse(await env.read('signed.json'));
      const tx = signedFile.tx;
      expect(verifyTransaction(tx, signedFile.inputs).valid).toBe(true);
      expect(s.json.txid).toBe(getTxid(tx));
      // The unsigned file was not modified.
      expect((await env.readJson('unsigned.json')).state).toBe('unsigned');

      // Dry run first: nothing is sent.
      const dry = await env.run('broadcast', env.p('signed.json'), ...BACKEND, '--json');
      expect(dry.code).toBe(0);
      expect(dry.json.broadcast).toBe(false);
      expect(env.chain.posts).toBe(0);

      const sent = await env.run('broadcast', env.p('signed.json'), '--broadcast', ...BACKEND, '--json');
      expect(sent.code, sent.out + sent.err).toBe(0);
      expect(sent.json.txid).toBe(getTxid(tx));
      expect(env.chain.accepted).toEqual([getTxid(tx)]);
      expect(env.chain.paidTo(dest.address)).toBe(2550000000n);

      // Sending the same file again is idempotent, not a second payment.
      const again = await env.run('broadcast', env.p('signed.json'), '--broadcast', ...BACKEND, '--json');
      expect(again.code, again.out + again.err).toBe(0);
      expect(again.json.result).toBe('already-known');
      expect(env.chain.paidTo(dest.address)).toBe(2550000000n);
    });
  });

  it('build prints a plain summary and never sends or signs', async () => {
    await withEnv(async (env) => {
      const { key, dest } = await setup(env);
      const b = await env.run('build', '--from', key.address, '--to', `${dest.address}:10`, ...BACKEND, '--out', env.p('u.json'));
      expect(b.code).toBe(0);
      expect(b.out).toMatch(/Total sent:\s+10\.00 DOGE in 1 output/);
      expect(b.out).toMatch(/Fee:\s+0\.00\d+ DOGE/);
      expect(b.out).toMatch(/Paid by:\s+You pay it/);
      expect(b.out).toMatch(/^\+- Unsigned transaction /m); // boxed, plain ASCII when piped
      expect(b.out).not.toContain('\u001b'); // no colour codes when piped
      expect(b.out).toContain(`Change:`);
      expect(b.out).toContain(key.address);
      expect(env.chain.posts).toBe(0);
    });
  });

  it('refuses to overwrite an output file without --force', async () => {
    await withEnv(async (env) => {
      const { key, dest } = await setup(env);
      await env.write('u.json', 'precious');
      const r = await env.run('build', '--from', key.address, '--to', `${dest.address}:10`, ...BACKEND, '--out', env.p('u.json'));
      expect(r.code).toBe(3);
      expect(r.err).toContain('--force');
      expect(await env.read('u.json')).toBe('precious');
      const f = await env.run('build', '--from', key.address, '--to', `${dest.address}:10`, ...BACKEND, '--out', env.p('u.json'), '--force');
      expect(f.code).toBe(0);
      expect((await env.readJson('u.json')).format).toBe('dogejs-tx');
    });
  });

  it('detects an edited transaction file by its checksum', async () => {
    await withEnv(async (env) => {
      const { key, dest, keyFile } = await setup(env);
      await env.run('build', '--from', key.address, '--to', `${dest.address}:10`, ...BACKEND, '--out', env.p('u.json'));
      const raw = await env.read('u.json');
      // Redirect the payment: swap the destination output script for an attacker's.
      const evil = makeKey();
      const j = JSON.parse(raw);
      j.summary.outputs[0].address = evil.address;
      await env.write('edited.json', JSON.stringify(j));
      const s = await env.run('sign', env.p('edited.json'), '--key-file', keyFile, '--out', env.p('x.json'));
      expect(s.code).toBe(4);
      expect(s.err).toMatch(/checksum does not match/);
      expect(await env.exists('x.json')).toBe(false);
      // Whitespace-only reformatting is fine (the checksum is over the content).
      await env.write('pretty.json', JSON.stringify(JSON.parse(raw), null, 4));
      expect((await env.run('decode', env.p('pretty.json'))).code).toBe(0);
      // Truncation, wrong format and unknown fields are rejected strictly.
      await env.write('trunc.json', raw.slice(0, 200));
      expect((await env.run('decode', env.p('trunc.json'))).code).toBe(4);
      const extra = JSON.parse(raw);
      extra.surprise = 1;
      await env.write('extra.json', JSON.stringify(extra));
      expect((await env.run('decode', env.p('extra.json'))).code).toBe(4);
    });
  });

  it('rejects an edit even when the attacker recomputes nothing but the tx hex', async () => {
    await withEnv(async (env) => {
      const { key, dest } = await setup(env);
      await env.run('build', '--from', key.address, '--to', `${dest.address}:10`, ...BACKEND, '--out', env.p('u.json'));
      const j = await env.readJson('u.json');
      j.unsignedTx = j.unsignedTx.replace(/..$/, '01');
      await env.write('e.json', JSON.stringify(j));
      const r = await env.run('decode', env.p('e.json'));
      expect(r.code).toBe(4);
    });
  });

  it('refuses mainnet without confirmation, and accepts the typed phrase or --yes-mainnet', async () => {
    await withEnv(async (env) => {
      const key = makeKey(mainnet);
      const dest = makeKey(mainnet);
      env.chain.fund(key.address, 50n * DOGE);
      const args = ['build', '--network', 'mainnet', '--from', key.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('m.json')];
      const none = await env.run(...args);
      expect(none.code).toBe(3);
      expect(none.err).toMatch(/Mainnet was not confirmed/);
      expect(await env.exists('m.json')).toBe(false);
      expect(env.asked.length).toBe(1);
      expect(env.asked[0]).toContain('not audited');
      env.answers = ['yes'];
      expect((await env.run(...args)).code).toBe(3);
      env.answers = ['send on mainnet'];
      const ok = await env.run(...args);
      expect(ok.code, ok.err).toBe(0);
      expect(ok.out).toContain('Network:       mainnet');
      expect((await env.readJson('m.json')).network).toBe('mainnet');
      const viaFlag = await env.run(...args, '--yes-mainnet', '--force');
      expect(viaFlag.code, viaFlag.err).toBe(0);
      expect(env.asked.length).toBe(3);
    }, { network: mainnet });
  });

  it('mainnet signing and broadcasting need the typed confirmation too', async () => {
    await withEnv(async (env) => {
      const key = makeKey(mainnet);
      const dest = makeKey(mainnet);
      const kf = await env.keyFile('k.txt', key);
      env.chain.fund(key.address, 50n * DOGE);
      expect((await env.run('build', '--network', 'mainnet', '--from', key.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'), '--yes-mainnet')).code).toBe(0);
      const signArgs = ['sign', env.p('u.json'), '--key-file', kf, '--out', env.p('s.json')];
      const no = await env.run(...signArgs);
      expect(no.code).toBe(3);
      expect(no.out).toMatch(/Network:\s+mainnet/);
      expect(await env.exists('s.json')).toBe(false);
      env.answers = ['send on mainnet'];
      expect((await env.run(...signArgs)).code).toBe(0);
      const bArgs = ['broadcast', env.p('s.json'), '--broadcast', ...BACKEND];
      expect((await env.run(...bArgs)).code).toBe(3);
      expect(env.chain.posts).toBe(0);
      env.answers = ['send on mainnet'];
      expect((await env.run(...bArgs)).code).toBe(0);
      expect(env.chain.posts).toBe(1);
      // a dry run needs no confirmation: it sends nothing
      expect((await env.run('broadcast', env.p('s.json'), ...BACKEND)).code).toBe(0);
    }, { network: mainnet });
  });

  it('rejects files with an unknown version or format', async () => {
    await withEnv(async (env) => {
      const { key, dest } = await setup(env);
      await env.run('build', '--from', key.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'));
      const j = await env.readJson('u.json');
      await env.write('v9.json', JSON.stringify({ ...j, version: 9 }));
      const v = await env.run('decode', env.p('v9.json'));
      expect(v.code).toBe(4);
      expect(v.err).toMatch(/version/i);
      await env.write('f.json', JSON.stringify({ ...j, format: 'something' }));
      expect((await env.run('decode', env.p('f.json'))).code).toBe(4);
      await env.write('arr.json', '[]');
      expect((await env.run('decode', env.p('arr.json'))).code).toBe(4);
    });
  });

  it('is testnet by default and refuses addresses of the wrong network', async () => {
    await withEnv(async (env) => {
      const { key } = await setup(env);
      const main = makeKey(mainnet);
      const r = await env.run('build', '--from', key.address, '--to', `${main.address}:5`, ...BACKEND, '--out', env.p('u.json'));
      expect(r.code).toBe(3);
      expect(r.err).toMatch(/not a testnet address/);
      const r2 = await env.run('build', '--from', main.address, '--to', `${key.address}:5`, ...BACKEND, '--out', env.p('u.json'));
      expect(r2.code).toBe(3);
      expect(await env.exists('u.json')).toBe(false);
    });
  });

  it('refuses dust outputs and fee rates above the guard (core guards unchanged)', async () => {
    await withEnv(async (env) => {
      const { key, dest } = await setup(env);
      const dust = await env.run('build', '--from', key.address, '--to', `${dest.address}:0.001`, ...BACKEND, '--out', env.p('d.json'), '--json');
      expect(dust.code).toBe(3);
      expect(dust.json.error.code).toBe('DUST_OUTPUT');
      const high = await env.run('build', '--from', key.address, '--to', `${dest.address}:5`, '--fee-rate', '20', ...BACKEND, '--out', env.p('h.json'), '--json');
      expect(high.code).toBe(3);
      expect(high.json.error.code).toBe('FEE_TOO_HIGH');
      const low = await env.run('build', '--from', key.address, '--to', `${dest.address}:5`, '--fee-rate', '0.0001', ...BACKEND, '--out', env.p('l.json'), '--json');
      expect(low.code).toBe(3);
      expect(low.json.error.code).toBe('FEE_TOO_LOW');
      const toomuch = await env.run('build', '--from', key.address, '--to', `${dest.address}:500`, ...BACKEND, '--out', env.p('t.json'), '--json');
      expect(toomuch.code).toBe(3);
      expect(toomuch.json.error.code).toBe('INSUFFICIENT_FUNDS');
    });
  });

  it('a lying backend cannot hide extra fee: the previous transaction is checked (requirePrevTx)', async () => {
    await withEnv(async (env) => {
      const { key, dest } = await setup(env, 100n * DOGE);
      const real = env.chain.fetch;
      // The indexer reports 30 DOGE for an output that really holds 100 DOGE (the difference would silently become fee).
      env.rawFetch = async (url, init) => {
        const r = await real(url, init);
        if (new URL(url).pathname.endsWith('/utxo')) {
          const list = (await r.json()) as any[];
          return new Response(JSON.stringify(list.map((u) => ({ ...u, value: 30 * 1e8 }))), { status: 200 });
        }
        return r;
      };
      const r = await env.run('build', '--from', key.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'), '--json');
      expect(r.code).toBe(3);
      expect(r.json.error.code).toBe('UTXO_MISMATCH');
      expect(await env.exists('u.json')).toBe(false);
    });
  });

  it('a backend serving a different previous transaction is rejected by the backend client hash check', async () => {
    await withEnv(async (env) => {
      const { key, dest } = await setup(env);
      const other = makeKey();
      const fake = env.chain.fund(other.address, 1n * DOGE);
      const real = env.chain.fetch;
      env.rawFetch = async (url, init) => {
        if (/\/tx\/[0-9a-f]{64}\/hex$/.test(new URL(url).pathname)) return new Response(env.chain.txs.get(fake.txid)!.hex, { status: 200 });
        return real(url, init);
      };
      const r = await env.run('build', '--from', key.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'));
      expect(r.code).not.toBe(0);
      expect(await env.exists('u.json')).toBe(false);
    });
  });

  it('skips unconfirmed outputs unless asked', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      const dest = makeKey();
      env.chain.fund(key.address, 50n * DOGE, { confirmed: false });
      const r = await env.run('build', '--from', key.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'));
      expect(r.code).toBe(3);
      expect(r.err).toMatch(/allow-unconfirmed/);
      const ok = await env.run('build', '--from', key.address, '--to', `${dest.address}:5`, ...BACKEND, '--allow-unconfirmed', '--out', env.p('u.json'));
      expect(ok.code).toBe(0);
    });
  });

  it('sign refuses a file for which it has no key, and a wrong network key file', async () => {
    await withEnv(async (env) => {
      const { key, dest } = await setup(env);
      await env.run('build', '--from', key.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'));
      const stranger = await env.keyFile('stranger.txt', makeKey());
      const r = await env.run('sign', env.p('u.json'), '--key-file', stranger, '--out', env.p('s.json'));
      expect(r.code).toBe(3);
      expect(await env.exists('s.json')).toBe(false);
      const mainKey = makeKey(mainnet);
      const mf = await env.keyFile('main.txt', mainKey);
      const w = await env.run('sign', env.p('u.json'), '--key-file', mf, '--out', env.p('s.json'));
      expect(w.code).toBe(4);
      expect(w.err).toMatch(/different network/);
    });
  });

  it('sign refuses a transaction whose fee is absurd, even in a well-formed file', async () => {
    await withEnv(async (env) => {
      const { key, dest, keyFile } = await setup(env, 1000n * DOGE);
      await env.run('build', '--from', key.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'));
      // Forge a file that burns 200 DOGE as fee: shrink the change output and recompute everything consistently.
      const { createTxFile, serializeTxFile } = await import('../src/txfile.js');
      const loaded = coreParse(await env.read('u.json'));
      const tx = { ...loaded.tx, outputs: loaded.tx.outputs.map((o: any, i: number) => (i === 1 ? { ...o, value: o.value - 200n * DOGE } : o)) };
      const forged = createTxFile({ network: testnet, tx, prevouts: loaded.inputs, changeIndex: 1, feeRate: null, created: new Date().toISOString() });
      await env.write('forged.json', serializeTxFile(forged));
      const r = await env.run('sign', env.p('forged.json'), '--key-file', keyFile, '--out', env.p('s.json'), '--json');
      expect(r.code).toBe(3);
      expect(r.json.error.code).toBe('FEE_TOO_HIGH');
    });
  });

  it('decode shows inputs, outputs, addresses, fee, size and standardness', async () => {
    await withEnv(async (env) => {
      const { key, dest, keyFile } = await setup(env);
      await env.run('build', '--from', key.address, '--to', `${dest.address}:25`, ...BACKEND, '--out', env.p('u.json'));
      await env.run('sign', env.p('u.json'), '--key-file', keyFile, '--out', env.p('s.json'));
      const d = await env.run('decode', env.p('s.json'));
      expect(d.code).toBe(0);
      expect(d.out).toContain(dest.address);
      expect(d.out).toMatch(/fee:\s+0\.\d+ DOGE/);
      expect(d.out).toMatch(/standard:\s+\[ok\] yes/);
      expect(d.out).toMatch(/state:\s+signed/);
      expect(d.out).toMatch(/fee check:\s+\[ok\] ok/);
      const j = await env.run('decode', env.p('s.json'), '--json');
      const signedHex = encodeTransactionHex(coreParse(await env.read('s.json')).tx);
      const signed = { tx: signedHex };
      expect(j.json.txid).toBe(getTxid(decodeTransaction(Buffer.from(signed.tx, 'hex'))));
      expect(j.json.feeCheck.ok).toBe(true);
      expect(j.json.feeKoinu).toMatch(/^\d+$/);
      expect(j.json.outputs.length).toBe(2);
      // raw hex
      const raw = await env.run('decode', signed.tx, '--json');
      expect(raw.code).toBe(0);
      expect(raw.json.feeKoinu).toBeNull();
      expect(raw.json.outputs[0].address).toBe(dest.address);
      // stdin
      env.stdin = signed.tx;
      expect((await env.run('decode', '-')).code).toBe(0);
      expect((await env.run('decode', 'zz-not-hex-at-all-zz')).code).toBe(4);
    });
  });

  it('broadcast refuses an unsigned file and a rejected transaction exits 1', async () => {
    await withEnv(async (env) => {
      const { key, dest, keyFile } = await setup(env);
      await env.run('build', '--from', key.address, '--to', `${dest.address}:25`, ...BACKEND, '--out', env.p('u.json'));
      const r = await env.run('broadcast', env.p('u.json'), '--broadcast', ...BACKEND);
      expect(r.code).toBe(3);
      expect(r.err).toMatch(/not fully signed/);
      await env.run('sign', env.p('u.json'), '--key-file', keyFile, '--out', env.p('s.json'));
      // Someone else spends the coin first.
      const sneaky = makeKey();
      const rival = await env.run('sweep', '--to', sneaky.address, '--key-file', keyFile, ...BACKEND, '--out', env.p('rival.json'), '--broadcast');
      expect(rival.code, rival.err).toBe(0);
      // The server names the spender, so nothing is even sent (getUtxo look-up before the broadcast).
      const postsBefore = env.chain.posts;
      const late = await env.run('broadcast', env.p('s.json'), '--broadcast', ...BACKEND, '--json');
      expect(late.code).toBe(3);
      expect(late.json.error.code).toBe('INPUT_SPENT');
      expect(late.json.error.message).toMatch(/already spent by transaction [0-9a-f]{64}/);
      expect(env.chain.posts).toBe(postsBefore);
      // If the server cannot tell (the look-up says nothing), the node's rejection is reported: exit 1.
      const real = env.chain.fetch;
      env.rawFetch = async (url, init) => (/\/outspend\//.test(url) ? new Response(JSON.stringify({ spent: false }), { status: 200 }) : real(url, init));
      const rejected = await env.run('broadcast', env.p('s.json'), '--broadcast', ...BACKEND, '--json');
      expect(rejected.code).toBe(1);
      expect(rejected.json.error.code).toBe('BACKEND_REJECTED');
    });
  });

  it('warns when the signed transaction is larger than estimated (uncompressed key)', async () => {
    await withEnv(async (env) => {
      const priv = generatePrivateKey();
      const pub = getPublicKey(priv, false);
      const wif = encodeWif(priv, { network: testnet, compressed: false });
      const address = p2pkhAddress(pub, testnet);
      env.secrets.push(wif);
      const kf = await env.write('u.txt', wif + '\n');
      env.chain.fund(address, 50n * DOGE);
      const dest = makeKey();
      await env.run('build', '--from', address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'));
      const s = await env.run('sign', env.p('u.json'), '--key-file', kf, '--out', env.p('s.json'));
      expect(s.code, s.err).toBe(0);
      expect(s.err).toMatch(/larger than the estimate/);
      // With the flag, the estimate is right and there is no warning.
      const b2 = await env.run('build', '--from', address, '--to', `${dest.address}:5`, '--uncompressed-keys', ...BACKEND, '--out', env.p('u2.json'));
      expect(b2.code).toBe(0);
      const s2 = await env.run('sign', env.p('u2.json'), '--key-file', kf, '--out', env.p('s2.json'));
      expect(s2.err).not.toMatch(/larger than the estimate/);
    });
  });
});

void readFile;
void addressToScript;
void hex;
