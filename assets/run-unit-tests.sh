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

# UI screens: bundle each test with automatic JSX (react 19) and run it.
# Bundles land inside the project so node resolves react from node_modules.
OUTUI="$ROOT/.uitests-out"; rm -rf "$OUTUI" && mkdir -p "$OUTUI"
for t in tests/ui/*.test.tsx; do
  name="$(basename "$t" .test.tsx)"
  if npx --yes esbuild@0.24.0 "$t" --bundle --platform=node --format=esm --jsx=automatic --packages=external \
      --outfile="$OUTUI/$name.mjs" --log-level=warning >/dev/null 2>"$OUT/$name.build.err"; then
    if node "$OUTUI/$name.mjs" >"$OUT/$name.tap" 2>&1; then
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

# Transform check: every screen/page/layout must parse as TSX (imports only
# resolve inside the app repo, so this is a syntax gate, not a type check).
tsx_total=0; tsx_fail=0
while IFS= read -r f; do
  tsx_total=$((tsx_total+1))
  if ! npx --yes esbuild@0.24.0 "$f" --loader:.tsx=tsx --outfile="$OUT/tsxcheck.js" --log-level=warning >/dev/null 2>"$OUT/tsxcheck.err"; then
    echo "TSX-FAIL $f"; cat "$OUT/tsxcheck.err"; tsx_fail=$((tsx_fail+1))
  fi
done < <(find src/app src/ui -name "*.tsx" 2>/dev/null | sort)
rm -rf "$OUTUI"
if [ "$tsx_fail" -gt 0 ]; then fail=$((fail+1)); fi
echo "tsx transform checks: $tsx_total files, $tsx_fail failures"

echo "----"
echo "$pass suite(s) passed, $fail failed"
exit $((fail > 0 ? 1 : 0))
