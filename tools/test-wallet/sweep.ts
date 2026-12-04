// Send every plain BCH coin of the mainnet test wallet back to one address, in one transaction.
//   bash scripts/test-wallet-sweep.sh --key-file <env file> --to <bitcoincash:address> --from <first receive address> [--cuba]
// --key-file  env file holding SAMPAN_TEST_BCH_PHRASE (a path relative to the current folder, or absolute)
// --to        where the coins go: a P2PKH cash address that is not one of the wallet's own
// --from      the first receive address (m/44'/145'/0'/0/0) the caller expects; the sweep is refused if the phrase differs
// --cuba      preview (alias --dry-run): print the coins, total and fee; nothing is signed or sent
// A real sweep needs SAMPAN_HANTAR_HIDUP=1 in the environment (exit 3 otherwise, nothing read or sent); with
// SAMPAN_HANTAR_KERING set (tests) the tool stops before reading the key file (exit 4). See ADR 0099.
// Walks the receive, change and defi paths until `wallet.gapLimit` unused addresses in a row, like tools/measure/funds.ts.
// Token coins are listed and left in place. In a real sweep stdout is exactly one line, the transaction id; everything
// else goes to stderr. The phrase, keys and key file content are never printed. Fee limits: config/test-wallet-sweep.json.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isValidBip39Phrase } from '../../core/keys.js';
import { hdKeysFromPhrase, signWithHdKeys, type HdKeys } from '../../core/client/session.js';
import { verifyTransaction } from '../../core/tx/verify.js';
import { deriveAddress, WALLET_PATHS } from '../../core/wallet.js';
import { outputToWire, txFromHex, txToHex } from '../../core/wire.js';
import type { ChainUtxo } from '../../server/chain/types.js';
import { walkPath } from '../measure/funds-scan.js';
import { DryRunStop, exitCodeFor, guardWalletRead, LiveBroadcastRefused } from './guard.js';
import { SECRET_KEYS, parseEnv } from './keys.js';
import type { LedgerLine } from './ledger.js';
import { checkSource, destinationLock, parseSweepSettings, planSweep, reportLines, type SweepCoin } from './sweep-plan.js';

export interface SweepChain {
  listUnspent(lockingHex: string): Promise<ChainUtxo[]>;
  historyCount(lockingHex: string): Promise<number>;
  broadcast(txHex: string): Promise<string>;
  close(): Promise<void>;
}

export interface SweepDeps {
  /** Opens the network connection; called only after the arguments, key file and --from have been checked. */
  chain: (servers: string[]) => SweepChain;
  /** Reads a file: the key file as given, config files relative to the repository root. */
  readText: (file: string) => string;
  out: (line: string) => void;
  err: (line: string) => void;
  ledger: (line: LedgerLine) => void;
  /** Environment of the wallet guard: the command line passes process.env, tests pass their own object. */
  env: NodeJS.ProcessEnv;
}

export const ROOT = path.resolve(import.meta.dirname, '../..');
const USAGE = 'usage: test-wallet-sweep.sh --key-file <env file> --to <bitcoincash:address> --from <bitcoincash:address> [--cuba]';

interface Args {
  keyFile: string;
  to: string;
  from: string;
  preview: boolean;
}

function parseArgs(argv: string[]): Args {
  const v: Partial<Record<'--key-file' | '--to' | '--from', string>> = {};
  let preview = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--cuba' || a === '--dry-run') preview = true;
    else if ((a === '--key-file' || a === '--to' || a === '--from') && i + 1 < argv.length && v[a] === undefined) v[a] = argv[++i]!;
    else throw new Error(`unexpected argument at position ${i + 1}\n${USAGE}`);
  }
  if (!v['--key-file'] || !v['--to'] || !v['--from']) throw new Error(USAGE);
  return { keyFile: v['--key-file'], to: v['--to'], from: v['--from'], preview };
}

/** Replaces every secret-looking piece of a line, so no error path can leak the phrase or the key file. */
function scrubber(secrets: string[]): (line: string) => string {
  return (line) => secrets.filter((s) => s.length >= 8).reduce((l, s) => l.split(s).join('[hidden]'), line);
}

function phraseKeys(keyText: string): { keys: HdKeys; secrets: string[] } {
  const phrase = parseEnv(keyText).get(SECRET_KEYS.bchMainnet);
  if (!phrase) throw new Error(`${SECRET_KEYS.bchMainnet} is missing from the key file`);
  if (!isValidBip39Phrase(phrase)) throw new Error(`${SECRET_KEYS.bchMainnet} in the key file is not a valid BIP39 phrase`);
  return { keys: hdKeysFromPhrase(phrase), secrets: [phrase.trim(), ...keyText.split('\n').map((l) => l.trim())] };
}

