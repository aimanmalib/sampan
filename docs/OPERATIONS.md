# Operations

How the public site is watched and what to do when a check fails. Draft: the Judging week section is added after judging.

## Probes

Two cron jobs on the host run `deploy/synthetic.sh`; the probes themselves are in `tools/synthetic/probes.ts`.
Every probe prints one JSON line `{probe, ok, ms, detail}`; the state file `deploy/.synthetic-state` (not tracked) keeps
failures in a row, the alerts sent today and the latest 48 runs.

| Probe | When | Passes when |
|---|---|---|
| `page` | hourly, minute 17 | `GET /` answers 200 with a Content-Security-Policy header, and every script and stylesheet it names answers 200 |
| `config` | hourly | `GET /api/config` answers JSON with the feature switches |
| `health` | hourly | `GET /api/health` reports the Cauldron indexer and the Bitcoin Cash servers up (and the route open, only while crossings are open) |
| `quote` | hourly | a swap quote for 0.001 BCH to the default token through the site's own API has a price |
| `landing` | hourly | the site opens a landing address for the test wallet's own address and the address recomputed from the returned card matches; nothing is paid, and the row is counted as test, never public |
| `indexer` | hourly | at least one configured Cauldron indexer returns one or more pools for the default token |
| `electrum` | hourly | at least one configured Electrum server returns a tip height; servers that did not answer are named in `detail` |
| `thornode` | hourly | at least one configured THORNode reports BCH and every destination chain not halted; fails only while crossings are open |
| `render` | 01:47 and 13:47 UTC | `e2e/front.spec.ts` passes against the public URL in Chromium desktop and WebKit iPhone 13 |

The probes read only. No probe sends a transaction or spends any funds.

## Alerts and actions

A probe that fails twice in a row sends one `warn`; the first pass after that sends one `info`. Each probe alerts at
most once per UTC day, and probes that go down in the same run share one message. The text of each alert is in
`lang/ms.json` and `lang/en.json` under `alerts.synthetic.*` and says what failed, why it matters and what to do.

| Probe | Usual cause | Action |
|---|---|---|
| `page`, `config` | container stopped or proxy route lost | check the container; restart it with the same image tag (`deploy/CURRENT_TAG`) |
| `health`, `indexer`, `electrum`, `thornode` | an outside provider is down | the page shows the status and pauses the flow that needs it; wait for the provider |
| `quote` | the indexer or the Electrum servers | read the `indexer` and `electrum` lines of the same run; if both pass, restart the container with the same tag |
| `landing` | the indexer (the rate comes from the pools) or the database volume | as for `quote`; if it persists, restart with the same tag |
| `render` | the page or one of its assets | restart with the same tag, then run `deploy/synthetic.sh render` again |

The container's uptime watch (`deploy/uptime.sh`, every five minutes) runs alongside and alerts on `/` and `/healthz`.

## Failover

Measured on 2026-11-16 with `tools/measure/failover.ts` (table: `docs/MEASURED.md`, section Failover; decision:
`docs/decisions/0026-failover-measured.md`).

| What fails | What the server does | What the page shows | Action |
|---|---|---|---|
| One Electrum server | moves to the next server in `electrum.servers`; a server that never answers costs one 10 s timeout once | nothing | none; if it stays down, remove it from config at the next allowed deploy |
| Every Electrum server | swaps, scans and landings answer `chain_unavailable` (503) after the timeouts | "Not answering right now: Bitcoin Cash" under the card and in the status line; Cauldron is not named | wait for the providers |
| The Cauldron indexer | swaps answer `pools_unavailable` (503) at once; wallet scans still work | "Not answering right now: Cauldron" | wait for the provider; there is one indexer in config |
| One THORNode | the next node in `thorchain.nodes` answers; a node that never answers costs `thorchain.timeoutMs` once | nothing | none |
| THORChain halts BCH or the destination chain | new crossings answer `route_paused` (503) | "Paused by the route" in the crossing tabs | wait for THORChain to reopen |

## 1Click incidents

1Click (NEAR Intents) is a second route next to THORChain, shown only while `features.oneClick` is true (ADRs 0048
to 0051). Its terms (section 4.5) ask the developer to report a security incident that touches the service.

| What happens | Action |
| --- | --- |
| A 1Click quote, deposit or status looks wrong (address or amount not as quoted, a deposit that the status endpoint does not know) | set `features.oneClick` to false and deploy; alert the owner as `critical` with the crossing id, the transaction ids and what differs |
| The API key may have leaked (seen in a log, a file or a message) | alert the owner as `critical`; the owner revokes the key in the provider's dashboard; the server works without it and quotes then show the extra fee |
| A crossing is held by a compliance control | nothing to change in Sampan; the provider decides when it is released (`/risks`, section on NEAR Intents) |

The owner tells Intents Technology within 24 hours of a security incident. No public statement about an incident is
made by an agent.

## Test wallet funds

Which flows a judge can start on the public site, and whether any of them spends money that Sampan holds. Read from the
code at commit 83b9f56; the server holds no key at all (it reads no phrase or private key from its environment), so it
cannot pay for anything.

