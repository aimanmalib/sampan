// Pure parts of tools/test-wallet/sweep-tokens.ts: check the token-aware destination, build the transaction that moves
// every token coin of the test wallet (fungible, NFT, known or unknown category) plus the fewest plain coins that pay
// for it, and write the summary lines. No network, no files; the CLI passes everything in. Reasons: ADR 0100.
import { encodeTransaction, hexToBin, type Output } from '@bitauth/libauth';
import { parseAddress } from '../../core/address.js';
import { P2PKH_UNLOCK_SIZE, type Tx } from '../../core/tx/types.js';
import { formatUnits } from '../../core/wallet.js';
import { destinationLock, parseSweepSettings, short, type SweepCoin, type SweepSettings } from './sweep-plan.js';

/** config/test-wallet-sweep.json, plus the satoshis each token output carries. */
export interface TokenSweepSettings extends SweepSettings {
  tokenOutputSats: number;
}

export function parseTokenSweepSettings(text: string): TokenSweepSettings {
  const base = parseSweepSettings(text);
  const v = (JSON.parse(text) as Record<string, unknown>).tokenOutputSats;
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw new Error('config/test-wallet-sweep.json: tokenOutputSats must be a positive whole number');
  return { ...base, tokenOutputSats: v };
}

/** Token names the report may use: symbol and decimals per category, from config/sampan.json `tokens`. */
export type KnownTokens = Record<string, { symbol: string; category: string; decimals: number }>;

/** Locking bytecode of a token-aware P2PKH destination (z...) that is not one of the wallet's own. */
export function tokenDestinationLock(to: string, ownLocks: Iterable<string>): string {
  const parsed = parseAddress(to, 'bitcoincash');
  if (typeof parsed !== 'string' && !parsed.tokenAware) throw new Error('--to must be a token-aware address (z...); a plain q... address is not meant to receive tokens');
  return destinationLock(to, ownLocks);
}

type Capability = 'none' | 'mutable' | 'minting';
const CAPABILITIES: readonly string[] = ['none', 'mutable', 'minting'];

/** One output of the plan, as the summary describes it. */
export type TokenOut = { kind: 'fungible'; category: string; amount: bigint } | { kind: 'nft'; category: string; capability: Capability; commitment: string };

export interface TokenSweepPlan {
  transaction: Tx;
  sourceOutputs: Output[];
  inputPaths: Array<{ inputIndex: number; path: string }>;
  tokenCoins: SweepCoin[];
  plainCoins: SweepCoin[];
  outs: TokenOut[];
  inputSats: bigint;
  feeSats: bigint;
  /** Satoshis that reach the destination: every output together. */
  sendSats: bigint;
}

/** One output per fungible category (amounts added up) and one per NFT, in the order the coins were found. */
function tokenOuts(coins: SweepCoin[]): TokenOut[] {
  const fungible = new Map<string, bigint>();
  const nfts: TokenOut[] = [];
  for (const c of coins) {
    const t = c.token!;
    const category = t.category.toLowerCase();
    if (t.amount > 0n) fungible.set(category, (fungible.get(category) ?? 0n) + t.amount);
    if (t.nft) {
      if (!CAPABILITIES.includes(t.nft.capability)) throw new Error(`coin ${short(c.txid)}:${c.vout} has an NFT of unknown capability`);
      nfts.push({ kind: 'nft', category, capability: t.nft.capability as Capability, commitment: t.nft.commitment.toLowerCase() });
    }
  }
  return [...[...fungible].map(([category, amount]): TokenOut => ({ kind: 'fungible', category, amount })), ...nfts];
}

const toOutput = (o: TokenOut, lockingHex: string, sats: bigint): Output => ({
  lockingBytecode: hexToBin(lockingHex),
  valueSatoshis: sats,
  token:
    o.kind === 'fungible'
      ? { category: hexToBin(o.category), amount: o.amount }
      : { category: hexToBin(o.category), amount: 0n, nft: { capability: o.capability, commitment: hexToBin(o.commitment) } },
});

