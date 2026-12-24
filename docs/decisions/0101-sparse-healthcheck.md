# 0101: A sparse health check, and a deploy that does not keep an unhealthy container

Date: 2026-12-24

## Context

The image checked `/healthz` every 30 seconds for as long as the container ran. Nothing routes on that status: the
proxy sends traffic to the container by name, and `deploy/uptime.sh` asks the public URL every five minutes. The check
itself is cheap (busybox `wget`), but each one starts a process in the container, all day, for an answer nobody reads.

`deploy/deploy.sh` waited up to 90 seconds for the container to become healthy and then went on whatever the answer
was. A failed browser check rolled back, but the script then ended with the exit code of the rollback, 0.

## Decision

- `HEALTHCHECK --interval=120s --timeout=5s --start-period=30s --start-interval=2s --retries=3`, same command. The start
  period and start interval come with the longer interval on purpose: without them the first check would run 120 seconds
  after the start and every deploy would wait for it. `--start-interval` needs Docker Engine 25 or newer.
- An unhealthy container is reported after at most about six minutes (three checks). The five minute uptime watch on the
  public URL remains the first alarm.
- `deploy/deploy.sh` gives a new container `HEALTHY_WITHIN` seconds (60) to become healthy and prints how long it took.
  If it does not, the script holds the previous image as before and runs it again. After any rollback the deploy exits 1.
- `--rollback` only warns when the previous image is slow to become healthy: there is nothing further to return to.
- The live browser check runs `BROWSER_WORKERS` browsers in parallel (2). The Playwright default is half the CPUs, 8 on
  the build host, and the first deploy of this change was rolled back by timeouts there while the server answered normally.
- `tests/deploy-healthcheck.test.ts` reads the timing from the Dockerfile and runs `deploy.sh` with stubs for Docker, the
  network and the browser, so the rollback paths are tested without a container.

## Undo

Revert the commit and run `deploy/deploy.sh --rollback`; the previous image carries its own health check.