| Flow | Who pays | Sampan funds spent |
| --- | --- | --- |
| "Fill this in for me" on the judging strip | nobody: it only fills the landing amount (`limits.judgeLandBch`) and opens the landing tab | none |
| Landing address | the judge's own wallet pays the address; the miner fee of the convert or give-back transaction comes out of that coin, and the contract paths need no signature | none |
| Swap (BCH and PUSD) | the judge's own wallet signs; the miner fee is in the judge's transaction | none |
| "Or see the transactions already made" (`/how#proof`) | nobody: links to transactions already on chain | none |
| Crossings to and from Base | hidden while `compliance.crossChainEnabled` is false; when open, the judge's own wallets sign and pay | none |
| Merchant demo (`/pay`) | hidden while `features.pay` is off | none |
| Synthetic monitor | opens a landing address for the test wallet's own address and pays nothing | none |

No judge flow spends Sampan funds, so nothing has to stay in the test wallets for judging and there is no `funds` probe.
The test wallets pay only for the team's own measured runs in `docs/MEASURED.md`, inside the test budget, and those stop
when the code freezes.

Balances from `npx tsx tools/measure/funds.ts` (read only): the BCH wallet is every address of its receive, change and defi
paths walked until 20 unused addresses in a row, named here by its first receive address; Base balances are read over the
configured RPC.

| UTC | wallet | asset | balance | needed until 2026-11-28 | why |
| --- | --- | --- | --- | --- | --- |
| 2026-11-16 15:42 | `bitcoincash:qqyuz8zh06c8h39guuedjpfvnlvjeg394ucvfe6ltt` | BCH | 0.03537039 BCH (3537039 sats) | 0 | no judge flow spends Sampan funds |
| 2026-11-16 15:42 | `bitcoincash:qqyuz8zh06c8h39guuedjpfvnlvjeg394ucvfe6ltt` | PUSD | 1.81 PUSD | 0 | no judge flow spends Sampan funds |
| 2026-11-16 15:42 | `bitcoincash:qqyuz8zh06c8h39guuedjpfvnlvjeg394ucvfe6ltt` | MUSD | 0.00 MUSD | 0 | no judge flow spends Sampan funds |
| 2026-11-16 15:42 | `0x1a877169bB03400fA69EC4813889E78994D194Cb` | ETH (Base) | 0 ETH | 0 | no judge flow spends Sampan funds |
| 2026-11-16 15:42 | `0x1a877169bB03400fA69EC4813889E78994D194Cb` | USDC (Base) | 0.00 USDC | 0 | no judge flow spends Sampan funds |

## Wallet switch for the measuring tools

Every tool that reads the test wallet calls `guardWalletRead` before it reads `.env` (ADR 0099). The tools that sign or
broadcast on mainnet run only with `SAMPAN_HANTAR_HIDUP=1` set for that one command, for example
`SAMPAN_HANTAR_HIDUP=1 npx tsx tools/measure/pay.ts --runs 1`; without it they exit 3 (`LiveBroadcastRefused`) and nothing is
read or sent. Never put the switch in a shell profile or a script.

| Needs `SAMPAN_HANTAR_HIDUP=1` | Runs without it |
| --- | --- |
| `tools/test-wallet/send.ts`, `connect.ts`, `gas-fund.ts` | `gas-fund.ts --quote-only`, `keys.ts` |
| `tools/measure/pay.ts`, `land.ts`, `give-back.ts --open` | `give-back.ts --finish` (reads no key) |
| `tools/measure/in-run.ts`, `out-run.ts` | the same two with `--quote-only` |
| `tools/video/record.ts` with a paid scene (`swap`, `land`, `in`, or `all`) | `record.ts` with any other scene |
| | `tools/measure/funds.ts`, `route-facts.ts` (read only) |

The tools that `pay.ts`, `land.ts` and `give-back.ts` start (`send.ts`, `connect.ts`) inherit the switch from their parent.
When `SAMPAN_HANTAR_KERING` is set (every test run) each of these tools exits 4 (`DryRunStop`) before reading `.env`.

## Sweeping the test wallet

`scripts/test-wallet-sweep.sh` sends every plain BCH coin of the test wallet to one address in one transaction, for when the
test wallet is retired (decision record `docs/decisions/0098-test-wallet-sweep.md`). A closing tool runs it without a shell,
from the repository root, with this argument list and working directory:

```json
{
  "arahan": ["bash", "scripts/test-wallet-sweep.sh", "--key-file", "{kunci}", "--to", "{ke}", "--from", "{alamat}"],
  "cwd": "~/sampan"
}
```

