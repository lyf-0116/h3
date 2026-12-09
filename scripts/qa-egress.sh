#!/usr/bin/env bash
# QA egress acceptance for task reczz28iXJiGU83X.
#
# Builds both runners against the working-tree src (esbuild) and executes them
# with GC exposed:
#   1. scripts/qa-egress.ts — the official 200-concurrency wave proving the
#      three invariants (byte-parity, round cookie on throw, dispose once
#      after send) plus end-to-end telemetry.
#   2. scripts/qa-perf.ts   — fresh-process P99 vs the 9 ms baseline and
#      retained-heap-per-request vs the 3 KB budget.
# Output is meant to be tee'd to artifacts/qa-egress-report.txt.
set -euo pipefail
cd "$(dirname "$0")/.."
# Bundle into the gitignored dependency cache so generated output never joins
# the repo's lint/format scan (which checks the whole tree).
OUT_DIR="node_modules/.cache/qa-egress"
mkdir -p "$OUT_DIR"
node_modules/.bin/esbuild scripts/qa-egress.ts \
  --bundle --platform=node --format=esm --packages=external \
  --log-level=warning \
  --outfile="$OUT_DIR/qa-egress.bundle.mjs"
node_modules/.bin/esbuild scripts/qa-perf.ts \
  --bundle --platform=node --format=esm --packages=external \
  --log-level=warning \
  --outfile="$OUT_DIR/qa-perf.bundle.mjs"
node_modules/.bin/esbuild scripts/qa-perf-server.ts \
  --bundle --platform=node --format=esm --packages=external \
  --log-level=warning \
  --outfile="$OUT_DIR/qa-perf-server.bundle.mjs"

echo "################################################################"
echo "# 1/2 CORRECTNESS ACCEPTANCE — 200 concurrent requests"
echo "################################################################"
set +e
node --expose-gc "$OUT_DIR/qa-egress.bundle.mjs" "$@"
CORR_EXIT=$?
set -e

echo
echo "################################################################"
echo "# 2/2 PERFORMANCE / MEMORY GATE — fresh process"
echo "################################################################"
set +e
node --expose-gc "$OUT_DIR/qa-perf.bundle.mjs"
PERF_EXIT=$?
set -e

echo
echo "WRAPPER SUMMARY — correctness exit=$CORR_EXIT, perf exit=$PERF_EXIT"
if [ "$CORR_EXIT" -ne 0 ] || [ "$PERF_EXIT" -ne 0 ]; then
  exit 1
fi
