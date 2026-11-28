Fixture files for the transaction-file and descriptor formats (throwaway testnet data, no real keys).

- `cli-v1-*.json`, `descriptor-cli-v1.json`: written by command-line tool 0.1 (copied from @dogejs/core test/vectors/txfile-legacy).
- `web-v1-unsigned.json`, `descriptor-web-v1.json`: written by the browser tools 0.1 (same source).
- `v2-multisig-partial.json`, `descriptor-v2.json`: version 2, the examples from @dogejs/core docs/FILE-FORMATS.md.

The keys behind the legacy fixtures are sha256("dogejs txfile fixture key <A|B|C|D|U>"); tests derive them at run time.
