import {
  TransactionBuilder, addPsbtRecords, addressToScript, createPsbt, getTxid, psbtFromBuiltTransaction, decodePsbt, decodeTransaction, encodeTransactionHex, mainnet, parseTxFile, psbtToBase64, psbtToHex,
  signInputs, testnet, txFileToPsbt, verifyTransaction,
} from '@dogejs/core';
import { describe, expect, it } from 'vitest';
import { BACKEND, DOGE, Env, makeKey, withEnv } from './helpers.js';

async function p2pkhSetup(env: Env) {
  const key = makeKey();
  const dest = makeKey();
  const keyFile = await env.keyFile('key.txt', key);
  env.chain.fund(key.address, 100n * DOGE);
  const b = await env.run('build', '--from', key.address, '--to', `${dest.address}:25`, ...BACKEND, '--out', env.p('u.json'), '--psbt', env.p('u.psbt.txt'), '--json');
  expect(b.code, b.out + b.err).toBe(0);
  return { key, dest, keyFile, build: b };
}

async function multisigSetup(env: Env) {
  const keys = [makeKey(), makeKey(), makeKey()];
  const files: string[] = [];
  for (const [i, k] of keys.entries()) files.push(await env.keyFile(`k${i}.txt`, k));
  const create = await env.run('multisig', 'create', '--m', '2', ...keys.flatMap((k) => ['--pubkey', k.publicKeyHex]), '--out', env.p('ms.json'), '--json');
  expect(create.code, create.err).toBe(0);
  env.chain.fund(create.json.address, 80n * DOGE);
  const dest = makeKey();
  const b = await env.run('build', '--from', create.json.address, '--descriptor', env.p('ms.json'), '--to', `${dest.address}:20`, ...BACKEND, '--out', env.p('u.json'), '--json');
  expect(b.code, b.out + b.err).toBe(0);
  return { keys, files, dest };
}