async function scan(chain: SweepChain, keys: HdKeys, gap: number): Promise<{ coins: SweepCoin[]; ownLocks: string[]; looked: string[] }> {
  const coins: SweepCoin[] = [];
  const ownLocks: string[] = [];
  const looked: string[] = [];
  for (const p of WALLET_PATHS) {
    const walked = await walkPath(async (i) => {
      const lock = deriveAddress(keys.publicKey(p, i), p, i, 'bitcoincash').lockingHex;
      ownLocks.push(lock);
      const [history, utxos] = await Promise.all([chain.historyCount(lock), chain.listUnspent(lock)]);
      for (const u of utxos) coins.push({ txid: u.txid, vout: u.vout, sats: u.sats, lockingHex: lock, path: `${p}/${i}`, ...(u.token ? { token: u.token } : {}) });
      return { used: history > 0, coins: utxos.map((u) => ({ sats: u.sats })) };
    }, gap);
    looked.push(`${p} ${walked.looked}`);
  }
  return { coins, ownLocks, looked };
}

/** Returns the exit code: 0 done, 1 refused or failed, 2 bad arguments, 3 a real sweep without SAMPAN_HANTAR_HIDUP=1, 4 a dry run stop. */
export async function run(argv: string[], deps: SweepDeps): Promise<number> {
  let scrub = (line: string): string => line;
  const err = (line: string): void => deps.err(scrub(line));
  let chain: SweepChain | undefined;
  try {
    let args: Args;
    try {
      args = parseArgs(argv);
    } catch (e) {
      err(e instanceof Error ? e.message : String(e));
      return 2;
    }
    guardWalletRead('sweep', { live: !args.preview }, deps.env); // guard:call
    let keyText: string;
    try {
      keyText = deps.readText(args.keyFile);
    } catch {
      throw new Error('cannot read the key file');
    }
    const { keys, secrets } = phraseKeys(keyText);
    scrub = scrubber(secrets);
    const first = deriveAddress(keys.publicKey('receive', 0), 'receive', 0, 'bitcoincash');
    checkSource(args.from, first.lockingHex);
    destinationLock(args.to, [first.lockingHex]);
    const settings = parseSweepSettings(deps.readText(path.join(ROOT, 'config/test-wallet-sweep.json')));
    const product = JSON.parse(deps.readText(path.join(ROOT, 'config/sampan.json'))) as { wallet: { gapLimit: number }; electrum: { servers: string[] } };

    chain = deps.chain(product.electrum.servers);
    const found = await scan(chain, keys, product.wallet.gapLimit);
    const toLock = destinationLock(args.to, found.ownLocks);
    const plan = planSweep({ coins: found.coins, toLockingHex: toLock, settings });
    const report = args.preview ? deps.out : err;
    report(`from ${first.address} (addresses looked at: ${found.looked.join(', ')})`);
    for (const line of reportLines(plan, args.to)) report(line);
    if (args.preview) {
      report('preview only: nothing was signed or sent');
      return 0;
    }

    const signed = signWithHdKeys(keys, { tx: txToHex(plan.transaction), sourceOutputs: plan.sourceOutputs.map(outputToWire), inputPaths: plan.inputPaths, userPrompt: '' });
    const vm = verifyTransaction(txFromHex(signed), plan.sourceOutputs);
    if (!vm.ok) throw new Error(`VM: ${vm.error}`);
    if (BigInt(signed.length / 2) * BigInt(settings.satsPerByte) > plan.feeSats) throw new Error('signed transaction is larger than the fee covers');
    const txid = await chain.broadcast(signed);
    deps.out(txid);
    try {
      deps.ledger({ utc: new Date().toISOString(), usd: 0, prompt: `sweep to owner: ${plan.sendSats} sats from ${plan.inputs.length} coins to ${args.to}` });
    } catch (e) {
      err(`sent, but the ledger line was not written: ${e instanceof Error ? e.message : String(e)}`);
    }
    return 0;
  } catch (e) {
    if (e instanceof LiveBroadcastRefused || e instanceof DryRunStop) {
      err(`${e.name}: ${e.message}`);
      return exitCodeFor(e);
    }
    err(e instanceof Error ? e.message : String(e));
    return 1;
  } finally {
    await chain?.close().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { ElectrumChain } = await import('../../server/chain/electrum.js');
  const { record } = await import('./ledger.js');
  const code = await run(process.argv.slice(2), {
    chain: (servers) => new ElectrumChain(servers),
    readText: (file) => readFileSync(path.resolve(file), 'utf8'),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    ledger: (line) => record(path.join(ROOT, 'state/test-ledger.jsonl'), line),
    env: process.env,
  });
  process.exitCode = code;
  setTimeout(() => process.exit(code), 100).unref();
}
