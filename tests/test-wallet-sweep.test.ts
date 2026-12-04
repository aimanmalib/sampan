// The sweep tool (tools/test-wallet/sweep.ts) against a fake chain: no network, the public BIP39 test vector phrase.
import { binToHex, encodeCashAddress, encodeLockingBytecodeP2pkh, encodePrivateKeyWif, hexToBin } from '@bitauth/libauth';
import { describe, expect, it } from 'vitest';
import { FAKE_WALLET_PHRASE } from '../core/client/fake-wallet.js';
import { hdKeysFromPhrase } from '../core/client/session.js';
import { verifyTransaction } from '../core/tx/verify.js';
import { deriveAddress, type WalletPath } from '../core/wallet.js';
import { txFromHex } from '../core/wire.js';
import type { ChainUtxo } from '../server/chain/types.js';
import { SECRET_KEYS } from '../tools/test-wallet/keys.js';
import type { LedgerLine } from '../tools/test-wallet/ledger.js';
import { run, type SweepChain } from '../tools/test-wallet/sweep.js';
import { planSweep } from '../tools/test-wallet/sweep-plan.js';

const keys = hdKeysFromPhrase(FAKE_WALLET_PHRASE);
const addr = (p: WalletPath, i: number) => deriveAddress(keys.publicKey(p, i), p, i, 'bitcoincash');
const FROM = addr('receive', 0).address;
// Someone else's address: a P2PKH with a made-up key hash (no key of the swept phrase).
const OTHER = new Uint8Array(20).fill(7);
const TO = { address: encodeCashAddress({ prefix: 'bitcoincash', type: 'p2pkh', payload: OTHER }).address, lockingHex: binToHex(encodeLockingBytecodeP2pkh(OTHER)) };
const SCRIPT_ADDRESS = encodeCashAddress({ prefix: 'bitcoincash', type: 'p2sh', payload: OTHER }).address;
const KEY_FILE = '/keys/test.env';
const TXID = 'cd'.repeat(32);
/** One env line holding the phrase, as the key file stores it. */
const phraseLine = (phrase: string): string => [SECRET_KEYS.bchMainnet, JSON.stringify(phrase)].join('=');
const CAT = 'ef'.repeat(32);

// Frozen config fixtures: the tool reads its limits from config, so the tests pin their own values.
const SETTINGS = { capSats: 20000, satsPerByte: 1, minSendSats: 10000 };
const PRODUCT = { wallet: { gapLimit: 20 }, electrum: { servers: ['fake'] } };

const utxo = (n: number, sats: bigint, token?: ChainUtxo['token']): ChainUtxo => ({ txid: n.toString(16).padStart(2, '0').repeat(32), vout: n % 3, sats, height: 900_000, ...(token ? { token } : {}) });

interface Book {
  [path: string]: { history?: number; utxos?: ChainUtxo[] };
}

function fakeChain(book: Book, fail?: string) {
  const byLock = new Map(
    Object.entries(book).map(([p, v]) => {
      const [name, index] = p.split('/');
      return [addr(name as WalletPath, Number(index)).lockingHex, v];
    }),
  );
  const calls = { chains: 0, listUnspent: 0, historyCount: 0, broadcast: [] as string[], closed: 0, servers: [] as string[] };
  const chain: SweepChain = {
    listUnspent: async (lock) => {
      calls.listUnspent++;
      if (fail) throw new Error(fail);
      return byLock.get(lock)?.utxos ?? [];
    },
    historyCount: async (lock) => {
      calls.historyCount++;
      const e = byLock.get(lock);
      return e ? (e.history ?? (e.utxos?.length ? 1 : 0)) : 0;
    },
    broadcast: async (hex) => {
      calls.broadcast.push(hex);
      return TXID;
    },
    close: async () => {
      calls.closed++;
    },
  };
  return { chain, calls };
}

const isPreview = (argv: string[]) => argv.includes('--cuba') || argv.includes('--dry-run');