describe('psbt: --psbt output and the full P2PKH round trip', () => {
  it('build --psbt writes the same transaction as a PSBT; sign/finalize/extract give the same bytes as "dogejs sign"', async () => {
    await withEnv(async (env) => {
      const { keyFile, build } = await p2pkhSetup(env);
      expect(build.json.psbt).toBe(env.p('u.psbt.txt'));
      const file = parseTxFile(await env.read('u.json'));
      const text = await env.read('u.psbt.txt');
      expect(text.trim()).toBe(psbtToBase64(txFileToPsbt(file)));

      const ins = await env.run('psbt', 'inspect', env.p('u.psbt.txt'), '--json');
      expect(ins.code, ins.err).toBe(0);
      expect(ins.json.network).toBe('testnet');
      expect(ins.json.fee).toBe(file.fee.toString());
      expect(ins.json.feeVerified).toBe(true);
      expect(ins.json.inputs[0].utxo).toBe('verified');

      const s = await env.run('psbt', 'sign', env.p('u.psbt.txt'), '--key-file', keyFile, '--out', env.p('s.psbt.txt'), '--json');
      expect(s.code, s.out + s.err).toBe(0);
      expect(s.json.signed.length).toBe(1);
      expect(s.json.readyToFinalize).toBe(true);
      const f = await env.run('psbt', 'finalize', env.p('s.psbt.txt'), '--out', env.p('f.psbt.txt'), '--json');
      expect(f.code, f.out + f.err).toBe(0);
      expect(f.json.complete).toBe(true);
      const x = await env.run('psbt', 'extract', env.p('f.psbt.txt'), '--json');
      expect(x.code, x.out + x.err).toBe(0);

      // byte-identical to the classic path
      const classic = await env.run('sign', env.p('u.json'), '--key-file', keyFile, '--out', env.p('signed.json'), '--psbt', env.p('signed.psbt.txt'), '--json');
      expect(classic.code, classic.err).toBe(0);
      const signedFile = parseTxFile(await env.read('signed.json'));
      expect(x.json.hex).toBe(encodeTransactionHex(signedFile.tx));
      expect(verifyTransaction(decodeTransaction(x.json.hex), signedFile.inputs).valid).toBe(true);
      // sign --psbt wrote the signed file as a PSBT too (partial signatures, not finalized)
      expect(decodePsbt(await env.read('signed.psbt.txt')).inputs[0]?.partialSigs.length).toBe(1);

      // a finalized PSBT converts to a signed transaction file, ready for broadcast
      const c = await env.run('psbt', 'convert', env.p('f.psbt.txt'), '--out', env.p('from-psbt.json'), '--json');
      expect(c.code, c.err).toBe(0);
      expect(c.json.state).toBe('signed');
      const dry = await env.run('broadcast', env.p('from-psbt.json'), ...BACKEND, '--json');
      expect(dry.code, dry.err).toBe(0);
      expect(env.chain.posts).toBe(0);
      // extract to a file prints nothing else on stdout in plain mode
      const xf = await env.run('psbt', 'extract', env.p('f.psbt.txt'), '--out', env.p('tx.hex'));
      expect(xf.code, xf.err).toBe(0);
      expect((await env.read('tx.hex')).trim()).toBe(x.json.hex);
    });
  });

  it('create and convert round trip losslessly, and accept hex', async () => {
    await withEnv(async (env) => {
      await p2pkhSetup(env);
      const c1 = await env.run('psbt', 'create', env.p('u.json'), '--hex', '--out', env.p('u.psbt.hex'), '--json');
      expect(c1.code, c1.err).toBe(0);
      expect(await env.read('u.psbt.hex')).toMatch(/^70736274ff[0-9a-f]+\n$/);
      const c2 = await env.run('psbt', 'convert', env.p('u.psbt.hex'), '--out', env.p('back.json'), '--json');
      expect(c2.code, c2.err).toBe(0);
      expect(c2.json.dropped).toEqual([]);
      expect(await env.read('back.json')).toBe(await env.read('u.json'));
      // convert in the other direction
      const c3 = await env.run('psbt', 'convert', env.p('u.json'), '--out', env.p('again.psbt.txt'), '--json');
      expect(c3.code, c3.err).toBe(0);
      expect((await env.read('again.psbt.txt')).trim()).toBe(psbtToBase64(decodePsbt(await env.read('u.psbt.hex'))));
    });
  });
});

describe('psbt: multisig with two cosigners and combine', () => {
  it('two cosigners sign copies, combine, finalize, extract: same as the classic multisig path', async () => {
    await withEnv(async (env) => {
      const { files } = await multisigSetup(env);
      const cr = await env.run('psbt', 'create', env.p('u.json'), '--descriptor', env.p('ms.json'), '--out', env.p('u.psbt.txt'), '--json');
      expect(cr.code, cr.err).toBe(0);
      const a = await env.run('psbt', 'sign', env.p('u.psbt.txt'), '--key-file', files[0] as string, '--out', env.p('a.psbt.txt'), '--json');
      expect(a.code, a.err).toBe(0);
      expect(a.json.readyToFinalize).toBe(false);
      const b = await env.run('psbt', 'sign', env.p('u.psbt.txt'), '--key-file', files[2] as string, '--out', env.p('b.psbt.txt'), '--json');
      expect(b.code, b.err).toBe(0);
      const early = await env.run('psbt', 'finalize', env.p('a.psbt.txt'), '--out', env.p('early.psbt.txt'), '--json');
      expect(early.code).toBe(6);
      expect(early.json.complete).toBe(false);
      const c = await env.run('psbt', 'combine', env.p('a.psbt.txt'), env.p('b.psbt.txt'), '--out', env.p('c.psbt.txt'), '--json');
      expect(c.code, c.err).toBe(0);
      const f = await env.run('psbt', 'finalize', env.p('c.psbt.txt'), '--out', env.p('f.psbt.txt'), '--json');
      expect(f.code, f.err).toBe(0);
      const x = await env.run('psbt', 'extract', env.p('f.psbt.txt'), '--json');
      expect(x.code, x.err).toBe(0);
      const file = parseTxFile(await env.read('u.json'));
      const classic = signInputs(signInputs(file.tx, file.inputs, [(await env.read('k0.txt')).trim()]), file.inputs, [(await env.read('k2.txt')).trim()]);
      expect(x.json.hex).toBe(encodeTransactionHex(classic));
      // the classic multisig commands write PSBT copies too
      const ms = await env.run('multisig', 'sign', env.p('u.json'), '--key-file', files[1] as string, '--out', env.p('m1.json'), '--psbt', env.p('m1.psbt.txt'), '--json');
      expect(ms.code, ms.err).toBe(0);
      expect(decodePsbt(await env.read('m1.psbt.txt')).inputs[0]?.partialSigs.length).toBe(1);
    });
  });
});

