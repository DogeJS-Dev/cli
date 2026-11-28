# @dogejs/cli

> The full reference. The short overview, screenshots and status are in the [README](../README.md).

Command-line tools for Dogecoin layer 1: batch payouts, sweeping, offline signing, multisig, message
signing and payment watching. Node 20+, one standalone file, no runtime dependencies.

> **Not audited. Never broadcast to a real network.**
>
> This tool signs transactions and handles private keys. The code has had no independent security
> review. Nothing it produces (or that `@dogejs/core` produces) has ever been accepted by a real
> Dogecoin node on mainnet, testnet or regtest: the tests run against an in-memory mock of an Esplora
> indexer (plus a small local stand-in server for the smoke runs). Do not use it with funds you cannot afford to lose. Use testnet first, and expect bugs.
>
> It is not published to npm (`"private": true`). You build it from this repository.

## Install

Not published to npm; the package is marked `"private": true`. Build it from this repository:

```sh
npm install
npm run build
node dist/cli.mjs --help
```

The built `dist/cli.mjs` is one standalone file (Node.js 20 or newer) that you can copy to another machine.

## Quick example

```sh
node dist/cli.mjs address check niibb2CeA7QtfWJLmXPt4V72GEJa9Yqg3e --network testnet
# Valid P2PKH address.
# Network:  testnet
# Hash160:  9f5360ee60a9978cd8f88e44efe076654c039680
```

Every command that sends money is a dry run unless you pass the flag that says otherwise. See The safety model below.

## API overview

Commands: `key`, `address`, `message`, `balance`, `utxos`, `payout`, `sweep`, `build`, `sign`, `broadcast`, `decode`, `multisig` and `psbt`. Run `dogejs --help` for
the list and `dogejs <command> --help` for each one. The sections below are the reference.

## Build details

```sh
npm install --no-fund --no-audit
npm run build     # writes dist/cli.mjs (about 300 KB, 104 KB gzipped)
node dist/cli.mjs --help
```

`dist/cli.mjs` has a shebang and bundles `@dogejs/core` and `@dogejs/backends`, so it runs on its own,
for example copied to an offline machine that only has Node.

## The safety model

1. **Testnet by default.** `--network mainnet` must be given explicitly. For every command that builds,
   signs or sends a spend, mainnet then asks you to type `send on mainnet` after a plain summary (total
   sent, fee, fee rate, outputs, change address). Scripts pass `--yes-mainnet` instead; the summary is still
   printed. With no terminal and no flag, the command refuses.
2. **Dry run by default.** Nothing is sent unless you pass `--broadcast`. `build`, `sign`, `payout` and
   `sweep` write the (unsigned or signed) transaction to a file. `broadcast FILE` without `--broadcast`
   only re-checks the file and prints the summary.
3. **Secrets never on the command line.** Process lists and shell history leak arguments. Keys and seed
   phrases come from `--key-file PATH` (the mode is checked and a warning is printed if group or others
   can read it), `--key-env NAME` (the name of an environment variable) or `--key-prompt` (hidden input).
   Any argument that is a valid WIF, extended private key or seed phrase (also split over many words), and
   flags such as `--wif`, `--seed` or `--password`, are refused with exit 3 without echoing the value.
   Everything written to stdout and stderr passes through a redactor that replaces every secret it has
   seen. Errors never include key material. Output files are created with mode 0600 and are never
   overwritten without `--force`.
4. **Input values are authenticated.** Legacy Dogecoin signatures do not commit to the value of the coin
   being spent, so a lying indexer could make you pay a huge fee without any signature failing. Every
   command that takes UTXOs from a backend fetches the previous raw transaction of each one, and passes
   `requirePrevTx: true` to the core builder, which checks that the txid, value and script match. The
   fee guards of `@dogejs/core` (100 DOGE ceiling, 10x relative guard, fee rate limits, dust) are used as
   they are when building; no option turns them off.
   `sign`, `multisig sign`, `broadcast` and `payout --resume` run `checkTransactionFee` again on the
   finished transaction, because they may read a file made by another machine. The file's own statement of
   its fee rate is not trusted: the check compares the fee with `--fee-rate` (default 0.01 DOGE/kB) and the
   transaction size. A failure is refused with exit 3, a clear message and no key read. Hard failures (the
   inputs do not cover the outputs, an invalid transaction) cannot be overridden. The fee-level failures
   (far above what the size needs, above the absolute ceiling, or below the relay minimum) can be lifted
   with `--override-fee-guard`, a loud flag that exists so that you can accept a fee you have checked
   yourself. `decode` shows the same check but never refuses.