// The guard environment is an injected object, never process.env: a real sweep on the fake chain is given
// SAMPAN_HANTAR_HIDUP=1, a preview nothing (ADR 0099).
async function sweep(argv: string[], o: { book?: Book; keyText?: string; settings?: object; fail?: string; env?: NodeJS.ProcessEnv } = {}) {
  const { chain, calls } = fakeChain(o.book ?? {}, o.fail);
  let reads = 0;
  const out: string[] = [];
  const err: string[] = [];
  const ledger: LedgerLine[] = [];
  const files: Record<string, string> = {
    [KEY_FILE]: o.keyText ?? `# test\n${phraseLine(FAKE_WALLET_PHRASE)}\n`,
    'config/test-wallet-sweep.json': JSON.stringify(o.settings ?? SETTINGS),
    'config/sampan.json': JSON.stringify(PRODUCT),
  };
  const code = await run(argv, {
    chain: (servers) => {
      calls.chains++;
      calls.servers = servers;
      return chain;
    },
    readText: (file) => {
      reads++;
      const hit = Object.entries(files).find(([k]) => file === k || file.endsWith(`/${k}`));
      if (!hit) throw new Error(`ENOENT: ${file}`);
      return hit[1];
    },
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ledger: (l) => ledger.push(l),
    env: o.env ?? (isPreview(argv) ? {} : { SAMPAN_HANTAR_HIDUP: '1' }),
  });
  return { code, out, err, ledger, calls, reads, all: [...out, ...err].join('\n') };
}

const ARGS = ['--key-file', KEY_FILE, '--to', TO.address, '--from', FROM];

// receive/0 used without coins, receive/7 past a gap of six, change/2, defi/0, one token coin on receive/7.
const BOOK: Book = {
  'receive/0': { history: 2 },
  'receive/7': { utxos: [utxo(1, 1_000_000n), utxo(2, 1000n, { category: CAT, amount: 150n })] },
  'change/2': { utxos: [utxo(3, 400_000n)] },
  'defi/0': { utxos: [utxo(4, 60_000n), utxo(5, 5_000n, { category: CAT, amount: 0n, nft: { capability: 'none', commitment: '' } })] },
};
const PLAIN = 1_000_000n + 400_000n + 60_000n;

const SECRET_FORMS = (() => {
  const words = FAKE_WALLET_PHRASE.split(' ');
  const forms = [FAKE_WALLET_PHRASE, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)];
  for (const p of ['receive', 'change', 'defi'] as const)
    for (const i of [0, 1, 2, 7]) {
      const k = keys.privateKey(p, i);
      forms.push(binToHex(k), encodePrivateKeyWif(k, 'mainnet'));
    }
  return [...new Set(forms)];
})();
const expectNoSecret = (text: string) => {
  for (const s of SECRET_FORMS) expect(text.includes(s), `output contains a secret form (${s.length} chars)`).toBe(false);
};

