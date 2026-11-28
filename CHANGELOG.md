# Changelog

## 0.3.1

No command, option, output or exit code changed except help text: the "NOT AUDITED / EXPERIMENTAL" banner lines are replaced by "See the README for project status." A test now checks the README exit-code list against the code. Four unused internal helpers removed. Uses `@dogejs/core` 0.4.1 and `@dogejs/backends` 0.2.1.

## 0.3.0

Uses `@dogejs/core` 0.4.0 and `@dogejs/backends` 0.2.0. Not audited, not run against a real network.
Every 0.2.0 command, option and output is unchanged.

### Added
- `dogejs psbt create`, `convert`, `inspect`, `sign`, `combine`, `finalize`, `extract`: PSBT (BIP174,
  version 0) import and export, on core's PSBT module. `psbt sign` keeps every rule of `sign`: previous
  transactions required, fee re-check and summary before any key is read, mainnet confirmation, keys only
  from a file, the environment or a hidden prompt. `psbt extract` verifies and re-checks the fee.
- `--psbt PATH` on `build`, `sign`, `multisig sign` and `multisig combine`: also writes the result as a PSBT.
  The `--json` result of those commands gains a `psbt` field when it is given.

### Tests
183 tests (168 before). The only existing tests that changed are the `--help` snapshots of the top level (also the version line, now 0.3.0),
`build`, `sign`, `multisig sign` and `multisig combine` (new command list lines and the `--psbt` option).

## 0.2.0

Uses the frozen `@dogejs/core` 0.3.0 and `@dogejs/backends` 0.2.0. Not audited, not run against a real network.

### Added
- Shared file formats: transaction files and multisig descriptors are read and written with core's code.
  Always written as `dogejs-tx` version 2 / `dogejs-multisig` version 2. Read: the 0.1.0 files, the browser
  tools' `dogejs-unsigned-tx` version 1 and `dogejs-multisig-descriptor` version 1.
- `build --subtract-fee` and `payout --subtract-fee` (recipients pay the fee, split equally). `sweep` uses
  core's sweep mode. Every summary has a `Paid by` line and shows what each recipient receives.
- Fee re-check (`checkTransactionFee`) in `sign`, `multisig sign`, `broadcast`, `payout --resume`; shown by
  `decode`. New `--fee-rate` on those commands, new `--override-fee-guard` (lifts fee-level failures only).
- Multisig status with `inspectMultisigInput` in `sign`, `multisig sign`, `multisig combine` and `decode`.
- Network assertion (genesis hash) on every command that uses a backend; refused with exit 3.
- `watch --txid TXID` (Esplora or Core RPC). Uses `getUtxo` to check inputs before sending.
- Terminal UI: aligned tables, boxed summaries, coloured status words, progress line on stderr, adaptive
  width. Plain ASCII when piped. `--no-color`, `--ascii`, `NO_COLOR`.
- `--json` additions (see README). Existing fields unchanged.

### Changed
- Help text of most commands; summaries are now boxes and tables (text output only).
- A mismatch between `--esplora` and `--network` is refused before anything is read.
- `sweep` refuses with NOTHING_TO_SWEEP only when the inputs cannot cover the fee.
- Payout plan is version 2 (0.1.0 plans can still be resumed).

### Tests
168 tests (118 before). See the report for the list of existing tests that were changed.
