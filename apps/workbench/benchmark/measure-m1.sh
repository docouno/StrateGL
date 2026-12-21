#!/usr/bin/env bash
# Standalone timing stages. Nothing needs a display until the first client starts.
set -euo pipefail
export LC_ALL=C
case ${M1_PREPARE_NETWORK:-none} in
  none|host) ;;
  *) echo 'Expected prepare_network=none or host.' >&2; exit 2 ;;
esac
base=.artifacts/32-verify-m1
mkdir -p "$base"
commit=$(git rev-parse HEAD)
tree=$(git rev-parse 'HEAD^{tree}')
clean() {
  [[ $(git rev-parse HEAD) == "$commit" && -z $(git status --porcelain) ]] || {
    echo 'M1 needs one clean checkout throughout.' >&2
    exit 1
  }
}
assets() {
  find apps/workbench/dist packages/strategl/dist -type f -print0 | sort -z | xargs -0 sha256sum
}
clean
test -s packages/strategl/dist/index.mjs && test -s apps/workbench/dist/index.html || {
  echo 'Run make build app=workbench first.' >&2
  exit 1
}
container() {
  docker run --rm --init --shm-size=512m --user "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$PWD/node_modules:/workspace/node_modules:ro" \
    -v "$PWD/apps/workbench:/workspace/apps/workbench:ro" \
    -v "$PWD/packages/strategl/dist:/workspace/packages/strategl/dist:ro" \
    -v "$PWD/packages/strategl/package.json:/workspace/packages/strategl/package.json:ro" \
    -w /workspace/apps/workbench "$@"
}
inventory() {
  (cd "$1"; find inputs maps -type f -print0 | sort -z | xargs -0 sha256sum)
}
key=$(assets | sha256sum | cut -d' ' -f1)
cache="$PWD/$base/prepared.$commit.$key"
prepare() {
  prepared=$(mktemp -d "$PWD/$base/prepared.XXXXXXXX")
  echo "Preparing M1 inputs in $prepared"
  assets >"$prepared/assets.sha256"
  # The graph fixtures are independent of pyramid publication.
  container --network "${M1_PREPARE_NETWORK:-none}" -v "$prepared:/data" \
    -v "$PWD/docs/adr/packing:/study:ro" "$PLAYWRIGHT_IMAGE" bash -ec '
      node /study/opening.mjs inputs /data/inputs &
      graph=$!
      node --input-type=module -e "import { matrix, preparePyramids } from \"./benchmark/pyramid-inputs.mjs\"; await preparePyramids(\"/data/maps\",matrix);"
      wait "$graph"
    '
  clean
  assets | cmp - "$prepared/assets.sha256"
  inventory "$prepared" >"$prepared/files.sha256"
  printf '%s\n' "$commit" "$tree" >"$prepared/revision"
  mv -T "$prepared" "$cache"
  prepared=$cache
}
if [[ $1 == prepare ]]; then
  echo 'Preparing inputs without a browser'
elif [[ -n ${M1_CDP:-} || -n ${M1_PROFILE:-} ]]; then
  [[ -n ${M1_CDP:-} && -f ${M1_PROFILE:-} && -r ${M1_PROFILE:-} && -t 0 ]] || {
    echo 'Visible measurement needs an interactive terminal, cdp and profile.' >&2
    exit 2
  }
  container --network "${M1_PREPARE_NETWORK:-none}" -v "$(realpath "$M1_PROFILE"):/operator.json:ro" \
    "$PLAYWRIGHT_IMAGE" node --input-type=module -e 'import {readProfile} from "./benchmark/operator.mjs"; await readProfile("/operator.json");'
  profile=(-it -v "$(realpath "$M1_PROFILE"):/operator.json:ro")
  export BENCHMARK_CDP="$M1_CDP" M1_BACKGROUND=0
else
  export M1_BACKGROUND=1 M1_DPR="${M1_DPR:-1}"
  [[ $M1_DPR == 1 || $M1_DPR == 2 ]] || { echo 'Expected dpr=1 or dpr=2.' >&2; exit 2; }
  chrome=${M1_CHROME:-google-chrome}
  command -v "$chrome" >/dev/null || { echo 'Set chrome to a local Chromium executable.' >&2; exit 2; }
  profile=()