describe('test wallet sweep', () => {
  it('(a) refuses when --from is not the first receive address of the phrase, before any network call', async () => {
    const r = await sweep(['--key-file', KEY_FILE, '--to', TO.address, '--from', addr('receive', 1).address], { book: BOOK });
    expect(r.code).not.toBe(0);
    expect(r.err.join('\n')).toMatch(/address does not match/);
    expect(r.calls.broadcast).toHaveLength(0);
    expect(r.calls.listUnspent).toBe(0);
    expect(r.ledger).toHaveLength(0);
    expectNoSecret(r.all);
  });

  it('accepts the token-aware form of the --from address', async () => {
    const r = await sweep(['--key-file', KEY_FILE, '--to', TO.address, '--from', addr('receive', 0).tokenAddress, '--cuba'], { book: BOOK });
    expect(r.code).toBe(0);
  });

  it('(b) --cuba prints coins, total and fee, signs and sends nothing, and never prints a 64-digit hex string', async () => {
    for (const flag of ['--cuba', '--dry-run']) {
      const r = await sweep([...ARGS, flag], { book: BOOK });
      expect(r.code).toBe(0);
      const text = r.out.join('\n');
      expect(text).toMatch(/plain coins: 3/);
      expect(text).toMatch(new RegExp(`total: ${PLAIN} sats`));
      expect(text).toMatch(/fee: [0-9]+ sats/);
      expect(text).toMatch(/token coins left in place: 2/);
      expect(text).toMatch(/nothing was signed or sent/);
      expect(r.calls.broadcast).toHaveLength(0);
      expect(r.ledger).toHaveLength(0);
      expect(r.all).not.toMatch(/[0-9a-f]{64}/i);
      expect(r.calls.closed).toBe(1);
      expectNoSecret(r.all);
    }
  });

  it('(c)(d) sweeps every plain coin across the gap and all paths into one P2PKH output; tokens stay; stdout is only the txid', async () => {
    const r = await sweep(ARGS, { book: BOOK });
    expect(r.err.join('\n')).not.toMatch(/fee .* above|refuse/);
    expect(r.code).toBe(0);
    expect(`${r.out.join('\n')}\n`).toMatch(/^[0-9a-f]{64}\n$/);
    expect(r.calls.broadcast).toHaveLength(1);
    expect(r.calls.servers).toEqual(['fake']);
    const tx = txFromHex(r.calls.broadcast[0]!);
    const inputs = tx.inputs.map((i) => `${binToHex(i.outpointTransactionHash)}:${i.outpointIndex}`).sort();
    const plain = [BOOK['receive/7']!.utxos![0]!, BOOK['change/2']!.utxos![0]!, BOOK['defi/0']!.utxos![0]!];
    expect(inputs).toEqual(plain.map((u) => `${u.txid}:${u.vout}`).sort());
    expect(tx.outputs).toHaveLength(1);
    expect(binToHex(tx.outputs[0]!.lockingBytecode)).toBe(TO.lockingHex);
    expect(binToHex(tx.outputs[0]!.lockingBytecode)).toMatch(/^76a914[0-9a-f]{40}88ac$/);
    const fee = PLAIN - tx.outputs[0]!.valueSatoshis;
    expect(fee).toBeGreaterThan(0n);
    expect(fee).toBeLessThanOrEqual(BigInt(SETTINGS.capSats));
    expect(BigInt(r.calls.broadcast[0]!.length / 2)).toBeLessThanOrEqual(fee);
    const locks = [addr('receive', 7), addr('change', 2), addr('defi', 0)];
    const sources = tx.inputs.map((i) => {
      const k = plain.findIndex((u) => u.txid === binToHex(i.outpointTransactionHash));
      return { lockingBytecode: hexToBin(locks[k]!.lockingHex), valueSatoshis: plain[k]!.sats };
    });
    expect(verifyTransaction(tx, sources)).toEqual({ ok: true });
    expect(r.ledger).toHaveLength(1);
    expect(r.ledger[0]!.usd).toBe(0);
    expect(r.ledger[0]!.prompt).toMatch(/^sweep to owner/);
    expect(r.err.join('\n')).not.toMatch(/[0-9a-f]{64}/);
    expectNoSecret(r.all);
  });

  it('does not see a coin after more unused addresses than the gap limit', async () => {
    const r = await sweep([...ARGS, '--cuba'], { book: { ...BOOK, 'change/30': { utxos: [utxo(9, 70_000n)] } } });
    expect(r.out.join('\n')).toMatch(/plain coins: 3/);
  });

  it('refuses a destination of the wallet itself, a broken or script address', async () => {
    for (const to of [FROM, addr('change', 2).address, addr('defi', 0).tokenAddress, 'bitcoincash:qqqqqq', 'bchtest:qqyuz8zh06c8h39guuedjpfvnlvjeg394ucvfe6ltt', SCRIPT_ADDRESS]) {
      const r = await sweep(['--key-file', KEY_FILE, '--to', to, '--from', FROM], { book: BOOK });
      expect(r.code, to).not.toBe(0);
      expect(r.calls.broadcast).toHaveLength(0);
      expectNoSecret(r.all);
    }
  });

  it('refuses a fee above capSats, too little to send, and a wallet with only token coins', async () => {
    const cap = await sweep(ARGS, { book: BOOK, settings: { ...SETTINGS, capSats: 100 } });
    expect(cap.code).toBe(1);
    expect(cap.err.join('\n')).toMatch(/above the cap/);
    const small = await sweep(ARGS, { book: { 'receive/0': { utxos: [utxo(1, 5_000n)] } } });
    expect(small.code).toBe(1);
    expect(small.err.join('\n')).toMatch(/below the minimum/);
    const tokens = await sweep(ARGS, { book: { 'receive/0': { utxos: [utxo(2, 1000n, { category: CAT, amount: 5n })] } } });
    expect(tokens.code).toBe(1);
    expect(tokens.err.join('\n')).toMatch(/no plain BCH/);
    for (const r of [cap, small, tokens]) {
      expect(r.calls.broadcast).toHaveLength(0);
      expectNoSecret(r.all);
    }
  });

  it('(e) never prints the phrase, keys or key file on any failure path', async () => {
    const cases = [
      await sweep(ARGS, { book: BOOK, fail: `socket closed while sending ${FAKE_WALLET_PHRASE}` }),
      await sweep(ARGS, { keyText: 'OTHER=1\n' }),
      await sweep(ARGS, { keyText: `${phraseLine(`${FAKE_WALLET_PHRASE} abandon`)}\n` }),
      await sweep(['--key-file', '/missing.env', '--to', TO.address, '--from', FROM]),
      await sweep(['--to', TO.address, '--from', FROM, FAKE_WALLET_PHRASE]),
      await sweep([...ARGS, '--cuba'], { settings: { capSats: 'x' } }),
    ];
    for (const r of cases) {
      expect(r.code).not.toBe(0);
      expect(r.calls.broadcast).toHaveLength(0);
      expect(r.out).toEqual([]);
      expectNoSecret(r.all);
    }
    expect(cases[1]!.err.join('\n')).toMatch(/missing from the key file/);
    expect(cases[2]!.err.join('\n')).toMatch(/not a valid BIP39 phrase/);
    expect(cases[4]!.code).toBe(2);
  });
});