5. **The server is checked against the network.** Every command that reads a backend first compares the
   genesis block of the server (Esplora `/block-height/0`, Core `getblockhash 0`) with `--network`
   (`assertNetwork` of `@dogejs/backends`). A server on another network is refused with exit 3 before
   anything is read or sent. Addresses are checked too. A mainnet address on testnet (or the reverse) is
   refused, in `--to`, CSV rows, `--change`, the destination of `sweep` and `watch`.
6. **Who pays the fee is always stated.** Every summary has a `Paid by` line.
7. **Offline signing is first class.** `build` (online) writes an unsigned file, `sign` (offline) reads it
   plus a key, `broadcast` (online) sends the result. See the file format below.
8. **There is no default server.** You give `--esplora URL` (an Esplora-style indexer such as
   electrs-doge) or `--rpc URL` (your own Dogecoin Core node; credentials from `--rpc-auth-env NAME` or
   `--rpc-auth-file PATH` as `user:password`, never in the URL). Core has no address index, so `balance`,
   `utxos`, `build`, `sweep`, `payout` and `watch` need `--esplora`. With both flags, a fallback backend
   is used. Every backend is a remote party that can lie about the chain; see `@dogejs/backends`.

## Commands

Every command has `--help` and `--json` (one JSON object on stdout, errors included as
`{"ok":false,"error":{"code","message"}}`; `watch` prints one JSON object per line). Warnings go to stderr.

| Command | What it does |
| --- | --- |
| `key new [--seed-phrase]` | Random key (WIF) or 24-word seed phrase into a 0600 file. Prints the address, never the secret. |
| `key address` | Addresses and public keys from a key, seed phrase, extended key (`--key-file` etc.), `--xpub` or `--pubkey`. Options: `--account`, `--change`, `--from`, `--count`, `--path`, `--coin-type`. |
| `address check ADDR` | Checksum, type and network. Exit 1 if invalid. |
| `message sign` / `message verify` | Dogecoin Core `signmessage` / `verifymessage` compatible. |
| `balance ADDR...` / `utxos ADDR...` | From your indexer. |
| `payout --csv FILE` | Batch payouts; see below. `--subtract-fee` takes the fee out of the CSV amounts. |
| `sweep --to ADDR` | Everything from one or more keys (or an HD wallet, `--gap N`) to one address. The destination pays the fee (core sweep mode). |
| `build` / `sign` / `broadcast` | The offline workflow. `build --subtract-fee` takes the fee out of the `--to` amounts. |
| `decode HEX\|FILE\|-` | Inputs, outputs, addresses, fee and fee check (if the previous outputs are known), size, standardness, per-input signature status (for multisig: which keys signed and how many are missing). |
| `multisig create` / `sign` / `combine` | m-of-n P2SH from public keys. |
| `psbt create` / `convert` / `inspect` / `sign` / `combine` / `finalize` / `extract` | PSBT (BIP174) for other wallets and hardware-wallet tools; see below. `build`, `sign`, `multisig sign` and `multisig combine` also take `--psbt PATH` to write the result as a PSBT next to the transaction file. |
| `watch ADDR` / `watch --txid TXID` | Wait for a payment to an address (`--amount`, `--confirmations`, `--timeout`), or follow a transaction you sent (`--txid`, also with `--rpc`). Exit 0 when confirmed, 5 on timeout. |

Exit codes: 0 ok, 1 failed (backend problem, invalid address or signature, rejected broadcast), 2 usage,
3 refused by a safety rule or fee guard, 4 invalid input file (CSV, transaction file, descriptor, plan),
5 `watch` timed out, 6 `payout` finished with unpaid rows.

### Who pays the fee

By default you pay, on top of the amounts. `build --subtract-fee` and `payout --subtract-fee` use the
core builder's `subtractFeeFrom` mode: the fee is split equally between the `--to` outputs (or, in a
payout, between the payments of each transaction, the lowest-numbered one also pays any odd koinu), so
recipients receive less than you typed. The summary shows `You typed`, `Fee share` and `Receives` per
output, and the payout report holds the amounts actually received. `sweep` uses the core sweep mode: one
output, no change, the destination receives the inputs minus the fee. A file does not remember a
different fee rate than the one it was built with, so pass the same `--fee-rate` to `sign` and `broadcast`.

### Terminal output

