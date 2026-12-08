# 0100: Sweeping the token coins of the test wallet

Date: 2026-12-08

## Context

The plain sweep (ADR 0098) leaves every token coin of the mainnet test wallet in place. After the event the wallet
still holds PUSD, MUSD and possibly NFTs or tokens of other categories, and a closing tool needs one command that moves
them all to the owner's token-aware address, with the same safety as the plain sweep: dry by default, live only with the
switch of ADR 0099, no secret ever printed, stdout of a live run exactly one transaction id.

`core/wire.ts` carries a token as `category` + `amount` only. Signing through `signWithHdKeys` (which goes through the
wire shape) would compute the signature hash of an NFT input over a source output without its NFT, so the signature
would be wrong. The token sweep must sign over the full libauth outputs.

## Decision

- `tools/test-wallet/sweep-tokens.ts` (command line, side effects) and `tools/test-wallet/sweep-tokens-plan.ts` (pure).
  Arguments: `--key-file <env file> --from <first receive address> --to <bitcoincash:z...> [--cuba | --dry-run]`; an
  unknown, repeated or missing flag exits 2 before anything is read. No shell wrapper: callers run
  `node --import tsx tools/test-wallet/sweep-tokens.ts ...` from the repository root.
- Same checks and helpers as the plain sweep, exported from `sweep.ts` instead of copied: `parseArgs`, `phraseKeys`,
  `scrubber`, `scan` (receive, change and defi paths, `wallet.gapLimit`), `readKeyFile`, `failed` (exit code of an
  error) and `runCli` (the real network, files and ledger). The last three were blocks of `sweep.ts` that the token tool
  would otherwise repeat line for line; moving them into named functions does not change what the plain sweep does
  (its tests are unchanged and green). This goes past "exports only" in the plan on purpose: the repository's duplicate
  check refuses two copies of a ten-line block.
- `--from` must be the first receive address of the phrase (q or z form), checked before the network is opened.
  `--to` must be a token-aware P2PKH address: a plain `q...` address, a script address (`p...`, `r...`) and any address
  of the wallet itself exit 1 with a named reason before anything is signed.
- Inputs: every token coin (fungible, NFT, known or unknown category; the wallet should end with no tokens), then plain
  coins largest first, only as many as are needed to pay `tokenOutputSats` per output plus the fee. Outputs: one per
  fungible category (amounts added up across coins), one per NFT (capability and commitment kept; a coin holding both an
  amount and an NFT gives its amount to the category output and its NFT to its own output). What is left after the
  outputs and the fee goes to the first output, so nothing returns to the wallet. Plain coins not needed stay for the
  plain sweep, which a closing tool runs after this one.
- Limits come from `config/test-wallet-sweep.json`: `satsPerByte` and `capSats` as in ADR 0098, and the new
  `tokenOutputSats` 1000. Dust for a P2PKH output with a token prefix and a 40-byte commitment is below 800 sats; 1000
  leaves room and matches what common CashTokens wallets put on a token output. Too few plain sats, a fee above the cap,
  or no token coin at all exits 1 with a named reason.
- Signing: `signP2pkhInputs` per input with the key of its path, over libauth `Output`s that carry the full token and
  NFT fields, then `verifyTransaction` (VM). `core/` is not changed.
- `--cuba` builds, signs and checks the transaction in the VM, prints a summary to stdout and sends nothing: coin counts,
  one line per output (known category as `PUSD 8.46` from `config/sampan.json tokens`, unknown as `category <16 hex>…
  amount <raw units>`, NFT as `nft <capability> category <16 hex>…`), total, fee and sats that arrive. No 64-digit hex
  and no transaction id, so a preview can never be read as a sent transaction.
- Live: without `--cuba` and with `SAMPAN_HANTAR_HIDUP=1` only (exit 3 otherwise, nothing read); stdout is the
  transaction id alone, everything else goes to stderr, and one ledger line `sweep tokens to owner: ...` with `usd: 0`
  is written after the broadcast. `SAMPAN_HANTAR_KERING` stops before the key file is read (exit 4). The guard call is
  the first statement after argument parsing and is marked `// guard:call`, so `scripts/check-wallet-guards.sh` removes
  it as a mutant; the new tests and the command line entry are part of that check.

## Measured

- Tests on a fake chain (no network, the public BIP39 test vector): `tests/test-wallet-sweep-tokens.test.ts` covers a
  wallet with PUSD, MUSD, an unknown category, an NFT with a commitment sharing that category and a bare NFT; the
  broadcast transaction passes the VM with every token and NFT output exact.
- Depot gate run on 4d3e645, 2026-12-08: 1122 unit tests in 130 files passed (10 new in
  `tests/test-wallet-sweep-tokens.test.ts`, 3 new in `tests/wallet-guard.test.ts`); `scripts/check-wallet-guards.sh`
  printed `guard mutants: 22 red of 22`, including the new `guard:call` of `sweep-tokens.ts` and its command line entry.
  The end-to-end stage of that run failed on one WebKit check of the pay page (an `/api/depth` request blocked by
  access control); this change touches no page or server code.
- The mutation check copies tracked files only, so a run on an uncommitted patch where the new files are not yet
  added to git reports a red base; the script now names the failing tests when that happens.

## Undo

Revert the commits that add `sweep-tokens*.ts`; remove `tokenOutputSats` from `config/test-wallet-sweep.json`. The
plain sweep keeps working: the helpers it now exports are the same code.