describe('planSweep', () => {
  it('sizes the fee from the transaction with one 100-byte unlock per input', () => {
    const coins = [1, 2, 3].map((n) => ({ txid: utxo(n, 0n).txid, vout: 0, sats: 50_000n, lockingHex: addr('receive', n).lockingHex, path: `receive/${n}` }));
    const plan = planSweep({ coins, toLockingHex: TO.lockingHex, settings: { ...SETTINGS, satsPerByte: 2 } });
    // version 4 + input count 1 + 3 × (36 outpoint + 1 length + 100 unlock + 4 sequence) + output count 1 + (8 + 1 + 25) + locktime 4
    expect(plan.feeSats).toBe(2n * BigInt(4 + 1 + 3 * 141 + 1 + 34 + 4));
    expect(plan.sendSats).toBe(150_000n - plan.feeSats);
  });
});

// The wallet guard in run() (ADR 0099): named "wallet guard sweep" so the mutation check can select it.
describe('wallet guard sweep', () => {
  const untouched = (r: Awaited<ReturnType<typeof sweep>>) => {
    expect(r.reads).toBe(0);
    expect(r.calls.chains).toBe(0);
    expect(r.calls.broadcast).toHaveLength(0);
    expect(r.ledger).toHaveLength(0);
    expect(r.out).toEqual([]);
  };

  it('refuses a real sweep without SAMPAN_HANTAR_HIDUP=1 before reading the key file (exit 3)', async () => {
    // The live check comes first, so the dry run switch alone does not turn a real sweep into a dry stop.
    for (const env of [{}, { SAMPAN_HANTAR_HIDUP: 'true' }, { SAMPAN_HANTAR_HIDUP: '0' }, { SAMPAN_HANTAR_KERING: '1' }]) {
      const r = await sweep(ARGS, { book: BOOK, env });
      expect(r.code).toBe(3);
      expect(r.err.join('\n')).toMatch(/^LiveBroadcastRefused: sweep .*SAMPAN_HANTAR_HIDUP=1/);
      untouched(r);
    }
  });

  it('stops before reading the key file when SAMPAN_HANTAR_KERING is set, live or preview (exit 4)', async () => {
    const cases: [NodeJS.ProcessEnv, string[]][] = [
      [{ SAMPAN_HANTAR_KERING: '1' }, [...ARGS, '--cuba']],
      [{ SAMPAN_HANTAR_KERING: '1' }, [...ARGS, '--dry-run']],
      [{ SAMPAN_HANTAR_KERING: '1', SAMPAN_HANTAR_HIDUP: '1' }, [...ARGS, '--cuba']],
      [{ SAMPAN_HANTAR_KERING: '1', SAMPAN_HANTAR_HIDUP: '1' }, ARGS],
    ];
    for (const [env, argv] of cases) {
      const r = await sweep(argv, { book: BOOK, env });
      expect(r.code, JSON.stringify({ env, argv })).toBe(4);
      expect(r.err.join('\n')).toMatch(/^DryRunStop: sweep: SAMPAN_HANTAR_KERING is set, stopped before reading wallet keys/);
      untouched(r);
    }
  });

  it('a preview needs no SAMPAN_HANTAR_HIDUP and still prints the plan', async () => {
    const r = await sweep([...ARGS, '--cuba'], { book: BOOK, env: {} });
    expect(r.code).toBe(0);
    expect(r.out.join('\n')).toMatch(/nothing was signed or sent/);
    expect(r.calls.broadcast).toHaveLength(0);
  });

  it('bad arguments stay exit 2 whatever the guard environment', async () => {
    for (const env of [{}, { SAMPAN_HANTAR_KERING: '1' }]) expect((await sweep(['--to', TO.address], { env })).code).toBe(2);
  });
});