fi
if [[ -n ${M1_PREPARED:-} || -d $cache ]]; then
  prepared=$(realpath "${M1_PREPARED:-$cache}")
  printf '%s\n' "$commit" "$tree" | cmp - "$prepared/revision"
  assets | cmp - "$prepared/assets.sha256"
  inventory "$prepared" | cmp - "$prepared/files.sha256"
else
  prepare
fi
echo "M1 inputs ready: $prepared"
if [[ $1 == prepare ]]; then exit 0; fi
out=${2:-$(mktemp -d "$base/measure.XXXXXXXX")}
echo "M1 measurements: $out"
if [[ ! -f $out/assets.sha256 ]]; then assets >"$out/assets.sha256"; fi
cp "$prepared/files.sha256" "$out/inputs.sha256"
if [[ $M1_BACKGROUND == 1 ]]; then
  temp=$(mktemp -d)
  cleanup() {
    if [[ -n ${pid:-} ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; fi
    # Chrome's child processes may still be closing their profile files.
    for _ in {1..10}; do
      if [[ ! -e $temp ]] || rm -r -- "$temp" 2>/dev/null; then return; fi
      sleep .2
    done
    echo "Temporary browser profile remains at $temp" >&2
  }
  trap cleanup EXIT
  "$chrome" --headless=new --enable-gpu --user-data-dir="$temp" --no-first-run \
    --no-default-browser-check --disable-background-networking --remote-debugging-address=127.0.0.1 \
    --remote-debugging-port=0 about:blank >"$temp/chrome.log" 2>&1 &
  pid=$!
  for _ in {1..150}; do
    [[ -s $temp/DevToolsActivePort ]] && break
    kill -0 "$pid" || exit 1
    sleep .1
  done
  port=$(head -1 "$temp/DevToolsActivePort")
  [[ $port =~ ^[0-9]+$ ]]
  export BENCHMARK_CDP="http://127.0.0.1:$port"
fi
failed=0
interrupted=0
measure() {
  local stage=$1 prefix=$2 dir
  shift 2
  if ((interrupted)); then return 0; fi
  clean
  assets | cmp - "$out/assets.sha256"
  mkdir "$out/$stage"
  dir=$(mktemp -d "$PWD/$out/$stage/$prefix.XXXXXXXX")
  echo "Measuring $stage"
  if container --network host "${profile[@]}" -e BENCHMARK_CDP -e M1_BACKGROUND -e M1_DPR \
    -e BENCHMARK_SHA="$commit" -e BENCHMARK_TREE="$tree" -e BENCHMARK_DIRTY=0 \
    -v "$prepared:/data:ro" -v "$dir:/results" -e M1_MAPS=/data/maps \
    "$PLAYWRIGHT_IMAGE" node "$@" 2>&1 | tee "$out/benchmark-$stage.log"; then
    return 0
  else
    # Only a completed series with positive operator confirmation may
    # proceed after a missed threshold or incomplete timing evidence.
    local codes=("${PIPESTATUS[@]}")
    failed=1
    if [[ ${codes[0]} != 3 || ${codes[1]} != 0 ]]; then interrupted=1; fi
  fi
}
measure opening benchmark benchmark/open.mjs /data/inputs /results benchmark-opening
measure motion benchmark benchmark/open.mjs /data/inputs /results benchmark-motion
measure pyramid run benchmark/pyramid.mjs /results
clean
assets | cmp - "$out/assets.sha256"
if ! inventory "$prepared" | cmp - "$out/inputs.sha256"; then
  echo 'Prepared inputs changed during measurement.' | tee "$out/input-error.txt" >&2
  failed=1
fi
if [[ -z ${2:-} ]]; then
  container --network "${M1_PREPARE_NETWORK:-none}" -v "$PWD/$out:/results" "$PLAYWRIGHT_IMAGE" \
    node benchmark/m1-report.mjs "$commit" "$tree" "$failed" --timings-only
fi
exit "$failed"
