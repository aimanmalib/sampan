# 0099: Two locks between tests and the real test wallet

Date: 2026-12-04

## Context

The mainnet test wallet's phrase and EVM key live in `.env`. Before this decision thirteen tools read that file directly
(`parseEnv(readFileSync(path.resolve(process.env.SAMPAN_ENV_FILE ?? '.env')))`) with no switch: `gas-fund`, `send`,
`connect`, `keys` (which also writes `.env`), `measure/pay`, `land`, `in-run`, `out-run`, `give-back`, `funds`,
`route-facts`, `video/record` and `video/scene-in`; `sweep` read its key file the same way through `--key-file`. Two of them
(`pay`, `land`) read it at module scope, and `gas-fund`, `keys` and `sweep` are imported by unit tests. So one edit, such as
a test importing `send.ts` or a forced command line entry in `gas-fund.ts`, was enough for a test run to read the real
phrase and broadcast on mainnet, and one edit in `keys.ts` could write to the real `.env`.

The sweep flow itself, with its `--cuba` dry run and its exit codes 0/1/2, is decided in
[0098](0098-test-wallet-sweep.md). This decision does not change that flow; it puts the same two locks in front of it.

## Decision

1. `tools/test-wallet/guard.ts` (no dependencies besides `node:` and `parseEnv`) exports `LiveBroadcastRefused`,
   `DryRunStop`, `guardWalletRead`, `walletEnvPath`, `readWalletEnv`, `exitCodeFor` and `toolFailed`.
2. Layer 1: `guardWalletRead(tool, { live })` is the first statement of every function that reads wallet keys. A tool
   that signs or broadcasts (`live`) needs `SAMPAN_HANTAR_HIDUP=1` exactly; any other value refuses. Then
   `SAMPAN_HANTAR_KERING` (any value) stops the tool. The live check comes first, so a test that always sets KERING still
   tells a removed live check apart (different error), and KERING still stops a tool when HIDUP=1 is given.
3. Layer 2: `walletEnvPath` refuses to name the env file while `SAMPAN_HANTAR_KERING` is set, with its own message, so a
   tool whose layer 1 call was removed still cannot read or write `.env`. All env file reads go through
   `readWalletEnv`/`walletEnvPath`; no other file in `tools/` names `SAMPAN_ENV_FILE`.
4. `pay.ts` and `land.ts` build their wallet inside `main`, after the guard; their module scope reads only the public
   config. `route-facts.ts` still treats a missing env file as "no 1Click key", but rethrows `DryRunStop`. `record.ts`
   works out its scenes from the arguments first: only `swap`, `land` and `in` pay, so only they need HIDUP.
5. Exit codes: 3 = `LiveBroadcastRefused` (nothing read or sent), 4 = `DryRunStop`, 1 = any other failure with the same
   message as before. `sweep.ts` `run()` keeps 0/1/2 from [0098](0098-test-wallet-sweep.md) and adds 3/4. Existing dry
   modes (`--quote-only`, sweep `--cuba`) behave as before and do not need HIDUP. The import-time entry conditions of `gas-fund`, `keys`
   and `sweep` are unchanged.
6. `sweep.ts` takes the guard environment as `deps.env`, so its fake-chain tests inject `{ SAMPAN_HANTAR_HIDUP: '1' }` or
   `{}` instead of depending on `process.env`.
7. `vitest.config.ts` sets `SAMPAN_HANTAR_KERING=1` and never HIDUP. Spawned tools get KERING in their own env, a temporary
   env file holding only the public BIP39 test vector, and the preload `tests/support/no-wallet-io.ts`, which ends the process
   on any network connection (97) or `.env` access (98). One test sets HIDUP=1 together with KERING=1 to show KERING wins.
8. `tests/wallet-guard.test.ts` has one describe per tool, `wallet guard <tool>`: the full matrix of the two switches, layer 2,
   the exit codes, the preload, a spawned run of every command line tool (refused with 3, or stopped with 4 and the layer 1
   message), a direct call of `bringIn`, a check that every reader of the env file calls the guard, and that importing a
   tool never runs it.
9. `scripts/check-wallet-guards.sh`, run by the gate after vitest, removes each `guard:` line (and forces on the three
   import-time entries) one at a time in a copy of the tracked files, refusing a copy that holds `.env`, and runs only the
   matching tests. Every mutant must turn a test red; one green or broken mutant fails the gate.

Operators set `SAMPAN_HANTAR_HIDUP=1` on the one command that should spend (`docs/OPERATIONS.md`, "Wallet switch for the
measuring tools" and "Sweeping the test wallet"); the closing tool of the sweep passes it in its subprocess environment.

## Measured

On the build host (Node 22), 2026-12-04, at commit 6602f9c; the mutation check gave the same 20 red of 20 again at 7c5889c:

- `tests/wallet-guard.test.ts`: 46 tests, 92 s (each spawned tool loads `tsx` once). Together with
  `tests/test-wallet-sweep.test.ts`, `test-wallet-gas-fund.test.ts` and `test-wallet-keys.test.ts`, the guard tests
  are 65 tests in 4 files.
- `bash scripts/check-wallet-guards.sh`: `guard mutants: 20 red of 20` (17 `guard:` lines: live, dry, env-dry and 14
  `guard:call`; plus 3 forced entries), 7 min 8 s wall clock.
- The Depot gate (`scripts/gerbang-ujian.sh`) at commit a24cf2d, 2026-12-04: 1109 unit tests in 129 files passed,
  `guard mutants: 20 red of 20`, the browser suites passed, `gate ok`, 533 s for the whole run.

## Undo

`git revert` of the guard commits restores the direct reads; nothing outside the repository depends on the guard. The
exports `SECRET_KEYS` and `parseEnv` of `keys.ts`, used by tools outside the repository, did not change.
