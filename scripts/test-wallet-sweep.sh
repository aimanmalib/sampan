#!/usr/bin/env bash
# Send every plain BCH coin of the mainnet test wallet to one address (tools/test-wallet/sweep.ts).
#   bash scripts/test-wallet-sweep.sh --key-file <env file> --to <bitcoincash:address> --from <first receive address> [--cuba]
# Safe to call from a scheduler with a bare PATH: picks Node 22 or newer (from nvm when the node on PATH is older)
# and refuses older Node. This wrapper never writes to stdout, so in a real sweep stdout is only the transaction id.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
need=22
major() { command -v node >/dev/null 2>&1 && node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

if [ "$(major)" -lt "$need" ] && [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
  set +eu
  # shellcheck disable=SC1091
  . "${NVM_DIR:-$HOME/.nvm}/nvm.sh" --no-use >&2
  nvm use "$need" >&2
  set -eu
fi
found="$(major)"
if [ "$found" -lt "$need" ]; then
  echo "test-wallet-sweep: needs Node $need or newer (found ${found/#0/none})" >&2
  exit 1
fi
exec "$ROOT/node_modules/.bin/tsx" "$ROOT/tools/test-wallet/sweep.ts" "$@"