| Placeholder | Filled with |
| --- | --- |
| `{kunci}` | the path of the env file that holds `SAMPAN_TEST_BCH_PHRASE` (the path, never its contents) |
| `{ke}` | the receiving cashaddr: a P2PKH `bitcoincash:` address that is not an address of the test wallet itself |
| `{alamat}` | the first receive address of the test wallet (m/44'/145'/0'/0/0), `bitcoincash:qqyuz8zh06c8h39guuedjpfvnlvjeg394ucvfe6ltt` |

- A real sweep needs `SAMPAN_HANTAR_HIDUP=1` in the environment of the process (ADR 0099). The closing tool passes it in the
  environment of the subprocess, never in a shell profile. Without it the tool exits 3 (`LiveBroadcastRefused`) before it reads
  the key file: nothing is read, signed or sent. A `--cuba` preview does not need it. When `SAMPAN_HANTAR_KERING` is set (every
  test run) the tool exits 4 (`DryRunStop`) before reading the key file, with or without `--cuba`.
- The tool derives the first receive address from the phrase and refuses (exit 1, nothing sent) when it is not `{alamat}`, so a
  key file of another wallet cannot be swept by mistake.
- Add `--cuba` (alias `--dry-run`) at the end for a preview: it lists every plain coin, the total, the fee, the amount to `{ke}`
  and the token coins, then exits 0 without signing anything. Outpoints are cut to their first 16 hex characters, so a preview
  never prints a full 64 character transaction id.
- Coins that carry a CashToken are listed and left in place; they are not inputs of the sweep. Sweep them first with
  the token sweep below.
- In a real sweep stdout is exactly one line, the 64 hex character transaction id; everything else (including the Node
  version line from nvm) goes to stderr. Exit code 0 means the transaction was broadcast.
- The fee is size times `satsPerByte` and must stay within `capSats`; the swept amount must reach `minSendSats`
  (`config/test-wallet-sweep.json`). The phrase, private keys and the key file contents are never printed.
- It works from a scheduler with a bare PATH: the wrapper switches to Node 22 from nvm when the `node` on PATH is older.
- A real sweep writes one `sweep to owner` line with `usd: 0` to `state/test-ledger.jsonl`; the daily test budget does not
  apply, because the money returns to its owner instead of being spent.

## Sweeping the token coins of the test wallet

`tools/test-wallet/sweep-tokens.ts` sends every coin of the test wallet that carries a CashToken (PUSD, MUSD, any other
fungible category and every NFT) to one token-aware address in one transaction (decision record
`docs/decisions/0100-test-wallet-token-sweep.md`). A closing tool runs it before the plain sweep above, without a shell,
from the repository root, with this argument list and working directory:

```json
{
  "arahan": ["{node}", "--import", "tsx", "tools/test-wallet/sweep-tokens.ts", "--key-file", "{kunci}", "--from", "{alamat}", "--to", "{ke_token}"],
  "cwd": "~/sampan",
  "bendera_cuba": "--cuba"
}
```

| Placeholder | Filled with |
| --- | --- |
| `{node}` | the full path of a Node 22 binary (there is no wrapper that switches Node for this tool) |
| `{kunci}` | the path of the env file that holds `SAMPAN_TEST_BCH_PHRASE` (the path, never its contents) |
| `{alamat}` | the first receive address of the test wallet (m/44'/145'/0'/0/0), `bitcoincash:qqyuz8zh06c8h39guuedjpfvnlvjeg394ucvfe6ltt`, in q or z form |
| `{ke_token}` | the receiving token-aware P2PKH address (`bitcoincash:z...`), not an address of the test wallet itself |

| Exit | Meaning |
| --- | --- |
| 0 | preview printed (`--cuba`), or the transaction was broadcast and its id is the only line on stdout |
| 1 | refused with a named reason: `--from` is not the phrase's first receive address, `--to` is not a token-aware P2PKH address or belongs to the wallet, no token coin, too few plain sats, fee above `capSats`, network or VM failure |
| 2 | unknown, repeated or missing flag; nothing was read |
| 3 | `LiveBroadcastRefused`: a real sweep without `SAMPAN_HANTAR_HIDUP=1`; nothing was read, signed or sent |
| 4 | `DryRunStop`: `SAMPAN_HANTAR_KERING` is set (every test run); stopped before the key file is read |

- The live switch is `SAMPAN_HANTAR_HIDUP=1`, passed by the closing tool in the environment of the subprocess for that
  one command, never in a shell profile. A `--cuba` preview (alias `--dry-run`) does not need it.
- Inputs are every token coin plus, only when they are short, plain coins largest first. Each output carries
  `tokenOutputSats` sats (`config/test-wallet-sweep.json`), one per fungible category and one per NFT; the rest after
  the fee goes to the first output, so nothing returns to the wallet. Plain coins not needed stay for the plain sweep.
- The preview builds, signs and checks the transaction in the VM, then prints a summary: coin counts, one line per
  output (`PUSD 8.46` for a known category, `category <16 hex>... amount <raw units>` for an unknown one,
  `nft <capability> category <16 hex>...`), total, fee and sats that arrive. It never prints a 64 hex character string.
- A real sweep writes one `sweep tokens to owner` line with `usd: 0` to `state/test-ledger.jsonl`. The phrase, private
  keys and the key file contents are never printed.
