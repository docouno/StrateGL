#!/usr/bin/env bash
# Run from the repository root through Make. Each subcommand keeps its
# original exit contract and writes into an isolated, previously empty path.
set -euo pipefail
export LC_ALL=C
# Catch a missing profile before the long offline stages.
if [[ -n ${M1_CDP:-} || -n ${M1_PROFILE:-} ]]; then
  if [[ -z ${M1_CDP:-} || ! -f ${M1_PROFILE:-} || ! -r ${M1_PROFILE:-} ]]; then
    echo 'Hardware verification needs both cdp=<URL> and profile=<readable JSON file>.' >&2
    exit 2
  fi
fi

commit=$(git rev-parse HEAD)
tree=$(git rev-parse 'HEAD^{tree}')
base=.artifacts/32-verify-m1
mkdir -p "$base"
out=$(mktemp -d "$base/run.XXXXXXXX")
echo "M1 evidence: $out"

check_source() {
  if [[ $(git rev-parse HEAD) != "$commit" || -n $(git status --porcelain) ]]; then
    echo 'M1 verification requires one clean checkout throughout.' >&2
    exit 1
  fi
}
assets() {
  find apps/workbench/dist packages/strategl/dist -type f -print0 | sort -z | xargs -0 sha256sum
}

check_source
make build app=workbench
assets >"$out/assets.sha256"
failed=0
run() {
  local target=$1
  shift
  echo "Running make $target"
  if ! make "$target" "$@" 2>&1 | tee "$out/$target.log"; then
    failed=1
  fi
  check_source
  assets >"$out/current.sha256"
  cmp "$out/assets.sha256" "$out/current.sha256"
}
run test-webgl group= snapshot_options= snapshot_mount= WEBGL_OPTIONS= verify_all=1 WEBGL_ARTIFACTS_DIR="$out/webgl"
run test-opening OPENING_DIR="$out/held" OPENING_CASES=
run benchmark-navigation NAVIGATION_ARTIFACTS_DIR="$out/navigation" navigation_cases=
if [[ -n ${M1_CDP:-} ]]; then
  bash apps/workbench/benchmark/measure-m1.sh measure "$out" || failed=1
  check_source
  assets | cmp - "$out/assets.sha256"
else
  run benchmark-opening OPENING_DIR="$out/opening" OPENING_CASES=
  run benchmark-motion OPENING_DIR="$out/motion"
  run benchmark-pyramid PYRAMID_ARTIFACTS_DIR="$out/pyramid" pyramid_cases=
fi

docker run --rm --init --network none --user "$(id -u):$(id -g)" \
  -v "$PWD/apps/workbench:/app:ro" -v "$PWD/$out:/results" -w /app \
  "$PLAYWRIGHT_IMAGE" node benchmark/m1-report.mjs "$commit" "$tree" "$failed"
echo "M1 report: $out/report.json"
exit "$failed"
