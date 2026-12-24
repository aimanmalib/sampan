import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The image's health check timing (ADR 0101) and what deploy/deploy.sh does with an unhealthy container.
const dockerfile = readFileSync('Dockerfile', 'utf8').replace(/\\\n/g, ' ');
const checks = [...dockerfile.matchAll(/^HEALTHCHECK\s+(.*)$/gm)].map((m) => m[1] ?? '');

function seconds(name: string): number {
  const m = new RegExp(`--${name}=(\\d+)(ms|s|m)\\b`).exec(checks[0] ?? '');
  if (!m) return NaN;
  return Number(m[1]) * ({ ms: 0.001, s: 1, m: 60 }[m[2] as 'ms' | 's' | 'm']);
}

describe('image health check', () => {
  it('is sparse when idle and close together while starting', () => {
    expect(checks).toHaveLength(1);
    const retries = Number(/--retries=(\d+)/.exec(checks[0] ?? '')?.[1] ?? NaN);
    expect(seconds('interval')).toBeGreaterThanOrEqual(120);
    expect(retries).toBeGreaterThanOrEqual(1);
    expect(retries).toBeLessThanOrEqual(3);
    expect(seconds('interval') * retries).toBeLessThanOrEqual(360);
    expect(seconds('start-period')).toBeGreaterThanOrEqual(30);
    expect(seconds('start-interval')).toBeGreaterThan(0);
    expect(seconds('start-interval')).toBeLessThanOrEqual(3);
    expect(checks[0]).toContain('wget -qO- http://127.0.0.1:8080/healthz || exit 1');
  });

  it('is not overridden by compose', () => {
    expect(readFileSync('deploy/compose.yaml', 'utf8')).not.toMatch(/^\s*healthcheck:/m);
  });
});

// deploy.sh in a copy of deploy/ inside a throwaway repository. Every command that would reach Docker, the network or a
// browser is a stub on PATH; PATH holds nothing else that could, so no real container can be touched.
const TOOLS = ['bash', 'sh', 'cat', 'cp', 'cut', 'date', 'dirname', 'basename', 'env', 'git', 'grep', 'mktemp', 'rm', 'sed', 'seq', 'sleep', 'tail', 'tar', 'tr', 'xargs', 'chmod'];
let root = '';
let bin = '';
let env: NodeJS.ProcessEnv = {};

function stub(name: string, body: string): void {
  writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`);
  chmodSync(path.join(bin, name), 0o755);
}

function deploy(over: NodeJS.ProcessEnv): { code: number | null; out: string; running: string } {
  const r = spawnSync(path.join(bin, 'bash'), [path.join(root, 'repo/deploy/deploy.sh')], { env: { ...env, ...over }, encoding: 'utf8' });
  const running = path.join(root, 'running');
  return { code: r.status, out: r.stdout + r.stderr, running: existsSync(running) ? readFileSync(running, 'utf8').trim() : '' };
}

describe('deploy/deploy.sh', { timeout: 60_000 }, () => {
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sampan-deploy-'));
    bin = path.join(root, 'bin');
    const repo = path.join(root, 'repo');
    mkdirSync(bin);
    mkdirSync(repo);
    for (const f of ['deploy.sh', 'compose.yaml', 'traefik.yaml.tmpl']) cpSync(path.join('deploy', f), path.join(repo, 'deploy', f));
    writeFileSync(path.join(repo, '.gitignore'), 'deploy/hos.env\ndeploy/*_TAG\n');
    writeFileSync(path.join(repo, 'deploy/hos.env'),
      'SAMPAN_NETWORK=n\nSAMPAN_DOMAIN=site.test\nMEDIA_DOMAIN=media.test\nPROXY_CONTAINER=proxy\nPROXY_DYNAMIC_DIR=/d\nCERT_RESOLVER=r\nBUILD_CMD="docker build"\nMIN_FREE_GB=1\nBROWSER_CMD=\n');
    writeFileSync(path.join(repo, 'deploy/CURRENT_TAG'), 'old-1\n');
    for (const t of TOOLS) symlinkSync(['/usr/bin', '/bin'].map((d) => path.join(d, t)).find(existsSync) ?? t, path.join(bin, t));
    // The new image reports NEW_HEALTH, the previous one is healthy; `up` records which image was started.
    stub('docker', `echo "$SAMPAN_TAG|$*" >> "${root}/docker.log"
case "$*" in
  compose*up*) echo "$SAMPAN_TAG" > "${root}/running" ;;
  *State.Health.Status*) [ "$(cat "${root}/running")" = old-1 ] && echo healthy || echo "$NEW_HEALTH" ;;
  "inspect -f {{.Image}} sampan"|"image inspect"*) echo sha256:0123456789abcdef ;;
esac`);
    stub('getent', 'exit 0');
    stub('df', 'printf "Avail\\n 100G\\n"');
    stub('curl', 'printf 200');
    stub('npx', `echo "$*" >> "${root}/npx.log"\nexit "$BROWSER_RC"`);
    env = { PATH: bin, HOME: root, TMPDIR: root, HEALTHY_WITHIN: '1', NEW_HEALTH: 'healthy', BROWSER_RC: '0' };
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@site.test', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, env });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'x');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('keeps a healthy new container', () => {
    const r = deploy({});
    expect(r.out).toContain('container sampan healthy after');
    expect(r.code).toBe(0);
    expect(r.running).not.toBe('old-1');
  });

  it('limits the parallel browsers of the live check, with BROWSER_WORKERS to change it', () => {
    deploy({});
    deploy({ BROWSER_WORKERS: '5' });
    const runs = readFileSync(path.join(root, 'npx.log'), 'utf8').trim().split('\n');
    expect(runs.map((l) => /--workers=(\d+)/.exec(l)?.[1])).toEqual(['2', '5']);
  });

  it('returns to the previous image and exits 1 when the new container is not healthy in time', () => {
    const r = deploy({ NEW_HEALTH: 'starting' });
    expect(r.out).toContain('container not healthy within 1 s: rolling back');
    expect(r.code).toBe(1);
    expect(r.running).toBe('old-1');
    expect(readFileSync(path.join(root, 'docker.log'), 'utf8')).toMatch(/\|create --name sampan-undo /);
  });

  it('returns to the previous image and exits 1 when the browser check fails', () => {
    const r = deploy({ BROWSER_RC: '1' });
    expect(r.out).toContain('browser check failed: rolling back');
    expect(r.code).toBe(1);
    expect(r.running).toBe('old-1');
  });
});