const sourceOf = (c: SweepCoin): Output => ({
  lockingBytecode: hexToBin(c.lockingHex),
  valueSatoshis: c.sats,
  ...(c.token
    ? {
        token: {
          category: hexToBin(c.token.category.toLowerCase()),
          amount: c.token.amount,
          ...(c.token.nft ? { nft: { capability: c.token.nft.capability as Capability, commitment: hexToBin(c.token.nft.commitment) } } : {}),
        },
      }
    : {}),
});

/**
 * Every token coin in; plain coins added largest first only until they pay for `tokenOutputSats` per output and the
 * fee. What is left over goes to the first output, so nothing comes back to the wallet; unused plain coins stay.
 */
export function planTokenSweep(o: { coins: SweepCoin[]; toLockingHex: string; settings: TokenSweepSettings }): TokenSweepPlan {
  const tokenCoins = o.coins.filter((c) => c.token);
  if (tokenCoins.length === 0) throw new Error('the test wallet has no token coins to sweep');
  const plain = o.coins.filter((c) => !c.token).sort((a, b) => (b.sats > a.sats ? 1 : b.sats < a.sats ? -1 : 0));
  const outs = tokenOuts(tokenCoins);
  const perOutput = BigInt(o.settings.tokenOutputSats);
  const outputSats = perOutput * BigInt(outs.length);
  const tx = (inputs: SweepCoin[], unlock: number, first: bigint): Tx => ({
    version: 2,
    locktime: 0,
    inputs: inputs.map((c) => ({ outpointTransactionHash: hexToBin(c.txid), outpointIndex: c.vout, sequenceNumber: 0xffffffff, unlockingBytecode: new Uint8Array(unlock) })),
    outputs: outs.map((out, i) => toOutput(out, o.toLockingHex, i === 0 ? first : perOutput)),
  });
  for (let used = 0; used <= plain.length; used++) {
    const inputs = [...tokenCoins, ...plain.slice(0, used)];
    const inputSats = inputs.reduce((s, c) => s + c.sats, 0n);
    const feeSats = BigInt(encodeTransaction(tx(inputs, P2PKH_UNLOCK_SIZE, perOutput)).length) * BigInt(o.settings.satsPerByte);
    if (feeSats > BigInt(o.settings.capSats)) throw new Error(`fee ${feeSats} sats for ${inputs.length} coins is above the cap of ${o.settings.capSats} sats`);
    if (inputSats < outputSats + feeSats) continue;
    const sendSats = inputSats - feeSats;
    return {
      transaction: tx(inputs, 0, perOutput + sendSats - outputSats),
      sourceOutputs: inputs.map(sourceOf),
      inputPaths: inputs.map((c, inputIndex) => ({ inputIndex, path: c.path })),
      tokenCoins,
      plainCoins: plain.slice(0, used),
      outs,
      inputSats,
      feeSats,
      sendSats,
    };
  }
  const have = o.coins.reduce((s, c) => s + c.sats, 0n);
  throw new Error(`not enough plain BCH to carry the tokens: ${outs.length} outputs of ${perOutput} sats plus the fee need more than the ${have} sats in the wallet`);
}

/** Summary of a plan: coin counts, one line per output, totals. No full 64-digit hex string, no transaction id. */
export function tokenReportLines(p: TokenSweepPlan, known: KnownTokens, to: string): string[] {
  const names = new Map(Object.values(known).map((t) => [t.category.toLowerCase(), t]));
  const lines = [`token coins: ${p.tokenCoins.length}`, `plain coins used for the fee: ${p.plainCoins.length}`];
  for (const out of p.outs) {
    const t = names.get(out.category);
    if (out.kind === 'nft') lines.push(`  nft ${out.capability} category ${short(out.category)}`);
    else lines.push(t ? `  ${t.symbol} ${formatUnits(out.amount, t.decimals)}` : `  category ${short(out.category)} amount ${out.amount}`);
  }
  lines.push(`total: ${p.inputSats} sats`, `fee: ${p.feeSats} sats`, `to ${to}: ${p.sendSats} sats in ${p.outs.length} outputs`);
  return lines;
}
