#!/usr/bin/env bash
# Deploy Sampan as one container behind the host's reverse proxy.
#   deploy/deploy.sh              build HEAD from a clean `git archive`, run it, install the route, verify
#   deploy/deploy.sh --rollback   run the previous image again (held by the stopped `sampan-undo` container)
#   deploy/deploy.sh --status     container, tags, rollback image and the public health code
# Verification: the container is healthy within 60 s, /healthz through the public URL (retried), then the front page
# browser test (Chromium desktop and WebKit iPhone 13, no console errors) against the public URL. An unhealthy
# container or a failed browser test rolls back, and the deploy exits 1.
# Host values live in deploy/hos.env (not tracked; see deploy/hos.env.example). The container holds no keys.
set -euo pipefail
SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
cd "$(dirname "$0")"
[ -r hos.env ] || { echo "deploy/hos.env missing (copy hos.env.example)"; exit 1; }
# shellcheck disable=SC1091
. ./hos.env
: "${SAMPAN_NETWORK:?}" "${SAMPAN_DOMAIN:?}" "${MEDIA_DOMAIN:?}" "${PROXY_CONTAINER:?}" "${PROXY_DYNAMIC_DIR:?}" "${CERT_RESOLVER:?}"
BUILD_CMD=${BUILD_CMD:-docker build}
MIN_FREE_GB=${MIN_FREE_GB:-8}
BROWSER_CMD=${BROWSER_CMD:-}
HEALTHY_WITHIN=${HEALTHY_WITHIN:-60}   # seconds a new container gets to become healthy before the deploy rolls back
BROWSER_WORKERS=${BROWSER_WORKERS:-2}   # parallel browsers in the live check; the Playwright default (half the CPUs) times out on a busy host
export SAMPAN_NETWORK PROXY_CONTAINER SAMPAN_TEST_ADDRESSES SAMPAN_PAY_DEMO_SECRET   # compose reads these (proxy name, team wallet addresses, demo shop hook secret)
DC="docker compose -f compose.yaml"
URL="https://$SAMPAN_DOMAIN"
HOLDER=sampan-undo

# Certificates use the HTTP-01 challenge: a name that does not resolve fails it.
dns_ok() { getent ahosts "$SAMPAN_DOMAIN" >/dev/null; }
health_code() { curl -s -m 20 -o /dev/null -w '%{http_code}' "$URL/healthz" || true; }

hold_previous() {  # $1 = image ID the replaced container ran: keep it by ID in a stopped container
  local prev id=${1:-}
  prev=$(cat PREVIOUS_TAG 2>/dev/null) || { echo "note: first deploy, no rollback image yet"; return 0; }
  [ -n "$id" ] || id=$(docker image inspect -f '{{.Id}}' "sampan:$prev" 2>/dev/null) || id=""
  [ -n "$id" ] || { echo "WARNING: rollback image sampan:$prev not found; --rollback will fail" >&2; return 1; }
  docker rm -f "$HOLDER" >/dev/null 2>&1 || true
  docker tag "$id" "sampan:$prev"
  docker create --name "$HOLDER" --network none --restart no --label "sampan.tag=$prev" "sampan:$prev" >/dev/null
  echo "rollback image held: sampan:$prev (${id:7:12})"
}

browser_check() {  # front page, two engines, against the public URL; a test is retried twice before it counts as failed (a loaded host times out, a broken page fails all three)
  (cd .. && E2E_BASE_URL="$URL" $BROWSER_CMD npx playwright test e2e/front.spec.ts e2e/how.spec.ts e2e/legal.spec.ts e2e/health.spec.ts e2e/a11y.spec.ts e2e/measured.spec.ts e2e/not-found.spec.ts e2e/pay-live.spec.ts e2e/finished.spec.ts --retries=2 --workers="$BROWSER_WORKERS" --reporter=line)
}

roll_back() {  # $1 = reason: run the previous image again when one is held; the deploy itself has failed either way
  if [ -r PREVIOUS_TAG ] && [ "$no_rollback" = 0 ]; then
    echo "$1: rolling back"; "$SELF" --rollback || echo "the rollback failed too, see above"
  else
    echo "$1 and there is no previous image to return to"
  fi
  exit 1
}