describe('psbt: safety rules', () => {
  it('refuses to sign without previous transactions, and before reading any key', async () => {
    await withEnv(async (env) => {
      const { keyFile } = await p2pkhSetup(env);
      const file = parseTxFile(await env.read('u.json'));
      await env.write('bare.psbt.txt', psbtToBase64(createPsbt(file.unsignedTx)) + '\n');
      const r = await env.run('psbt', 'sign', env.p('bare.psbt.txt'), '--network', 'testnet', '--key-file', keyFile, '--out', env.p('x.txt'), '--json');
      expect(r.code).toBe(3);
      expect(r.json.error.code).toBe('UTXO_UNVERIFIED');
      expect(await env.exists('x.txt')).toBe(false);
      const ins = await env.run('psbt', 'inspect', env.p('bare.psbt.txt'), '--json');
      expect(ins.code).toBe(0);
      expect(ins.json.fee).toBeNull();
      expect(ins.json.warnings.join(' ')).toMatch(/no previous transaction/);
    });
  });

  it('needs the network when the PSBT does not state it, and refuses a contradiction', async () => {
    await withEnv(async (env) => {
      const { keyFile } = await p2pkhSetup(env);
      const file = parseTxFile(await env.read('u.json'));
      let p = createPsbt(file.unsignedTx);
      const plain = txFileToPsbt(file);
      // a PSBT from another wallet: previous transaction but no "dogejs" records
      p = addPsbtRecords(p, [{ scope: 'input', index: 0, key: Uint8Array.of(0), value: plain.inputs[0]?.previousTxBytes as Uint8Array }]);
      await env.write('foreign.psbt.txt', psbtToBase64(p) + '\n');
      const noNet = await env.run('psbt', 'sign', env.p('foreign.psbt.txt'), '--key-file', keyFile, '--out', env.p('x.txt'));
      expect(noNet.code).toBe(2);
      const ok = await env.run('psbt', 'sign', env.p('foreign.psbt.txt'), '--network', 'testnet', '--key-file', keyFile, '--out', env.p('ok.txt'), '--json');
      expect(ok.code, ok.err).toBe(0);
      const wrong = await env.run('psbt', 'sign', env.p('u.psbt.txt'), '--network', 'mainnet', '--key-file', keyFile, '--out', env.p('y.txt'), '--json');
      expect(wrong.code).toBe(3);
      expect(wrong.json.error.code).toBe('WRONG_NETWORK');
    });
  });

  it('mainnet needs the typed confirmation', async () => {
    await withEnv(async (env) => {
      const key = makeKey(mainnet);
      const keyFile = await env.keyFile('key.txt', key);
      const prev = { version: 1, inputs: [{ txid: 'ab'.repeat(32), vout: 0, scriptSig: Uint8Array.of(0x51), sequence: 0xffffffff }], outputs: [{ value: 50n * DOGE, script: addressToScript(key.address, mainnet) }], locktime: 0 };
      const built = new TransactionBuilder({ network: mainnet, requirePrevTx: true })
        .addUtxo({ txid: getTxid(prev), vout: 0, value: 50n * DOGE, script: addressToScript(key.address, mainnet), prevTxHex: encodeTransactionHex(prev) })
        .addOutput(makeKey(mainnet).address, 10n * DOGE)
        .setChangeAddress(key.address)
        .build();
      await env.write('main.psbt.txt', psbtToBase64(psbtFromBuiltTransaction(built, { network: mainnet })) + '\n');
      const r = await env.run('psbt', 'sign', env.p('main.psbt.txt'), '--key-file', keyFile, '--out', env.p('x.txt'), '--json');
      expect(r.code).toBe(3);
      expect(r.json.error.code).toBe('MAINNET_NOT_CONFIRMED');
      expect(await env.exists('x.txt')).toBe(false);
      const y = await env.run('psbt', 'sign', env.p('main.psbt.txt'), '--key-file', keyFile, '--yes-mainnet', '--out', env.p('y.txt'), '--json');
      expect(y.code, y.err).toBe(0);
    });
  });

  it('the fee guard runs on PSBTs: an inflated fee is refused before any key is read', async () => {
    await withEnv(async (env) => {
      const key = makeKey();
      const keyFile = await env.keyFile('key.txt', key);
      env.chain.fund(key.address, 1000n * DOGE);
      // no change: 1000 DOGE in, 1 DOGE out, the rest is fee
      const b = await env.run('build', '--from', key.address, '--to', `${makeKey().address}:999`, ...BACKEND, '--out', env.p('u.json'), '--json');
      expect(b.code, b.err).toBe(0);
      const file = parseTxFile(await env.read('u.json'));
      const tx = { ...file.unsignedTx, outputs: [{ ...(file.unsignedTx.outputs[0] as { value: bigint; script: Uint8Array }), value: 1n * DOGE }] };
      const p = txFileToPsbt(parseTxFile(await env.read('u.json')));
      const forged = addPsbtRecords(createPsbt(tx), [
        { scope: 'input', index: 0, key: Uint8Array.of(0), value: p.inputs[0]?.previousTxBytes as Uint8Array },
      ]);
      await env.write('forged.psbt.txt', psbtToBase64(forged) + '\n');
      const r = await env.run('psbt', 'sign', env.p('forged.psbt.txt'), '--network', 'testnet', '--key-file', keyFile, '--out', env.p('x.txt'), '--json');
      expect(r.code).toBe(3);
      expect(r.json.error.code).toMatch(/FEE/);
    });
  });

  it('rejects SegWit PSBTs, binary PSBTs and garbage with clear codes', async () => {
    await withEnv(async (env) => {
      await p2pkhSetup(env);
      const p = decodePsbt(await env.read('u.psbt.txt'));
      const w = addPsbtRecords(p, [{ scope: 'input', index: 0, key: Uint8Array.of(1), value: new Uint8Array([...new Uint8Array(8), 1, 0x51]) }], { allowWitness: true });
      await env.write('w.txt', psbtToHex(w) + '\n');
      const r = await env.run('psbt', 'inspect', env.p('w.txt'), '--json');
      expect(r.code).toBe(4);
      expect(r.json.error.code).toBe('PSBT_WITNESS');
      await env.write('bin.psbt', 'psbtÿ\u0001\u0000');
      const bin = await env.run('psbt', 'inspect', env.p('bin.psbt'), '--json');
      expect(bin.code).toBe(4);
      expect(bin.json.error.code).toBe('PSBT_BINARY');
      await env.write('junk.txt', 'hello');
      const junk = await env.run('psbt', 'inspect', env.p('junk.txt'), '--json');
      expect(junk.code).toBe(4);
      expect(junk.json.error.code).toBe('PSBT_FORMAT');
      // combine refuses different transactions
      const other = createPsbt({ ...p.tx, locktime: 7 });
      await env.write('other.txt', psbtToBase64(other) + '\n');
      const c = await env.run('psbt', 'combine', env.p('u.psbt.txt'), env.p('other.txt'), '--out', env.p('c.txt'), '--json');
      expect(c.code).toBe(4);
      expect(c.json.error.code).toBe('PSBT_MISMATCH');
      // existing files are never overwritten without --force
      const again = await env.run('psbt', 'create', env.p('u.json'), '--out', env.p('u.psbt.txt'));
      expect(again.code).toBe(3);
      void testnet;
    });
  });
});
