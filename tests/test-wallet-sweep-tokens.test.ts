// The token sweep tool (tools/test-wallet/sweep-tokens.ts) against a fake chain: no network, the public BIP39 test
// vector phrase, frozen config fixtures (categories made up here, not the product's).
import { binToHex, encodeCashAddress, encodeLockingBytecodeP2pkh, encodePrivateKeyWif, hexToBin, type Output } from '@bitauth/libauth';
import { describe, expect, it } from 'vitest';
import { FAKE_WALLET_PHRASE } from '../core/client/fake-wallet.js';
import { hdKeysFromPhrase } from '../core/client/session.js';
import { verifyTransaction } from '../core/tx/verify.js';
import { deriveAddress, type WalletPath } from '../core/wallet.js';
import { txFromHex } from '../core/wire.js';
import type { ChainUtxo } from '../server/chain/types.js';
import { SECRET_KEYS } from '../tools/test-wallet/keys.js';
import type { LedgerLine } from '../tools/test-wallet/ledger.js';
import type { SweepChain } from '../tools/test-wallet/sweep.js';
import { run } from '../tools/test-wallet/sweep-tokens.js';
import { parseTokenSweepSettings } from '../tools/test-wallet/sweep-tokens-plan.js';

const keys = hdKeysFromPhrase(FAKE_WALLET_PHRASE);
const addr = (p: WalletPath, i: number) => deriveAddress(keys.publicKey(p, i), p, i, 'bitcoincash');
const FROM = addr('receive', 0).address;
const OTHER = new Uint8Array(20).fill(7);
const cash = (type: 'p2pkh' | 'p2pkhWithTokens' | 'p2shWithTokens') => encodeCashAddress({ prefix: 'bitcoincash', type, payload: OTHER }).address;
const TO = { address: cash('p2pkhWithTokens'), lockingHex: binToHex(encodeLockingBytecodeP2pkh(OTHER)) };
const KEY_FILE = '/keys/test.env';
const TXID = 'cd'.repeat(32);
const phraseLine = (phrase: string): string => [SECRET_KEYS.bchMainnet, JSON.stringify(phrase)].join('=');

const PUSD = 'a1'.repeat(32);
const MUSD = 'b2'.repeat(32);
const STRANGE = 'c3'.repeat(32);
const OTHER_NFT = 'd4'.repeat(32);
const SETTINGS = { capSats: 20000, satsPerByte: 1, minSendSats: 10000, tokenOutputSats: 1000 };
const PRODUCT = {
  wallet: { gapLimit: 20 },
  electrum: { servers: ['fake'] },
  tokens: { PUSD: { symbol: 'PUSD', category: PUSD.toUpperCase(), decimals: 2 }, MUSD: { symbol: 'MUSD', category: MUSD, decimals: 2 } },
};

const utxo = (n: number, sats: bigint, token?: ChainUtxo['token']): ChainUtxo => ({ txid: n.toString(16).padStart(2, '0').repeat(32), vout: n % 3, sats, height: 900_000, ...(token ? { token } : {}) });

type Book = Record<string, ChainUtxo[]>;

// Token coins of 800 sats each: five of them cannot carry four outputs of 1000 sats, so one plain coin is needed.
const BOOK: Book = {
  'receive/0': [utxo(1, 800n, { category: PUSD, amount: 846n }), utxo(2, 800n, { category: MUSD, amount: 100n }), utxo(3, 30_000n)],
  'change/1': [utxo(4, 800n, { category: MUSD, amount: 50n }), utxo(5, 800n, { category: STRANGE, amount: 5n, nft: { capability: 'mutable', commitment: 'beef' } })],
  'defi/0': [utxo(6, 800n, { category: STRANGE, amount: 777n }), utxo(7, 800n, { category: OTHER_NFT, amount: 0n, nft: { capability: 'none', commitment: '' } })],
  'receive/9': [utxo(8, 50_000n), utxo(9, 5_000n)],
};