mode=${1:-deploy}
case "$mode" in
  --status)
    $DC ps
    echo "current $(cat CURRENT_TAG 2>/dev/null || echo -) · previous $(cat PREVIOUS_TAG 2>/dev/null || echo -)"
    docker inspect -f 'rollback holder: {{index .Config.Labels "sampan.tag"}}' "$HOLDER" 2>/dev/null || echo "rollback holder: none"
    echo "public /healthz $(health_code)"; exit 0 ;;
  --rollback)
    dns_ok || { echo "$SAMPAN_DOMAIN does not resolve, nothing was changed"; exit 1; }
    TAG=$(cat PREVIOUS_TAG 2>/dev/null) || { echo "no PREVIOUS_TAG"; exit 1; }
    if ! docker image inspect "sampan:$TAG" >/dev/null 2>&1; then
      id=$(docker inspect -f '{{.Image}}' "$HOLDER" 2>/dev/null) || { echo "image sampan:$TAG is gone"; exit 1; }
      docker tag "$id" "sampan:$TAG"
    fi
    [ -r CURRENT_TAG ] && cp CURRENT_TAG PREVIOUS_TAG ;;
  deploy)
    dns_ok || { echo "$SAMPAN_DOMAIN does not resolve: create the DNS record first, nothing was changed"; exit 1; }
    [ -z "$(git -C .. status --porcelain)" ] || { echo "working tree not clean: commit first (the image is built from HEAD)"; exit 1; }
    free=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
    [ "$free" -ge "$MIN_FREE_GB" ] || { echo "less than ${MIN_FREE_GB} GB free on /, stopping"; exit 1; }
    TAG=$(git -C .. rev-parse --short HEAD)-$(date -u +%Y%m%d%H%M)
    ctx=$(mktemp -d); trap 'rm -rf "$ctx"' EXIT
    git -C .. archive HEAD | tar -x -C "$ctx"   # clean tree: untracked and ignored files never reach the image
    $BUILD_CMD -t "sampan:$TAG" "$ctx"
    [ -r CURRENT_TAG ] && cp CURRENT_TAG PREVIOUS_TAG ;;
  *) echo "usage: deploy.sh [--rollback|--status]"; exit 2 ;;
esac

old_id=$(docker inspect -f '{{.Image}}' sampan 2>/dev/null || true)
docker volume create sampan-data >/dev/null   # external in compose.yaml: `compose down -v` never deletes the data
SAMPAN_TAG=$TAG $DC up -d --force-recreate sampan
echo "$TAG" > CURRENT_TAG

route=$(mktemp)
sed -e "s|@DOMAIN@|$SAMPAN_DOMAIN|g" -e "s|@MEDIA_DOMAIN@|$MEDIA_DOMAIN|g" -e "s|@CERT_RESOLVER@|$CERT_RESOLVER|g" traefik.yaml.tmpl > "$route"
# The media name has its own routers, so if it does not resolve only the videos are missing; say so.
getent ahosts "$MEDIA_DOMAIN" >/dev/null || echo "WARNING: $MEDIA_DOMAIN does not resolve: the demo videos will not load" >&2
chmod 644 "$route"
docker cp "$route" "$PROXY_CONTAINER:$PROXY_DYNAMIC_DIR/sampan.yaml"; rm -f "$route"

health=missing; since=$SECONDS
while :; do
  health=$(docker inspect -f '{{.State.Health.Status}}' sampan 2>/dev/null) || health=missing
  [ "$health" != healthy ] && [ $((SECONDS - since)) -lt "$HEALTHY_WITHIN" ] || break
  sleep 2
done
echo "container sampan $health after $((SECONDS - since)) s"
no_rollback=0; [ "$mode" = --rollback ] || hold_previous "$old_id" || no_rollback=1
if [ "$health" != healthy ]; then
  [ "$mode" = --rollback ] || roll_back "container not healthy within $HEALTHY_WITHIN s"
  echo "WARNING: the previous image is not healthy after $HEALTHY_WITHIN s" >&2
fi

# Keep only the current and previous images of this project; the host disk is shared.
docker images sampan --format '{{.Tag}}' | grep -vxF -e "$TAG" -e "$(cat PREVIOUS_TAG 2>/dev/null || echo -)" \
  | sed 's/^/sampan:/' | xargs -r docker rmi >/dev/null 2>&1 || true

# A new route or certificate can take a little while: wait and retry before calling it a failure.
code=000
for _ in $(seq 9); do code=$(health_code); [ "$code" = 200 ] && break; sleep 10; done
echo "tag $TAG · public /healthz $code"
[ "$code" = 200 ] || { echo "public health is not 200: check the certificate and route; undo with deploy/deploy.sh --rollback"; exit 1; }

if [ "$mode" = deploy ] && ! browser_check; then roll_back "browser check failed"; fi
[ "$no_rollback" = 0 ] || { echo "live, but no rollback image is held (warning above)"; exit 1; }
