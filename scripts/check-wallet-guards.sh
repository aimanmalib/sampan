#!/usr/bin/env bash
# Mutation check for the wallet guard (ADR 0099). Every guard line is removed, one at a time, and the command line
# entries of the tools that tests import are forced on; each mutant must turn the guard tests red with a failing
# test. Mutants run in a temporary copy of the tracked files, never in this working tree, and the copy is refused if
# it holds a .env file.
#   bash scripts/check-wallet-guards.sh      prints "mutant <tag> <file>:<line>: red" and "guard mutants: <n> red of <n>"
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD

# Hooks export GIT_* pointing at the real repository; git here must read this checkout.
while IFS= read -r name; do unset "$name"; done < <(env | sed -n 's/^\(GIT_[A-Z_]*\)=.*/\1/p')
[ -d node_modules ] || { echo "node_modules is missing: run npm ci first" >&2; exit 1; }

tests=(tests/wallet-guard.test.ts tests/test-wallet-sweep.test.ts tests/test-wallet-sweep-tokens.test.ts tests/test-wallet-gas-fund.test.ts tests/test-wallet-keys.test.ts)
work=$(mktemp -d "${TMPDIR:-/tmp}/sampan-mutants-XXXXXX")
trap 'rm -rf "$work"' EXIT
copy=$work/repo
mkdir "$copy"
git ls-files -z | tar --null -T - -c | tar -x -C "$copy"
if [ -n "$(find "$copy" \( -name .env -o -name '.env.*' \) ! -name .env.example -print -quit)" ]; then
  echo "refusing: the copy holds a .env file" >&2
  exit 1
fi
ln -s "$root/node_modules" "$copy/node_modules"

# Runs the guard tests in the copy; prints "green", "red" (at least one failing test or test file) or "broken".
run_tests() {
  local filter=$1 out=$work/result.json
  rm -f "$out"
  local args=(vitest run "${tests[@]}" --reporter=json --outputFile="$out")
  [ -n "$filter" ] && args+=(-t "$filter")
  local status=0
  (cd "$copy" && SAMPAN_HANTAR_KERING=1 npx "${args[@]}" >"$work/log" 2>&1) || status=$?
  node -e '
    const fs = require("node:fs");
    const [file, status] = [process.argv[1], Number(process.argv[2])];
    if (!fs.existsSync(file)) { console.log("broken"); process.exit(0); }
    const r = JSON.parse(fs.readFileSync(file, "utf8"));
    const ran = r.numPassedTests + r.numFailedTests;
    if (r.numTotalTestSuites === 0 || (ran === 0 && r.numFailedTestSuites === 0)) console.log("broken");
    else if (status !== 0 && (r.numFailedTests > 0 || r.numFailedTestSuites > 0)) console.log("red");
    else if (status === 0 && r.numFailedTests === 0 && r.numFailedTestSuites === 0) console.log("green");
    else console.log("broken");
  ' "$out" "$status"
}

base=$(run_tests '')
if [ "$base" != green ]; then
  tail -n 40 "$work/log" >&2
  # The JSON reporter keeps failures out of the log: name each failing test and the start of its message.
  [ -f "$work/result.json" ] && node -e '
    const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    for (const f of r.testResults) {
      if (f.status !== "passed" && f.message) console.error(`${f.name}: ${f.message.slice(0, 300)}`);
      for (const a of f.assertionResults) if (a.status === "failed") console.error(`failed: ${a.fullName}: ${(a.failureMessages || []).join(" ").slice(0, 300)}`);
    }' "$work/result.json"
  echo "guard tests are not green before mutation ($base)" >&2
  exit 1
fi

total=0 red=0
check() {  # $1 tag, $2 file, $3 line, $4 test filter; the file in the copy is already mutated
  local result
  result=$(run_tests "$4")
  cp "$root/$2" "$copy/$2"
  total=$((total + 1))
  if [ "$result" = red ]; then
    red=$((red + 1))
    echo "mutant $1 $2:$3: red"
  else
    echo "mutant $1 $2:$3: $result (the guard tests do not notice this line)"
    [ "$result" = broken ] && tail -n 20 "$work/log"
  fi
}

# 1. Remove each guard line: guard:live, guard:dry and guard:env-dry in guard.ts (tests 'wallet guard core') and every
#    guard:call in a tool (tests 'wallet guard <tool>').
mapfile -t lines < <(git grep -n -E '// guard:(live|dry|env-dry|call)$' -- 'tools/*.ts')
[ "${#lines[@]}" -gt 0 ] || { echo "no guard lines found" >&2; exit 1; }
for entry in "${lines[@]}"; do
  file=${entry%%:*}; rest=${entry#*:}; line=${rest%%:*}; text=${rest#*:}
  tag=${text##*// }
  if [ "$tag" = guard:call ]; then
    tool=$(sed -n "s/.*guardWalletRead('\([a-z-]*\)'.*/\1/p" <<<"$text")
    [ -n "$tool" ] || { echo "$file:$line: guard:call does not name its tool" >&2; exit 1; }
    filter="wallet guard $tool"
  else
    filter='wallet guard core'
  fi
  before=$(wc -l <"$copy/$file")
  sed -i "${line}d" "$copy/$file"
  [ "$(wc -l <"$copy/$file")" -eq $((before - 1)) ] || { echo "$file:$line: mutation did not remove one line" >&2; exit 1; }
  check "$tag" "$file" "$line" "$filter"
done

# 2. Force on the command line entry of each tool that tests import.
entries=(
  "tools/test-wallet/gas-fund.ts|if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {"
  "tools/test-wallet/keys.ts|if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {"
  "tools/test-wallet/sweep.ts|if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {"
  "tools/test-wallet/sweep-tokens.ts|if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {"
)
for entry in "${entries[@]}"; do
  file=${entry%%|*}; cond=${entry#*|}
  line=$(grep -n -F -x -- "$cond" "$copy/$file" | cut -d: -f1)
  [ "$(wc -l <<<"$line")" -eq 1 ] && [ -n "$line" ] || { echo "$file: entry condition not found exactly once" >&2; exit 1; }
  sed -i "${line}s/^if (.*) {\$/if (true) {/" "$copy/$file"
  grep -q -x -F 'if (true) {' "$copy/$file" || { echo "$file: entry mutation failed" >&2; exit 1; }
  check entry "$file" "$line" ''
done

echo "guard mutants: $red red of $total"
[ "$red" -eq "$total" ]
