// Send every token coin of the mainnet test wallet (fungible tokens, NFTs, any category) to one token-aware address.
//   node --import tsx tools/test-wallet/sweep-tokens.ts --key-file <env file> --from <first receive address> --to <bitcoincash:z...> [--cuba]
// --key-file  env file holding SAMPAN_TEST_BCH_PHRASE (a path relative to the current folder, or absolute)
// --from      the first receive address (m/44'/145'/0'/0/0, q... or z... form); the sweep is refused if the phrase differs
// --to        a token-aware P2PKH address (z...) that is not one of the wallet's own
// --cuba      preview (alias --dry-run): build, sign and check the transaction in the VM, print a summary, send nothing
// A real sweep needs SAMPAN_HANTAR_HIDUP=1 in the environment (exit 3 otherwise, nothing read or sent); with
// SAMPAN_HANTAR_KERING set (tests) the tool stops before reading the key file (exit 4). See ADR 0099 and ADR 0100.
// One output per fungible category and one per NFT, each holding tokenOutputSats (config/test-wallet-sweep.json); the
// largest plain coins pay for them and the fee, the rest stays for the plain sweep (tools/test-wallet/sweep.ts).
// Inputs are signed one by one over the full libauth outputs (NFT included), never through core/wire.ts.
// In a real sweep stdout is exactly one line, the transaction id; everything else goes to stderr.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { signP2pkhInputs } from '../../core/tx/sign.js';
import { verifyTransaction } from '../../core/tx/verify.js';
import { deriveAddress, splitPath } from '../../core/wallet.js';
import { txToHex } from '../../core/wire.js';
import { guardWalletRead } from './guard.js';
import { checkSource } from './sweep-plan.js';
import { parseTokenSweepSettings, planTokenSweep, tokenDestinationLock, tokenReportLines, type KnownTokens } from './sweep-tokens-plan.js';
import { failed, parseArgs, phraseKeys, readKeyFile, ROOT, runCli, scan, scrubber, type SweepChain, type SweepDeps } from './sweep.js';

const USAGE = 'usage: sweep-tokens.ts --key-file <env file> --from <bitcoincash:address> --to <bitcoincash:z...> [--cuba]';

interface Product {
  wallet: { gapLimit: number };
  electrum: { servers: string[] };
  tokens: KnownTokens;
}

/** Returns the exit code: 0 done, 1 refused or failed, 2 bad arguments, 3 a real sweep without SAMPAN_HANTAR_HIDUP=1, 4 a dry run stop. */
export async function run(argv: string[], deps: SweepDeps): Promise<number> {
  let scrub = (line: string): string => line;
  const err = (line: string): void => deps.err(scrub(line));
  let chain: SweepChain | undefined;
  try {
    let args: ReturnType<typeof parseArgs>;
    try {
      args = parseArgs(argv, USAGE);
    } catch (e) {
      err(e instanceof Error ? e.message : String(e));
      return 2;
    }
    guardWalletRead('sweep-tokens', { live: !args.preview }, deps.env); // guard:call
    const wallet = phraseKeys(readKeyFile(deps, args.keyFile));
    scrub = scrubber(wallet.secrets);
    const first = deriveAddress(wallet.keys.publicKey('receive', 0), 'receive', 0, 'bitcoincash');
    checkSource(args.from, first.lockingHex);
    tokenDestinationLock(args.to, [first.lockingHex]);
    const settings = parseTokenSweepSettings(deps.readText(path.join(ROOT, 'config/test-wallet-sweep.json')));
    const product = JSON.parse(deps.readText(path.join(ROOT, 'config/sampan.json'))) as Product;

    chain = deps.chain(product.electrum.servers);
    const found = await scan(chain, wallet.keys, product.wallet.gapLimit);
    const plan = planTokenSweep({ coins: found.coins, toLockingHex: tokenDestinationLock(args.to, found.ownLocks), settings });
    let signed = plan.transaction;
    for (const { inputIndex, path: coinPath } of plan.inputPaths) signed = signP2pkhInputs(signed, plan.sourceOutputs, [inputIndex], wallet.keys.privateKey(...splitPath(coinPath)));
    const vm = verifyTransaction(signed, plan.sourceOutputs);
    if (!vm.ok) throw new Error(`VM: ${vm.error}`);
    const hex = txToHex(signed);
    if (BigInt(hex.length / 2) * BigInt(settings.satsPerByte) > plan.feeSats) throw new Error('signed transaction is larger than the fee covers');

    const report = args.preview ? deps.out : err;
    report(`from ${first.address} (addresses looked at: ${found.looked.join(', ')})`);
    for (const line of tokenReportLines(plan, product.tokens, args.to)) report(line);
    if (args.preview) {
      report('preview only: signed and checked, nothing was sent');
      return 0;
    }
    const txid = await chain.broadcast(hex);
    deps.out(txid);
    try {
      deps.ledger({ utc: new Date().toISOString(), usd: 0, prompt: `sweep tokens to owner: ${plan.outs.length} outputs, ${plan.sendSats} sats from ${plan.sourceOutputs.length} coins to ${args.to}` });
    } catch (e) {
      err(`sent, but the ledger line was not written: ${e instanceof Error ? e.message : String(e)}`);
    }
    return 0;
  } catch (e) {
    return failed(e, err);
  } finally {
    await chain?.close().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCli(run);
}
