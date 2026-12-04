// Two independent locks between a test run and the real test wallet (ADR 0099).
// Layer 1: guardWalletRead is the first statement of every function that reads wallet keys. A tool that signs or
// broadcasts needs SAMPAN_HANTAR_HIDUP=1 from the operator, and SAMPAN_HANTAR_KERING (set by every test run) stops
// any tool before it reads a key. Layer 2: walletEnvPath refuses to name the env file while SAMPAN_HANTAR_KERING
// is set, so a tool whose layer 1 call was removed still cannot read or write it.
// Messages name the tool and the variable only, never a value.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from './keys.js';

/** A tool that signs or broadcasts was started without SAMPAN_HANTAR_HIDUP=1. Nothing was read or sent. */
export class LiveBroadcastRefused extends Error {
  override name = 'LiveBroadcastRefused';
}

/** SAMPAN_HANTAR_KERING is set (tests): the tool stopped before touching wallet keys. */
export class DryRunStop extends Error {
  override name = 'DryRunStop';
}

export function guardWalletRead(tool: string, opts: { live: boolean }, env: NodeJS.ProcessEnv = process.env): void {
  if (opts.live && env.SAMPAN_HANTAR_HIDUP !== '1') throw new LiveBroadcastRefused(`${tool} signs or broadcasts on mainnet; set SAMPAN_HANTAR_HIDUP=1 to run it for real. Nothing was read or sent.`); // guard:live
  if (env.SAMPAN_HANTAR_KERING) throw new DryRunStop(`${tool}: SAMPAN_HANTAR_KERING is set, stopped before reading wallet keys.`); // guard:dry
}

/** Path of the env file that holds the test wallet secrets (SAMPAN_ENV_FILE, default .env). */
export function walletEnvPath(tool: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.SAMPAN_HANTAR_KERING) throw new DryRunStop(`${tool}: SAMPAN_HANTAR_KERING is set, so .env and key files are not read.`); // guard:env-dry
  return path.resolve(env.SAMPAN_ENV_FILE ?? '.env');
}

export function readWalletEnv(tool: string, env: NodeJS.ProcessEnv = process.env): Map<string, string> {
  return parseEnv(readFileSync(walletEnvPath(tool, env), 'utf8'));
}

/** Exit status of a tool: 3 refused to go live, 4 stopped by a dry run, 1 any other failure. */
export function exitCodeFor(e: unknown): number {
  if (e instanceof LiveBroadcastRefused) return 3;
  if (e instanceof DryRunStop) return 4;
  return 1;
}

/** Top level failure handler of the wallet tools. */
export function toolFailed(e: unknown): never {
  if (e instanceof LiveBroadcastRefused || e instanceof DryRunStop) console.error(`${e.name}: ${e.message}`);
  else console.error(e instanceof Error ? e.message : e);
  process.exit(exitCodeFor(e));
}
