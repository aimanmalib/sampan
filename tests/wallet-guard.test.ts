// The wallet guard (ADR 0099). One describe per tool, named "wallet guard <tool>", so the mutation check
// (scripts/check-wallet-guards.sh) can run only the tests of the line it removed.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { FAKE_WALLET_PHRASE } from '../core/client/fake-wallet.js';
import { DryRunStop, exitCodeFor, guardWalletRead, LiveBroadcastRefused, readWalletEnv, walletEnvPath } from '../tools/test-wallet/guard.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PRELOAD = './tests/support/no-wallet-io.ts';
const DRY_MESSAGE = 'stopped before reading wallet keys';
const LAYER_TWO_MESSAGE = '.env and key files are not read';
const SPAWN_MS = 120_000;

// A temporary env file holding only the public BIP39 test vector ("abandon ... about"), never a real phrase.
const dir = mkdtempSync(path.join(tmpdir(), 'sampan-guard-'));
const envFile = path.join(dir, '.env');
writeFileSync(envFile, `SAMPAN_TEST_BCH_PHRASE="${FAKE_WALLET_PHRASE}"\n`, { mode: 0o600 });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function errorOf(f: () => void): unknown {
  try {
    f();
  } catch (e) {
    return e;
  }
  return undefined;
}

/** Runs a tool the way a person would, with the dry run switch, a temporary env file and the no-network preload. */
function runTool(file: string, args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--import', PRELOAD, file, ...args], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', SAMPAN_HANTAR_KERING: '1', SAMPAN_ENV_FILE: envFile, ...extra },
    encoding: 'utf8',
    timeout: SPAWN_MS,
  });
  expect(r.status, r.stderr).not.toBe(97);
  expect(r.status, r.stderr).not.toBe(98);
  expect(r.stderr).not.toContain('NETWORK BLOCKED');
  expect(r.stderr).not.toContain('KEY READ BLOCKED');
  return r;
}

function expectRefused(r: ReturnType<typeof runTool>, tool: string): void {
  expect(r.status, r.stderr).toBe(3);
  expect(r.stderr).toContain('LiveBroadcastRefused');
  expect(r.stderr).toContain('SAMPAN_HANTAR_HIDUP=1');
  expect(r.stderr).toContain(tool);
}

function expectDryStop(r: ReturnType<typeof runTool>, tool: string): void {
  expect(r.status, r.stderr).toBe(4);
  expect(r.stderr).toContain('DryRunStop');
  expect(r.stderr).toContain(DRY_MESSAGE);
  expect(r.stderr).not.toContain(LAYER_TWO_MESSAGE);
  expect(r.stderr).toContain(tool);
}

describe('wallet guard core', () => {
  const lives = [true, false];
  const hidup = [undefined, '1', 'true', '0'];
  const kering = [undefined, '1'];
  for (const live of lives)
    for (const h of hidup)
      for (const k of kering) {
        const env: NodeJS.ProcessEnv = {};
        if (h !== undefined) env.SAMPAN_HANTAR_HIDUP = h;
        if (k !== undefined) env.SAMPAN_HANTAR_KERING = k;
        const want = live && h !== '1' ? LiveBroadcastRefused : k ? DryRunStop : undefined;
        it(`live ${live}, HIDUP ${h ?? 'unset'}, KERING ${k ?? 'unset'} -> ${want?.name ?? 'allowed'}`, () => {
          const e = errorOf(() => guardWalletRead('probe', { live }, env));
          if (want === undefined) expect(e).toBeUndefined();
          else {
            expect(e).toBeInstanceOf(want);
            expect((e as Error).name).toBe(want.name);
            expect((e as Error).message).toContain('probe');
          }
        });
      }

  it('names the variable to set, never a value', () => {
    const live = errorOf(() => guardWalletRead('probe', { live: true }, { SAMPAN_HANTAR_HIDUP: 'true' })) as Error;
    expect(live.message).toContain('SAMPAN_HANTAR_HIDUP=1');
    expect(live.message).not.toContain('true.');
    const dry = errorOf(() => guardWalletRead('probe', { live: false }, { SAMPAN_HANTAR_KERING: '1' })) as Error;
    expect(dry.message).toContain('SAMPAN_HANTAR_KERING');
    expect(dry.message).toContain(DRY_MESSAGE);
  });

  it('layer 2 refuses to name or read the env file in a dry run', () => {
    const dry = { SAMPAN_HANTAR_KERING: '1', SAMPAN_ENV_FILE: envFile };
    for (const f of [() => walletEnvPath('probe', dry), () => readWalletEnv('probe', dry)]) {
      const e = errorOf(f) as Error;
      expect(e).toBeInstanceOf(DryRunStop);
      expect(e.message).toContain(LAYER_TWO_MESSAGE);
      expect(e.message).toContain('probe');
      expect(e.message).not.toContain(DRY_MESSAGE);
    }
  });

  it('layer 2 reads the env file when no dry run is set (control, fake phrase only)', () => {
    expect(walletEnvPath('probe', { SAMPAN_ENV_FILE: envFile })).toBe(envFile);
    const env = readWalletEnv('probe', { SAMPAN_ENV_FILE: envFile });
    expect(env.get('SAMPAN_TEST_BCH_PHRASE')).toBe(FAKE_WALLET_PHRASE);
    expect(FAKE_WALLET_PHRASE.startsWith('abandon ')).toBe(true);
  });

  it('maps the guard errors to exit 3 and 4, anything else to 1', () => {
    expect(exitCodeFor(new LiveBroadcastRefused('x'))).toBe(3);
    expect(exitCodeFor(new DryRunStop('x'))).toBe(4);
    expect(exitCodeFor(new Error('x'))).toBe(1);
    expect(exitCodeFor('x')).toBe(1);
  });

  it('the dry run switch wins over SAMPAN_HANTAR_HIDUP=1 in a live tool', { timeout: SPAWN_MS }, () => {
    expectDryStop(runTool('tools/test-wallet/send.ts', ['bitcoincash:qq', '0.0001', '--usd', '0.1'], { SAMPAN_HANTAR_HIDUP: '1' }), 'send');
  });
});

