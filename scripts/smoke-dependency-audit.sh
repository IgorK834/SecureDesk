#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"

# Generate a lockfile fixture. npm never installs or executes the vulnerable package.
printf '%s\n' '{"name":"securedesk-audit-fixture","version":"1.0.0","private":true}' > package.json
printf '[]\n' > audit-allowlist.json
npm install --package-lock-only --ignore-scripts --no-audit --no-fund --save-exact lodash@4.17.20

status=0
node "$root/scripts/dependency-audit.mjs" > audit.log 2>&1 || status=$?
cat audit.log
test "$status" -eq 1
grep -Fq 'lodash (GHSA-35jh-r3h4-6jhm)' audit.log
echo 'The production audit rejected the known high advisory.'
