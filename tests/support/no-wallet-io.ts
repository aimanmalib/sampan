// Preload for tool processes spawned by tests (ADR 0099): the third lock after the two in tools/test-wallet/guard.ts.
//   node --import tsx --import ./tests/support/no-wallet-io.ts tools/<tool>.ts ...
// Any network connection ends the process with NETWORK BLOCKED (exit 97); reading, opening, writing or renaming a
// file named .env* or the file SAMPAN_ENV_FILE names ends it with KEY READ BLOCKED (exit 98).
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const NETWORK_BLOCKED = 97;
const KEY_READ_BLOCKED = 98;
const writeSync = fs.writeSync;
const envFile = process.env.SAMPAN_ENV_FILE ? path.resolve(process.env.SAMPAN_ENV_FILE) : undefined;

function stop(code: number, what: string): never {
  writeSync(2, `${code === NETWORK_BLOCKED ? 'NETWORK BLOCKED' : 'KEY READ BLOCKED'}: ${what}\n`);
  process.exit(code);
}

function isKeyFile(p: unknown): boolean {
  const s = p instanceof URL ? fileURLToPath(p) : Buffer.isBuffer(p) ? p.toString() : typeof p === 'string' ? p : undefined;
  if (s === undefined) return false;
  return path.basename(s).startsWith('.env') || (envFile !== undefined && path.resolve(s) === envFile);
}

type Fn = (...args: unknown[]) => unknown;
const table = fs as unknown as Record<string, Fn>;
for (const name of ['readFileSync', 'openSync', 'writeFileSync', 'renameSync']) {
  const original = table[name]!;
  table[name] = function (this: unknown, ...args: unknown[]) {
    if (args.slice(0, name === 'renameSync' ? 2 : 1).some(isKeyFile)) stop(KEY_READ_BLOCKED, `fs.${name}`);
    return original.apply(this, args);
  };
}
const promises = fs.promises as unknown as Record<string, Fn>;
const readFile = promises.readFile!;
promises.readFile = function (this: unknown, ...args: unknown[]) {
  if (isKeyFile(args[0])) stop(KEY_READ_BLOCKED, 'fs.promises.readFile');
  return readFile.apply(this, args);
};

const blocked = (what: string): Fn =>
  function () {
    stop(NETWORK_BLOCKED, what);
  };
net.Socket.prototype.connect = blocked('net.Socket.connect') as never;
(net as unknown as Record<string, Fn>).connect = blocked('net.connect');
(net as unknown as Record<string, Fn>).createConnection = blocked('net.createConnection');
(tls as unknown as Record<string, Fn>).connect = blocked('tls.connect');
globalThis.fetch = blocked('fetch') as never;
globalThis.WebSocket = blocked('WebSocket') as never;

syncBuiltinESMExports();
