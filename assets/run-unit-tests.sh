#!/usr/bin/env bash
# SchoolManSys - run the pure unit tests (tenancy guard + learners service)
# in this build workspace: esbuild bundles each test file, plain node runs it.
# Usage: bash scripts/run-unit-tests.sh
set -u
cd "$(dirname "$0")/../download/schoolmansys-mvp" || exit 1
ROOT="$(pwd)"
OUT=/tmp/sms-tests
rm -rf "$OUT" && mkdir -p "$OUT"

pass=0; fail=0
for t in tests/unit/*.test.ts; do
  name="$(basename "$t" .test.ts)"
  if npx --yes esbuild@0.24.0 "$t" --bundle --platform=node --format=esm \
      --outfile="$OUT/$name.mjs" --log-level=warning >/dev/null 2>"$OUT/$name.build.err"; then
    if node "$OUT/$name.mjs" >"$OUT/$name.tap" 2>&1; then
      tests=$(grep -cE "^[[:space:]]*(ok |✔ )" "$OUT/$name.tap" || true)
      echo "PASS $name ($tests tests)"
      pass=$((pass+1))
    else
      echo "FAIL $name"; cat "$OUT/$name.tap"; fail=$((fail+1))
    fi
  else
    echo "BUILD-FAIL $name"; cat "$OUT/$name.build.err"; fail=$((fail+1))
  fi
done
echo "----"
echo "$pass suite(s) passed, $fail failed"
exit $((fail > 0 ? 1 : 0))