describe('wallet guard preload', () => {
  const probe = (code: string) =>
    spawnSync(process.execPath, ['--import', 'tsx', '--import', PRELOAD, '--input-type=module', '-e', code], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', SAMPAN_ENV_FILE: envFile },
      encoding: 'utf8',
      timeout: SPAWN_MS,
    });

  it('ends a network connection with 97 and an env file read or write with 98', { timeout: SPAWN_MS }, () => {
    const cases: [string, number, string][] = [
      ["import { connect } from 'node:net'; connect(9, '127.0.0.1');", 97, 'NETWORK BLOCKED'],
      ["await fetch('http://127.0.0.1:9/');", 97, 'NETWORK BLOCKED'],
      ["import { readFileSync } from 'node:fs'; readFileSync(process.env.SAMPAN_ENV_FILE, 'utf8');", 98, 'KEY READ BLOCKED'],
      ["import { writeFileSync } from 'node:fs'; writeFileSync(process.env.SAMPAN_ENV_FILE, 'X=1');", 98, 'KEY READ BLOCKED'],
    ];
    for (const [code, status, text] of cases) {
      const r = probe(code);
      expect(r.status, code).toBe(status);
      expect(r.stderr).toContain(text);
    }
    expect(probe("import { readFileSync } from 'node:fs'; readFileSync('package.json');").status).toBe(0);
  });
});

describe('wallet guard gas-fund', () => {
  it('refuses a funding swap without SAMPAN_HANTAR_HIDUP=1', { timeout: SPAWN_MS }, () => {
    expectRefused(runTool('tools/test-wallet/gas-fund.ts', ['--asset', 'ETH.ETH', '--sats', '450000', '--max-usd', '1.5']), 'gas-fund');
  });
  it('stops a --quote-only run before reading keys', { timeout: SPAWN_MS }, () => {
    expectDryStop(runTool('tools/test-wallet/gas-fund.ts', ['--asset', 'ETH.ETH', '--sats', '450000', '--max-usd', '1.5', '--quote-only']), 'gas-fund');
  });
});

describe('wallet guard send', () => {
  it('refuses to pay without SAMPAN_HANTAR_HIDUP=1', { timeout: SPAWN_MS }, () => {
    expectRefused(runTool('tools/test-wallet/send.ts', ['bitcoincash:qq', '0.0001', '--usd', '0.1']), 'send');
  });
});

describe('wallet guard connect', () => {
  it('refuses to sign without SAMPAN_HANTAR_HIDUP=1', { timeout: SPAWN_MS }, () => {
    expectRefused(runTool('tools/test-wallet/connect.ts', ['wiz://pair', 'intent.json']), 'connect');
  });
});

describe('wallet guard keys', () => {
  it('stops before creating or reading the env file', { timeout: SPAWN_MS }, () => {
    expectDryStop(runTool('tools/test-wallet/keys.ts', []), 'keys');
  });
});

describe('wallet guard sweep', () => {
  // Same arguments as the closing tool passes to scripts/test-wallet-sweep.sh; the key file is the temporary fake one.
  const args = ['--key-file', envFile, '--to', 'bitcoincash:qq', '--from', 'bitcoincash:qqyuz8zh06c8h39guuedjpfvnlvjeg394ucvfe6ltt'];
  it('refuses a real sweep without SAMPAN_HANTAR_HIDUP=1', { timeout: SPAWN_MS }, () => {
    expectRefused(runTool('tools/test-wallet/sweep.ts', args), 'sweep');
  });
  it('stops a --cuba preview before reading the key file', { timeout: SPAWN_MS }, () => {
    expectDryStop(runTool('tools/test-wallet/sweep.ts', [...args, '--cuba']), 'sweep');
  });
});

describe('wallet guard entry', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  // Importing a tool (as the unit tests do) must never run its command line entry.
  for (const file of ['../tools/test-wallet/gas-fund.js', '../tools/test-wallet/keys.js', '../tools/test-wallet/sweep.js']) {
    it(`importing ${file.slice(3)} does not run it`, async () => {
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.resetModules();
      await import(file);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(exit).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });
  }
});