Output is plain ASCII with no colour and no width limit whenever it is piped or redirected, so scripts
and logs stay readable. On a terminal you get aligned tables, a boxed summary before `sign` and `broadcast`,
coloured status words (green ok, yellow warnings, red problems) and Unicode symbols. The width adapts to the
terminal: long addresses and ids are shortened in the middle only on a terminal that is too narrow. A progress
line appears on stderr only when stderr is a terminal and never with `--json`. `--no-color` (also the `NO_COLOR`
environment variable or `TERM=dumb`) turns colour off, and `--ascii` forces ASCII symbols and box lines. No secret
is ever printed. The colour does not carry meaning alone: every status also appears as a word.

### Offline workflow

```sh
# online machine
dogejs build --from nAddr... --to nDest...:12.5 --esplora https://your-indexer --out unsigned.json
# offline machine (copy unsigned.json over; nothing here needs the network)
dogejs sign unsigned.json --key-file key.txt --out signed.json
# online machine
dogejs broadcast signed.json --esplora https://your-indexer              # checks, dry run
dogejs broadcast signed.json --esplora https://your-indexer --broadcast  # sends
```

`sign` prints a summary computed from the transaction itself (not from the file's text) before it asks
for a key, and `sign` and `broadcast` re-check the fee (see the safety model). A signed file can be
inspected any time with `dogejs decode signed.json`. After `broadcast --broadcast`, follow the transaction
with `dogejs watch --txid TXID --esplora URL`.

### Multisig

```sh
dogejs multisig create --m 2 --pubkey 02... --pubkey 03... --pubkey 02... --out team.json
dogejs build --from <the P2SH address> --descriptor team.json --to ...:5 --esplora URL --out unsigned.json
dogejs multisig sign unsigned.json --key-file cosigner1.txt --out step1.json   # partial
dogejs multisig sign step1.json --key-file cosigner3.txt --out step2.json      # complete
```

Cosigners can sign in any order, in sequence or on separate copies merged with `multisig combine`. The
file records which public keys have signed, and `sign`, `combine` and `decode` report it per input with core's
`inspectMultisigInput` ("signed by key 1 of 3; 1 more needed"). A key that already signed, a key that is not in the redeem
script and a file that is already complete are refused. Combining files that hold more different
signatures than `m` is refused (the transaction would carry only `m` of them).

### PSBT (BIP174)

```sh
dogejs build ... --out unsigned.json --psbt unsigned.psbt.txt   # or: dogejs psbt create unsigned.json
dogejs psbt inspect unsigned.psbt.txt                            # values, addresses, fee, signatures
dogejs psbt sign unsigned.psbt.txt --key-file key.txt --out signed.psbt.txt
dogejs psbt combine a.psbt.txt b.psbt.txt --out both.psbt.txt   # multisig copies
dogejs psbt finalize both.psbt.txt --out final.psbt.txt
dogejs psbt extract final.psbt.txt                               # prints the signed transaction hex
dogejs psbt convert final.psbt.txt --out signed.json             # a transaction file for "dogejs broadcast"
```

- PSBTs are written as base64 text (`--hex` for hex) and read as base64 or hex. A binary
  `.psbt` file is refused with a hint (convert it with `base64 -w0 FILE`).
- `psbt sign` follows the same rules as `sign`: every input must carry its previous
  transaction (the values and the fee come from those alone), the fee is re-checked and
  the summary shown before any key is read, mainnet needs the typed confirmation, and
  keys are read only from `--key-file`, `--key-env` or `--key-prompt`. `psbt extract`
  verifies every signature and re-checks the fee.
- A PSBT from another wallet may not say its network: pass `--network`. A PSBT that says
  another network than `--network` is refused.
- SegWit PSBTs are refused: Dogecoin has no SegWit.
- `psbt convert` works both ways and is lossless for what both formats hold; what a
  transaction file cannot hold (BIP32 derivations and the like) is listed as a warning.

### Payout

CSV format: a header line `address,amount` or `address,amount,label`, then one payment per line. Amounts
are plain decimal strings in DOGE (at most 8 decimals; no exponents, signs, thousands separators or
floats) and are parsed to koinu integers. Fields may be quoted (`""` escapes a quote); there are no
multi-line fields. A UTF-8 BOM and CRLF are accepted. The whole file is validated before anything else
happens, every problem is listed with its line number, and any problem is exit 4:
bad amount, amount under the 0.01 DOGE minimum output, wrong-network or invalid address, wrong column
count, empty line, stray quote, control characters in a label, and duplicate addresses (unless
`--allow-duplicates`). The totals are printed first.

Order of work: validate the CSV and print the totals, read the keys, fetch UTXOs and previous
transactions, build and sign every transaction in memory, print the summary, (mainnet: confirm), write the
plan and the report, and only then, with `--broadcast`, send.

Splitting: payments are packed into as few transactions as the standard size limit allows (the limit
comes from core's `MAX_STANDARD_TX_WEIGHT`: a transaction must be under 100,000 bytes; with 34-byte
outputs that is about 2,900 payments). `--max-outputs N` makes them smaller. The change output of one
transaction is spent by the next, so one large UTXO is enough. Nodes limit chains of unconfirmed
transactions (Dogecoin Core default: 25); a warning appears above 20 transactions.

Files: `--report FILE` is the per-row result CSV (`row,line,address,amount,label,batch,status,txid,detail`;
status is `planned`, `broadcasting`, `sent`, `failed` or `blocked`; labels that start with `=`, `+`, `-` or
`@` get a leading `'` so spreadsheets do not run them). `FILE.plan.json` holds the signed transactions.

**Why `--resume` can never pay twice (idempotency design).**

1. *Everything is signed before anything is sent.* The plan file holds the exact signed transaction of
   every batch. A resume only ever re-sends those bytes; it never builds, selects coins or signs again, so
   it needs no key and cannot produce a second, different payment. Every payment is therefore tied to
   fixed inputs: the network accepts at most one of any two transactions spending the same outputs.
2. *Write-ahead.* Before a batch is offered to the node, its rows are marked `broadcasting` in the report
   (an atomic temp-file-and-rename write). After the node accepts, they are marked `sent`.
3. *Check before send.* On resume, a batch that is not `sent` is looked up on the node by txid first.
   If the node knows it (a crash happened between the node accepting it and the report being written),
   it is marked `sent` without sending. If the node answers "already known" or "already in block chain",
   that also counts as sent.
4. *A crash at any point is safe.* Before the plan exists nothing has been sent, so running the command
   again is safe. After the plan exists, `--resume` finishes the job. The tests kill the process at every
   file write, rename and node request of a three-batch payout and assert that every row ends up paid
   exactly once and that no spend of an already spent output is ever attempted.
5. *Tamper checks.* The plan has a checksum; each batch is re-parsed and every output is compared with
   its CSV row; `--csv` on resume must match the CSV hash in the plan. A plan or report is never
   overwritten (`payout` has no `--force`).
6. *Rejected batches stop the chain.* If the node rejects a batch (for example because someone else
   spent the funding output), it is marked `failed`, the later ones `blocked`, and the exit code is 6.

What it cannot protect against: deleting both the report and the plan and then running a fresh payout
from the same CSV. That plans a new set of transactions; the old ones may or may not still be valid.
Keep the files until the payout is done.

### Transaction file format (`dogejs-tx`, version 2, shared with the browser tools)

The file code lives in `@dogejs/core` 0.3.0 and is shared with the browser tools. The CLI **writes version 2
only** and **reads** version 2, the command-line version 1 of earlier releases (`dogejs-tx` version 1), and the
browser tools' `dogejs-unsigned-tx` version 1. A multisig descriptor can be `dogejs-multisig` version 2, the
earlier command-line version, or the browser `dogejs-multisig-descriptor` version 1. Read strictly: unknown or
missing fields, a wrong version and inconsistent contents are exit 4. Files from the browser tools' older
writer carry no checksum, which is reported ("not checksummed") and not hidden.

```json
{
  "format": "dogejs-tx",
  "version": 2,
  "network": "testnet",
  "created": "2026-01-02T03:04:05.000Z",
  "note": "free text, never trusted",
  "state": "unsigned",
  "unsignedTx": "<hex of the transaction without signatures>",
  "inputs": [
    { "txid": "...", "vout": 0, "valueKoinu": "5000000000", "script": "<scriptPubKey hex>",
      "prevTx": "<hex of the full previous transaction>",
      "redeemScript": "<hex, P2SH multisig inputs only>",
      "signatures": [ { "publicKey": "<hex>", "signature": "<DER hex plus sighash byte>" } ] }
  ],
  "summary": {
    "inputTotalKoinu": "5000000000",
    "outputs": [ { "address": "n...", "valueKoinu": "1250000000", "change": false } ],
    "totalSentKoinu": "1250000000", "feeKoinu": "226000", "feeRateKoinuPerKb": "1000000", "estimatedSize": 226
  },
  "checksum": "sha256:<hex>"
}
```

- `state` is `unsigned`, `partial` or `signed` and must agree with the signatures. The finished
  transaction is assembled from `unsignedTx` and the signatures; there is no second copy to disagree.
- `inputs[i]` is the output spent by input `i`. On read, each `prevTx` must hash to the input's txid and
  contain exactly that value and script (core's `verifyUtxo`); that is what makes the fee trustworthy
  offline. Signatures are kept per input, so several cosigners can sign separate copies that merge later.
- `summary` is for people and is checked against the transaction on read. Programs should recompute from
  the transaction and the inputs, as `sign` and `decode` do. The text in `note` is shown labelled
  "unverified".
- `checksum` is SHA-256 over the canonical JSON (keys sorted, no whitespace) of every other field. It
  detects accidental edits and corruption, not an attacker, who can recompute it. Re-formatting the file
  does not change it.


- `state` is `unsigned`, `partial` or `signed` and must agree with the transaction (`signed` means every
  signature verifies).
- `prevouts[i]` is the output spent by input `i`. On read, each `prevTx` must hash to the input's txid and
  contain exactly that value and script (core's `verifyUtxo`); that is what makes the fee trustworthy
  offline.
- `signers` has one entry for every multisig input; the number of keys must equal the number of signatures
  present, and each key must be in the redeem script.
- `summary` is for people and is checked against the transaction on read. Programs should recompute from
  `tx` and `prevouts`, as `sign` and `decode` do.
- `checksum` is SHA-256 over the canonical JSON (keys sorted, no whitespace) of every other field. It
  detects accidental edits and corruption, not an attacker, who can recompute it. Re-formatting the file
  does not change it.

The multisig descriptor (`dogejs-multisig`, version 2: network, m, n, publicKeys, redeemScript, address,
checksum) follows the same rules. The payout plan (`dogejs-payout-plan`, version 2) is private to the CLI; it
also reads version 1 plans from 0.1.0 (resume works across the upgrade).

### JSON output additions in 0.2.0

The shape of every `--json` result is unchanged; these fields were added. Build, sign, broadcast, sweep and
payout summaries: `feeMode` (`standard`, `subtract-fee` or `sweep`), `feeFromOutputs`, `feeCheck`
(`ok`, `expectedFeeKoinu`, `maxFeeKoinu`, `failures`, and so on). Files: `fileVersion`. `sign`,
`multisig sign` and `combine`: `signatures[].signedKeys`, `missingKeys`, `complete`, `description`. `decode`:
`inputs[].multisig`, `feeCheck`. `decode`: `fileSource`. `watch --txid`: events `seen`, `confirmation`, `reorged`, `confirmed`, then a last line with `result`.
Payout report and plan: `paidKoinu` (what the recipient receives).

## Limits

- Not audited; never used on a real network (see the notice at the top).
- Standard P2PKH and P2SH multisig only. No SegWit (Dogecoin has none), no OP_RETURN outputs, no other scripts.
- `build` assumes the key behind a P2PKH address is compressed; pass `--uncompressed-keys` if it is not
  (`payout` and `sweep` read it from the key itself). `sign` warns if the signed size exceeds the estimate.
- `watch` and the backends trust the indexer you give them (no proof-of-work or Merkle checks).
- The network check compares genesis blocks. It catches a server on the wrong network. It does not make
  a server honest about anything else.
- Files written by the browser tools' old writer (`dogejs-unsigned-tx` version 1) have no checksum.
  `sign` accepts them and says so; the previous transactions inside are still authenticated.
- JavaScript cannot wipe secrets from memory reliably; keys are held in strings while a command runs.

## Tests

```sh
npm test            # vitest, Node environment
npm run typecheck
npm run build
```

Commands are plain functions of an injected context (`argv`, `stdin`, `stdout`, `stderr`, `env`, `fs`,
`fetch`, `now`, `prompt`, optional `stdoutTTY`, `stderrTTY`, `columns`); the tests run every command through it against an in-memory Esplora mock that
validates broadcasts (inputs exist and are unspent, signatures verify) and a temporary directory. The mock
is modelled on electrs-doge's documented responses; it is not a real server.

## Status

Version 0.3.0, private (not published to npm). Not audited. Never run against a real Dogecoin network: the tests use an in-memory mock of an Esplora indexer and
local stand-in servers. Use testnet first and do not use it with funds you cannot lose.

## Licence

MIT, see [LICENSE](../LICENSE). DogeJS is an independent community project and is not affiliated with the Dogecoin Foundation. The built file bundles `@dogejs/core` and `@dogejs/backends`; see `THIRD_PARTY_LICENSES`.
