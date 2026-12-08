// Pure parts of tools/test-wallet/sweep.ts: check the addresses, build the one-output sweep transaction from every plain
// coin of the test wallet, and write the report lines. No network, no files; the CLI passes everything in.
import { encodeTransaction, hexToBin, type Output } from '@bitauth/libauth';
import { parseAddress } from '../../core/address.js';
import { BCH_DUST_SATS, P2PKH_UNLOCK_SIZE, type Tx } from '../../core/tx/types.js';

/** Values from config/test-wallet-sweep.json (the reasons are in docs/decisions/0098-test-wallet-sweep.md). */
export interface SweepSettings {
  /** Highest fee the sweep may pay, in satoshis. */
  capSats: number;
  satsPerByte: number;
  /** The sweep is refused when less than this would reach the destination. */
  minSendSats: number;
}

export function parseSweepSettings(text: string): SweepSettings {
  const raw = JSON.parse(text) as Record<string, unknown>;
  const out = {} as Record<keyof SweepSettings, number>;
  for (const k of ['capSats', 'satsPerByte', 'minSendSats'] as const) {
    const v = raw[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw new Error(`config/test-wallet-sweep.json: ${k} must be a positive whole number`);
    out[k] = v;
  }
  return out;
}

export interface SweepCoin {
  txid: string;
  vout: number;
  sats: bigint;
  lockingHex: string;
  /** Wallet path, e.g. "change/2". */
  path: string;
  token?: { category: string; amount: bigint; nft?: { capability: string; commitment: string } };
}

export interface SweepPlan {
  transaction: Tx;
  sourceOutputs: Output[];
  inputPaths: Array<{ inputIndex: number; path: string }>;
  inputs: SweepCoin[];
  tokenCoins: SweepCoin[];
  plainSats: bigint;
  feeSats: bigint;
  sendSats: bigint;
}

const P2PKH_LOCK = /^76a914[0-9a-f]{40}88ac$/;

/** Locking bytecode of the destination: a plain or token-aware P2PKH cash address that is not one of the wallet's own. */
export function destinationLock(to: string, ownLocks: Iterable<string>): string {
  const parsed = parseAddress(to, 'bitcoincash');
  if (typeof parsed === 'string') throw new Error(`--to: ${parsed}`);
  if (!P2PKH_LOCK.test(parsed.lockingHex)) throw new Error('--to must be a P2PKH address (q... or z...), not a script address');
  for (const own of ownLocks) if (own === parsed.lockingHex) throw new Error('--to is an address of the test wallet itself; nothing would leave it');
  return parsed.lockingHex;
}

/** Refuses unless --from is the first receive address of the phrase (both forms of the address are accepted). */
export function checkSource(from: string, firstReceiveLock: string): void {
  const parsed = parseAddress(from, 'bitcoincash');
  if (typeof parsed === 'string' || parsed.lockingHex !== firstReceiveLock)
    throw new Error('--from address does not match the first receive address of the phrase in the key file');
}

/** Every plain coin in, one output to `toLockingHex`; token coins stay where they are. */
export function planSweep(o: { coins: SweepCoin[]; toLockingHex: string; settings: SweepSettings }): SweepPlan {
  const inputs = o.coins.filter((c) => !c.token);
  const tokenCoins = o.coins.filter((c) => c.token);
  if (inputs.length === 0) throw new Error('the test wallet has no plain BCH coins to sweep');
  const plainSats = inputs.reduce((s, c) => s + c.sats, 0n);
  const tx = (unlock: number, value: bigint): Tx => ({
    version: 2,
    locktime: 0,
    inputs: inputs.map((c) => ({ outpointTransactionHash: hexToBin(c.txid), outpointIndex: c.vout, sequenceNumber: 0xffffffff, unlockingBytecode: new Uint8Array(unlock) })),
    outputs: [{ lockingBytecode: hexToBin(o.toLockingHex), valueSatoshis: value }],
  });
  const feeSats = BigInt(encodeTransaction(tx(P2PKH_UNLOCK_SIZE, plainSats)).length) * BigInt(o.settings.satsPerByte);
  if (feeSats > BigInt(o.settings.capSats)) throw new Error(`fee ${feeSats} sats for ${inputs.length} coins is above the cap of ${o.settings.capSats} sats`);
  const sendSats = plainSats - feeSats;
  const least = BigInt(Math.max(o.settings.minSendSats, Number(BCH_DUST_SATS)));
  if (sendSats < least) throw new Error(`only ${sendSats} sats would arrive, below the minimum of ${least} sats`);
  return {
    transaction: tx(0, sendSats),
    sourceOutputs: inputs.map((c) => ({ lockingBytecode: hexToBin(c.lockingHex), valueSatoshis: c.sats })),
    inputPaths: inputs.map((c, inputIndex) => ({ inputIndex, path: c.path })),
    inputs,
    tokenCoins,
    plainSats,
    feeSats,
    sendSats,
  };
}

/**
 * An outpoint or category shortened to its first 16 hex digits. The report never prints a full 64-digit hex string,
 * so a preview run can never be mistaken for a transaction id by a caller reading the output.
 */
export const short = (hex: string): string => `${hex.slice(0, 16)}…`;

export function reportLines(p: Pick<SweepPlan, 'inputs' | 'tokenCoins' | 'plainSats' | 'feeSats' | 'sendSats'>, to: string): string[] {
  const lines = [`plain coins: ${p.inputs.length}`];
  for (const c of p.inputs) lines.push(`  ${c.path} ${short(c.txid)}:${c.vout} ${c.sats} sats`);
  lines.push(`total: ${p.plainSats} sats`, `fee: ${p.feeSats} sats`, `to ${to}: ${p.sendSats} sats`);
  lines.push(`token coins left in place: ${p.tokenCoins.length}`);
  for (const c of p.tokenCoins) {
    const t = c.token!;
    lines.push(`  ${c.path} ${short(c.txid)}:${c.vout} category ${short(t.category)} amount ${t.amount}${t.nft ? ` nft ${t.nft.capability}` : ''} ${c.sats} sats`);
  }
  return lines;
}
