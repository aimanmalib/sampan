# 0098: Sweeping the test wallet back to its owner

Date: 2026-12-01

## Decision

- `scripts/test-wallet-sweep.sh` (wrapper) runs `tools/test-wallet/sweep.ts`, which sends every plain BCH coin of the
  mainnet test wallet (`SAMPAN_TEST_BCH_PHRASE`) to one address in one transaction. It is meant for a closing tool that
  passes the key file path, the destination and the expected source address, and reads the transaction id from stdout.
- It reuses the existing signing path instead of adding a second wallet library: `hdKeysFromPhrase` + `signWithHdKeys`
  for keys and signatures, `deriveAddress` + `WALLET_PATHS` for addresses, `walkPath` (`tools/measure/funds-scan.ts`) with
  `wallet.gapLimit` for the gap walk over the receive, change and defi paths, `parseEnv` + `SECRET_KEYS` for the key file,
  `verifyTransaction` before sending, `ElectrumChain.broadcast` to send and `record` for the ledger. `mainnet-js`
  `Wallet.sendMax` does the same job but would be a second signing stack next to libauth.
- Checks, all before anything is signed: `--from` must be the first receive address (m/44'/145'/0'/0/0) of the phrase,
  checked before any network call; `--to` must be a P2PKH cash address (plain or token-aware form) that is none of the
  addresses walked, so a script address or the wallet itself is refused; token coins are listed and never used as inputs;
  the fee must stay within `capSats`; at least `minSendSats` (and never less than dust) must arrive; the signed transaction
  must pass the VM and must not be larger than the fee covers at `satsPerByte`.
- The USD budget of `send.ts` (`state/budget.json`, USD 3 per transaction) does not apply: the coins go back to the owner,
  they are not spent, and a full sweep would always be above that limit. The checks above replace it. A real sweep still
  writes one ledger line, with `usd: 0` and a prompt starting `sweep to owner`, so it never counts against the daily budget.
- Limits live in `config/test-wallet-sweep.json`, read by the tool directly so the product config schema does not change:
  - `satsPerByte` 1: the network relay minimum, the same as `fees.satsPerByte`.
  - `capSats` 20000: one P2PKH input is 141 bytes (36 outpoint, 1 length, 100 unlock, 4 sequence), the fixed part with
    one output is 44 bytes, so 130 inputs come to 18374 bytes = 18374 sats at 1 sat/byte; 20000 covers up to 141 inputs.
    The product's `fees.capSats` (5000) is sized for swaps with a few inputs and would refuse a wallet with more than 35 coins.
  - `minSendSats` 10000: below that a sweep is not worth a transaction; it is refused rather than paying most of it in fees.
  The gap limit and the Electrum servers come from `config/sampan.json` (`wallet.gapLimit`, `electrum.servers`).
- Output: `--cuba` (alias `--dry-run`) prints the coins, total, fee and token coins to stdout and signs nothing. Outpoints
  and token categories are printed as their first 16 hex digits, so no line of a preview can be read as a transaction id.
  In a real sweep stdout is exactly one line, the transaction id; the report and every error go to stderr. The wrapper
  never writes to stdout either.
- Secrets: the phrase, private keys, WIF and the key file content are never printed. Error lines pass through a filter that
  hides the phrase and every line of the key file, and unexpected arguments are reported by position, not by value.
- Node: a scheduler may run the wrapper with `PATH=/usr/bin:/bin` and an older system Node. The wrapper uses nvm's Node 22
  when the Node on PATH is older and refuses to run otherwise.
- Tests (`tests/test-wallet-sweep.test.ts`) run `run(argv, deps)` against a fake chain with the public BIP39 test vector
  phrase; they never open a network connection.

## Way back

Remove `scripts/test-wallet-sweep.sh`, `tools/test-wallet/sweep*.ts`, `config/test-wallet-sweep.json`, the test file and
the `test-wallet:sweep` script; nothing else imports them, and the site does not change.