function fakeChain(book: Book, fail?: string) {
  const byLock = new Map(Object.entries(book).map(([p, v]) => [addr(p.split('/')[0] as WalletPath, Number(p.split('/')[1])).lockingHex, v]));
  const calls = { chains: 0, listUnspent: 0, broadcast: [] as string[], closed: 0 };
  const chain: SweepChain = {
    listUnspent: async (lock) => {
      calls.listUnspent++;
      if (fail) throw new Error(fail);
      return byLock.get(lock) ?? [];
    },
    historyCount: async (lock) => (byLock.get(lock)?.length ? 1 : 0),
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

// The guard environment is an injected object (ADR 0099): a real sweep on the fake chain gets SAMPAN_HANTAR_HIDUP=1.
async function sweep(argv: string[], o: { book?: Book; keyText?: string; settings?: object; fail?: string; env?: NodeJS.ProcessEnv } = {}) {
  const { chain, calls } = fakeChain(o.book ?? BOOK, o.fail);
  const reads: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const ledger: LedgerLine[] = [];
  const files: Record<string, string> = {
    [KEY_FILE]: o.keyText ?? `# test\n${phraseLine(FAKE_WALLET_PHRASE)}\n`,
    'config/test-wallet-sweep.json': JSON.stringify(o.settings ?? SETTINGS),
    'config/sampan.json': JSON.stringify(PRODUCT),
  };
  const code = await run(argv, {
    chain: () => {
      calls.chains++;
      return chain;
    },
    readText: (file) => {
      reads.push(file);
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

const ARGS = ['--key-file', KEY_FILE, '--from', FROM, '--to', TO.address];

const SECRET_FORMS = (() => {
  const words = FAKE_WALLET_PHRASE.split(' ');
  const forms = [FAKE_WALLET_PHRASE, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)];
  for (const [p, i] of [['receive', 0], ['change', 1], ['defi', 0], ['receive', 9]] as const) {
    const k = keys.privateKey(p, i);
    forms.push(binToHex(k), encodePrivateKeyWif(k, 'mainnet'));
  }
  return forms;
})();
const expectNoSecret = (text: string) => {
  for (const s of SECRET_FORMS) expect(text.includes(s), `output contains a secret form (${s.length} chars)`).toBe(false);
};

/** Source outputs of a broadcast transaction, rebuilt from the book (token and NFT fields in full). */
function sourcesOf(tx: ReturnType<typeof txFromHex>): Output[] {
  const all = Object.entries(BOOK).flatMap(([p, us]) => us.map((u) => ({ u, lock: addr(p.split('/')[0] as WalletPath, Number(p.split('/')[1])).lockingHex })));
  return tx.inputs.map((i) => {
    const { u, lock } = all.find(({ u }) => u.txid === binToHex(i.outpointTransactionHash) && u.vout === i.outpointIndex)!;
    const t = u.token;
    return {
      lockingBytecode: hexToBin(lock),
      valueSatoshis: u.sats,
      ...(t ? { token: { category: hexToBin(t.category), amount: t.amount, ...(t.nft ? { nft: { capability: t.nft.capability as 'none', commitment: hexToBin(t.nft.commitment) } } : {}) } } : {}),
    };
  });
}

describe('test wallet token sweep', () => {
  it('(a)(e) spends every token coin and the one largest plain coin, one output per category and per NFT, VM valid; stdout is only the txid', async () => {
    const r = await sweep(ARGS);
    expect(r.err.join('\n')).not.toMatch(/refuse|above|not enough/);
    expect(r.code).toBe(0);
    expect(`${r.out.join('\n')}\n`).toMatch(/^[0-9a-f]{64}\n$/);
    expect(r.out).toEqual([TXID]);
    expect(r.calls.broadcast).toHaveLength(1);
    const tx = txFromHex(r.calls.broadcast[0]!);
    const spent = tx.inputs.map((i) => binToHex(i.outpointTransactionHash).slice(0, 2)).sort();
    expect(spent).toEqual(['01', '02', '04', '05', '06', '07', '08']);
    const outs = tx.outputs.map((o) => ({
      lock: binToHex(o.lockingBytecode),
      category: binToHex(o.token!.category),
      amount: o.token!.amount,
      nft: o.token!.nft ? `${o.token!.nft.capability}:${binToHex(o.token!.nft.commitment)}` : undefined,
    }));
    expect(outs.map((o) => ({ category: o.category, amount: o.amount, nft: o.nft }))).toEqual([
      { category: PUSD, amount: 846n, nft: undefined },
      { category: MUSD, amount: 150n, nft: undefined },
      { category: STRANGE, amount: 782n, nft: undefined },
      { category: STRANGE, amount: 0n, nft: 'mutable:beef' },
      { category: OTHER_NFT, amount: 0n, nft: 'none:' },
    ]);
    for (const o of outs) expect(o.lock).toBe(TO.lockingHex);
    expect(tx.outputs.slice(1).map((o) => o.valueSatoshis)).toEqual([1000n, 1000n, 1000n, 1000n]);
    const sources = sourcesOf(tx);
    expect(verifyTransaction(tx, sources)).toEqual({ ok: true });
    const fee = sources.reduce((s, o) => s + o.valueSatoshis, 0n) - tx.outputs.reduce((s, o) => s + o.valueSatoshis, 0n);
    expect(fee).toBeGreaterThanOrEqual(BigInt(r.calls.broadcast[0]!.length / 2));
    expect(fee).toBeLessThanOrEqual(BigInt(SETTINGS.capSats));
    expect(r.ledger).toHaveLength(1);
    expect(r.ledger[0]!.usd).toBe(0);
    expect(r.ledger[0]!.prompt).toMatch(/^sweep tokens to owner: 5 outputs/);
    expect(r.err.join('\n')).not.toMatch(/[0-9a-f]{64}/i);
    expectNoSecret(r.all);
  });

  it('(b) refuses a plain q address, a token-aware script address and an address of the wallet itself, before signing', async () => {
    for (const [to, why] of [
      [cash('p2pkh'), /token-aware address \(z\.\.\.\)/],
      [cash('p2shWithTokens'), /P2PKH/],
      [addr('receive', 0).tokenAddress, /test wallet itself/],
      [addr('defi', 0).tokenAddress, /test wallet itself/],
      ['bitcoincash:zzzz', /not a valid cash address/],
    ] as const) {
      const r = await sweep(['--key-file', KEY_FILE, '--from', FROM, '--to', to]);
      expect(r.code, to).toBe(1);
      expect(r.err.join('\n'), to).toMatch(why);
      expect(r.calls.broadcast).toHaveLength(0);
      expect(r.ledger).toHaveLength(0);
      expectNoSecret(r.all);
    }
  });

  it('(c) refuses a --from that is not the first receive address, before the chain is opened; accepts its z form', async () => {
    const r = await sweep(['--key-file', KEY_FILE, '--from', addr('receive', 1).address, '--to', TO.address]);
    expect(r.code).toBe(1);
    expect(r.err.join('\n')).toMatch(/address does not match/);
    expect(r.calls.chains).toBe(0);
    expect((await sweep(['--key-file', KEY_FILE, '--from', addr('receive', 0).tokenAddress, '--to', TO.address, '--cuba'])).code).toBe(0);
  });

  it('(d) --cuba signs and checks, prints a summary with units per category and NFTs, sends nothing, no 64-digit hex', async () => {
    for (const flag of ['--cuba', '--dry-run']) {
      const r = await sweep([...ARGS, flag]);
      expect(r.code).toBe(0);
      const text = r.out.join('\n');
      expect(text).toMatch(/token coins: 6/);
      expect(text).toMatch(/plain coins used for the fee: 1/);
      expect(text).toMatch(/^ {2}PUSD 8\.46$/m);
      expect(text).toMatch(/^ {2}MUSD 1\.5$/m);
      expect(text).toContain(`category ${STRANGE.slice(0, 16)}… amount 782`);
      expect(text).toContain(`nft mutable category ${STRANGE.slice(0, 16)}…`);
      expect(text).toContain(`nft none category ${OTHER_NFT.slice(0, 16)}…`);
      expect(text).toMatch(/fee: [0-9]+ sats/);
      expect(text).toMatch(/nothing was sent/);
      expect(r.all).not.toMatch(/[0-9a-f]{64}/i);
      expect(r.calls.broadcast).toHaveLength(0);
      expect(r.ledger).toHaveLength(0);
      expect(r.calls.closed).toBe(1);
      expectNoSecret(r.all);
    }
  });

  it('(h) refuses a wallet without token coins; (i) names too little plain BCH and a fee above the cap', async () => {
    const none = await sweep(ARGS, { book: { 'receive/0': [utxo(3, 30_000n)] } });
    expect(none.code).toBe(1);
    expect(none.err.join('\n')).toMatch(/no token coins/);
    const poor = await sweep(ARGS, { book: { 'receive/0': [utxo(1, 800n, { category: PUSD, amount: 5n }), utxo(2, 300n)] } });
    expect(poor.code).toBe(1);
    expect(poor.err.join('\n')).toMatch(/not enough plain BCH .* 1 outputs of 1000 sats/);
    const cap = await sweep(ARGS, { settings: { ...SETTINGS, capSats: 300 } });
    expect(cap.code).toBe(1);
    expect(cap.err.join('\n')).toMatch(/above the cap of 300 sats/);
    for (const r of [none, poor, cap]) {
      expect(r.calls.broadcast).toHaveLength(0);
      expect(r.out).toEqual([]);
      expectNoSecret(r.all);
    }
  });

  it('(g) never prints the phrase, keys or key file on any failure path', async () => {
    const cases = [
      await sweep(ARGS, { fail: `socket closed while sending ${FAKE_WALLET_PHRASE}` }),
      await sweep(ARGS, { keyText: 'OTHER=1\n' }),
      await sweep(ARGS, { keyText: `${phraseLine(`${FAKE_WALLET_PHRASE} abandon`)}\n` }),
      await sweep(['--key-file', '/missing.env', '--from', FROM, '--to', TO.address]),
      await sweep(['--from', FROM, '--to', TO.address, FAKE_WALLET_PHRASE]),
      await sweep([...ARGS, '--cuba'], { settings: { ...SETTINGS, tokenOutputSats: 0 } }),
      await sweep(ARGS, { settings: { ...SETTINGS, capSats: 100 } }),
    ];
    for (const r of cases) {
      expect(r.code).not.toBe(0);
      expect(r.calls.broadcast).toHaveLength(0);
      expect(r.out).toEqual([]);
      expectNoSecret(r.all);
    }
    expect(cases[1]!.err.join('\n')).toMatch(/missing from the key file/);
    expect(cases[3]!.err.join('\n')).toBe('cannot read the key file');
    expect(cases[4]!.code).toBe(2);
    expect(cases[5]!.err.join('\n')).toMatch(/tokenOutputSats must be a positive whole number/);
  });

  it('bad arguments: unknown, repeated or missing flags exit 2 before anything is read', async () => {
    for (const argv of [[...ARGS, '--force'], [...ARGS, '--to', TO.address], ['--key-file', KEY_FILE, '--to', TO.address]]) {
      const r = await sweep(argv);
      expect(r.code, argv.join(' ')).toBe(2);
      expect(r.err.join('\n')).toMatch(/usage: sweep-tokens\.ts/);
      expect(r.reads).toEqual([]);
    }
  });

  it('reads tokenOutputSats next to the plain sweep limits', () => {
    expect(parseTokenSweepSettings(JSON.stringify(SETTINGS))).toEqual(SETTINGS);
    expect(() => parseTokenSweepSettings(JSON.stringify({ ...SETTINGS, tokenOutputSats: 1.5 }))).toThrow(/tokenOutputSats/);
  });
});

// The wallet guard in run() (ADR 0099): named "wallet guard sweep-tokens" so the mutation check can select it.
describe('wallet guard sweep-tokens', () => {
  const untouched = (r: Awaited<ReturnType<typeof sweep>>) => {
    expect(r.reads).toEqual([]);
    expect(r.calls.chains).toBe(0);
    expect(r.calls.broadcast).toHaveLength(0);
    expect(r.ledger).toHaveLength(0);
    expect(r.out).toEqual([]);
  };

  it('(f) refuses a real sweep without SAMPAN_HANTAR_HIDUP=1 before reading the key file (exit 3)', async () => {
    for (const env of [{}, { SAMPAN_HANTAR_HIDUP: 'true' }, { SAMPAN_HANTAR_HIDUP: '0' }, { SAMPAN_HANTAR_KERING: '1' }]) {
      const r = await sweep(ARGS, { env });
      expect(r.code).toBe(3);
      expect(r.err.join('\n')).toMatch(/^LiveBroadcastRefused: sweep-tokens .*SAMPAN_HANTAR_HIDUP=1/);
      untouched(r);
    }
  });

  it('stops before reading the key file when SAMPAN_HANTAR_KERING is set, live or preview (exit 4)', async () => {
    for (const [env, argv] of [
      [{ SAMPAN_HANTAR_KERING: '1' }, [...ARGS, '--cuba']],
      [{ SAMPAN_HANTAR_KERING: '1', SAMPAN_HANTAR_HIDUP: '1' }, ARGS],
    ] as const) {
      const r = await sweep([...argv], { env });
      expect(r.code).toBe(4);
      expect(r.err.join('\n')).toMatch(/^DryRunStop: sweep-tokens: SAMPAN_HANTAR_KERING is set/);
      untouched(r);
    }
  });
});
