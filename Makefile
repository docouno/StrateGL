include .devkit/runtime/devkit.mk
include apps/workbench/benchmark/pyramid.mk

TRANSFER_ARTIFACTS_DIR ?= .artifacts/23-adapt-detail-across-regions/transfer
LABELS_ARTIFACTS_DIR ?= .artifacts/31-render-multilingual-map-labels/benchmark
DETAIL_ARTIFACTS_DIR ?= .artifacts/24-interruptible-detail-transitions/benchmark
PLACEMENT_ARTIFACTS_DIR ?= .artifacts/placement
BENCHMARK_ARTIFACTS_DIR ?= .artifacts/8-visual-workbench-and-benchmarks/benchmark

PLAYWRIGHT_IMAGE := mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f
WEBGL_ARTIFACTS_DIR ?= .artifacts/webgl
OPENING_DIR ?= .artifacts/25
OPENING_DIR_ABS := $(abspath $(OPENING_DIR))

.PHONY: test-webgl update-workbench-snapshots
update-workbench-snapshots: snapshot_mount = --mount "type=bind,src=$(CURDIR)/apps/workbench/webgl/baselines,dst=/workspace/apps/workbench/webgl/baselines"
update-workbench-snapshots: snapshot_options = --update-snapshots=all --grep @snapshot
test-webgl update-workbench-snapshots: override export WEBGL_GROUP := $(value group)
test-webgl update-workbench-snapshots: override export WEBGL_CI := $(if $(or $(filter true 1,$(CI) $(GITHUB_ACTIONS)),$(GITHUB_JOB)),true)
test-webgl update-workbench-snapshots:
	@case "$$WEBGL_GROUP" in \
			''|engine|workbench|benchmark) ;; \
			*) echo 'Expected group=engine, workbench or benchmark' >&2; exit 2 ;; \
		esac; \
		if [ -n "$$WEBGL_CI" ]; then \
			if [ -z "$$WEBGL_GROUP" ] || [ "$$WEBGL_GROUP" != "$$GITHUB_JOB" ]; then \
				echo 'WebGL group must match GITHUB_JOB' >&2; exit 2; \
			fi; \
			if [ -n "$(if $(or $(snapshot_mount),$(value snapshot_options),$(value WEBGL_OPTIONS)),options)" ]; then \
				echo 'WebGL options and snapshot updates are local only' >&2; exit 2; \
			fi; \
		fi
	@$(MAKE) --no-print-directory build app=workbench
	@mkdir -p "$(WEBGL_ARTIFACTS_DIR)"
	@set -eu; \
		results=$$(mktemp -d "$(abspath $(WEBGL_ARTIFACTS_DIR))/run.XXXXXXXX"); \
		printf 'WebGL test results: %s\n' "$$results"; \
		docker run --rm --init --network none --shm-size=256m \
			--user "$$(id -u):$$(id -g)" --env HOME=/tmp --env PLAYWRIGHT_IMAGE="$(PLAYWRIGHT_IMAGE)" \
			--env WEBGL_GROUP --env CI="$$WEBGL_CI" \
			--mount "type=bind,src=$(CURDIR)/node_modules,dst=/workspace/node_modules,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench/node_modules,dst=/workspace/apps/workbench/node_modules,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench/webgl,dst=/workspace/apps/workbench/webgl,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench/benchmark,dst=/workspace/apps/workbench/benchmark,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench/src/benchmark-report.ts,dst=/workspace/apps/workbench/src/benchmark-report.ts,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench/src/placement-graph.ts,dst=/workspace/apps/workbench/src/placement-graph.ts,readonly" \
			$(snapshot_mount) \
			--mount "type=bind,src=$(CURDIR)/apps/workbench/dist,dst=/workspace/apps/workbench/dist,readonly" \
			--mount "type=bind,src=$(CURDIR)/packages/strategl/dist,dst=/workspace/packages/strategl/dist,readonly" \
			--mount "type=bind,src=$(CURDIR)/packages/strategl/package.json,dst=/workspace/packages/strategl/package.json,readonly" \
			--mount "type=bind,src=$$results,dst=/test-results" \
			--workdir /workspace/apps/workbench "$(PLAYWRIGHT_IMAGE)" \
			sh -ec 'if [ -z "$$CI" ] || [ "$$WEBGL_GROUP" = workbench ]; then \
					echo "Checking WebGL declarations and browser types"; \
					emit_declarations() { node node_modules/typescript/bin/tsc --noEmit false --declaration --emitDeclarationOnly "$$@"; }; \
					emit_declarations -p webgl/types --outDir /test-results/declarations; \
					for entry in worker root; do \
						emit_declarations -p webgl/types/tsconfig.$$entry.json --outDir /test-results/declarations/bundler; \
						emit_declarations -p webgl/types/tsconfig.$$entry.json --module NodeNext --moduleResolution NodeNext --outDir /test-results/declarations/nodenext; \
					done; \
					node node_modules/typescript/bin/tsc -p webgl/types/tsconfig.browser.json; \
				fi; \
				if [ -n "$$CI" ]; then exec node webgl/ci.mjs; fi; \
				$(if $(filter 1,$(verify_all)),exec node webgl/ci.mjs --all;) \
				exec node node_modules/@playwright/test/cli.js test --config webgl/playwright.config.ts --output /test-results/output $(snapshot_options) $(WEBGL_OPTIONS)'

.PHONY: benchmark-workbench
benchmark-workbench: export BENCHMARK_CDP := $(cdp)
benchmark-workbench:
	@test -n "$$BENCHMARK_CDP" && test -f "$(profile)" || { echo 'Usage: make benchmark-workbench cdp=http://127.0.0.1:9222 profile=operator.json'; exit 2; }
	@$(MAKE) --no-print-directory build app=workbench
	@mkdir -p "$(BENCHMARK_ARTIFACTS_DIR)"
	@set -eu; \
		results=$$(mktemp -d "$(abspath $(BENCHMARK_ARTIFACTS_DIR))/run.XXXXXXXX"); \
		printf 'Hardware benchmark report: %s/report.json\n' "$$results"; \
		dirty=0; test -z "$$(git status --porcelain)" || dirty=1; \
		tty_flag=; if test -t 0; then tty_flag=-it; fi; \
		docker run $$tty_flag --rm --init --network host --user "$$(id -u):$$(id -g)" --env HOME=/tmp \
			--env BENCHMARK_CDP --env BENCHMARK_SHA="$$(git rev-parse HEAD)" --env BENCHMARK_DIRTY="$$dirty" \
			--mount "type=bind,src=$(CURDIR)/node_modules,dst=/workspace/node_modules,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench,dst=/workspace/apps/workbench,readonly" \
			--mount "type=bind,src=$(abspath $(profile)),dst=/operator.json,readonly" \
			--mount "type=bind,src=$$results,dst=/results" \
			--workdir /workspace/apps/workbench "$(PLAYWRIGHT_IMAGE)" \
			node benchmark/run.mjs /operator.json /results/report.json

.PHONY: test-transfer
test-transfer:
	@mkdir -p "$(TRANSFER_ARTIFACTS_DIR)"
	@printf 'Source tree: %s\n' "$$(git rev-parse HEAD^{tree})"
	@test -z "$$(git status --porcelain)" || echo 'Working tree has local changes'
	@docker run --rm --init --network none --shm-size=256m \
		--user "$$(id -u):$$(id -g)" --env HOME=/tmp \
		--mount "type=bind,src=$(CURDIR)/node_modules,dst=/workspace/node_modules,readonly" \
		--mount "type=bind,src=$(CURDIR)/apps/workbench/node_modules,dst=/workspace/tests/transfer/node_modules,readonly" \
		--mount "type=bind,src=$(CURDIR)/packages/strategl/transfer/run.mjs,dst=/workspace/tests/transfer/run.mjs,readonly" \
		--mount "type=bind,src=$(abspath $(TRANSFER_ARTIFACTS_DIR)),dst=/probe" \
		--mount "type=bind,src=$(CURDIR)/packages/strategl,dst=/workspace/packages/strategl,readonly" \
		--workdir /workspace/packages/strategl "$(PLAYWRIGHT_IMAGE)" \
		sh -ec 'node node_modules/tsdown/dist/run.mjs --config transfer/tsdown.config.mjs && \
			node /workspace/tests/transfer/run.mjs'

.PHONY: benchmark-detail benchmark-labels benchmark-placement
benchmark-detail: export DETAIL_WIDTH := $(or $(detail_width),640)
benchmark-detail: export DETAIL_DPR := $(or $(detail_dpr),1)
benchmark-detail: benchmark_dir = $(DETAIL_ARTIFACTS_DIR)
benchmark-labels: benchmark_dir = $(LABELS_ARTIFACTS_DIR)
benchmark-placement: benchmark_dir = $(PLACEMENT_ARTIFACTS_DIR)
benchmark-placement: export PLACEMENT_SMOKE := $(placement_smoke)
benchmark-detail benchmark-labels benchmark-placement:
	@$(MAKE) --no-print-directory build app=workbench
	@mkdir -p "$(benchmark_dir)"
	@set -eu; \
		results=$$(mktemp -d "$(abspath $(benchmark_dir))/run.XXXXXXXX"); \
		printf '%s diagnostics: %s/report.json\n' "$@" "$$results"; \
		dirty=0; test -z "$$(git status --porcelain)" || dirty=1; \
		docker run --rm --init --network none --shm-size=256m \
			--user "$$(id -u):$$(id -g)" --env HOME=/tmp --env DETAIL_WIDTH --env DETAIL_DPR \
			--env BENCHMARK_SHA="$$(git rev-parse HEAD)" --env BENCHMARK_TREE="$$(git rev-parse HEAD^{tree})" \
			--env BENCHMARK_DIRTY="$$dirty" \
			--env PLACEMENT_SMOKE \
			--mount "type=bind,src=$(CURDIR)/node_modules,dst=/workspace/node_modules,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench,dst=/workspace/apps/workbench,readonly" \
			--mount "type=bind,src=$$results,dst=/results" \
			--env PLAYWRIGHT_IMAGE="$(PLAYWRIGHT_IMAGE)" \
			--mount "type=bind,src=$(CURDIR)/packages/strategl/dist,dst=/workspace/packages/strategl/dist,readonly" \
			--workdir /workspace/apps/workbench "$(PLAYWRIGHT_IMAGE)" \
			node benchmark/$(patsubst benchmark-%,%,$@).mjs /results/report.json

.PHONY: opening-inputs opening-routes test-opening benchmark-opening
opening-inputs:
	@mkdir -p "$(OPENING_DIR_ABS)/inputs"
	@docker run --rm --init --network none --user "$$(id -u):$$(id -g)" --env HOME=/tmp \
		-v "$(CURDIR)/docs/adr/packing:/study:ro" -v "$(OPENING_DIR_ABS)/inputs:/inputs" \
		-w /study "$(PLAYWRIGHT_IMAGE)" node opening.mjs inputs /inputs

opening-routes:
	@$(MAKE) --no-print-directory build package=strategl
	@mkdir -p "$(OPENING_DIR_ABS)"
	@$(MAKE) --no-print-directory exec command='node docs/adr/packing/opening.mjs routes' > "$(OPENING_DIR_ABS)/routes.jsonl"
	@cat "$(OPENING_DIR_ABS)/routes.jsonl"

test-opening: opening-inputs
	@set -eu; \
		results=$$(mktemp -d "$(OPENING_DIR_ABS)/matrix.XXXXXXXX"); \
		printf 'Opening matrix: %s\n' "$$results"; \
		docker run --rm --init --network none --shm-size=512m \
			--user "$$(id -u):$$(id -g)" --env HOME=/tmp --env OPENING_CASES \
			-v "$(CURDIR)/node_modules:/workspace/node_modules:ro" \
			-v "$(CURDIR)/packages/strategl:/workspace/packages/strategl:ro" \
			-v "$(CURDIR)/packages/strategl/opening:/workspace/apps/workbench/opening:ro" \
			-v "$(CURDIR)/apps/workbench/node_modules:/workspace/apps/workbench/node_modules:ro" \
			-v "$(OPENING_DIR_ABS)/inputs:/inputs:ro" -v "$$results:/probe" \
			-w /workspace/packages/strategl "$(PLAYWRIGHT_IMAGE)" \
			sh -ec 'node node_modules/tsdown/dist/run.mjs --config opening/tsdown.config.mjs && node /workspace/apps/workbench/opening/run.mjs'

.PHONY: benchmark-motion
benchmark-motion benchmark-opening: export BENCHMARK_CDP := $(cdp)
benchmark-motion benchmark-opening: opening-inputs
	@$(MAKE) --no-print-directory build package=strategl
	@set -eu; \
		results=$$(mktemp -d "$(OPENING_DIR_ABS)/benchmark.XXXXXXXX"); \
		printf 'Opening benchmark: %s\n' "$$results"; \
		dirty=0; test -z "$$(git status --porcelain)" || dirty=1; \
		set -- --network none; \
		if test -n "$$BENCHMARK_CDP" || test -n "$(profile)"; then \
			test -n "$$BENCHMARK_CDP" && test -f "$(profile)" || { echo 'Usage: make $@ cdp=http://127.0.0.1:9222 profile=operator.json'; exit 2; }; \
			set -- --network host -v "$(abspath $(profile)):/operator.json:ro"; \
			if test -t 0; then set -- "$$@" -it; fi; \
		fi; \
		docker run --rm --init "$$@" --shm-size=512m --user "$$(id -u):$$(id -g)" --env HOME=/tmp \
			--env BENCHMARK_CDP --env BENCHMARK_SHA="$$(git rev-parse HEAD)" \
			--env BENCHMARK_TREE="$$(git rev-parse HEAD^{tree})" --env BENCHMARK_DIRTY="$$dirty" --env OPENING_CASES \
			-v "$(CURDIR)/node_modules:/workspace/node_modules:ro" \
			-v "$(CURDIR)/apps/workbench:/workspace/apps/workbench:ro" \
			-v "$(CURDIR)/packages/strategl/dist:/workspace/packages/strategl/dist:ro" \
			-v "$(CURDIR)/packages/strategl/package.json:/workspace/packages/strategl/package.json:ro" \
			-v "$(OPENING_DIR_ABS)/inputs:/inputs:ro" -v "$$results:/results" \
			-w /workspace/apps/workbench "$(PLAYWRIGHT_IMAGE)" node benchmark/open.mjs /inputs /results $@

.PHONY: verify-m1
verify-m1: export PLAYWRIGHT_IMAGE := $(PLAYWRIGHT_IMAGE)
verify-m1: export M1_CDP := $(cdp)
verify-m1: export M1_PROFILE := $(profile)
verify-m1:
	@bash apps/workbench/benchmark/verify-m1.sh

.PHONY: prepare-m1 measure-m1
prepare-m1 measure-m1 verify-m1: export M1_PREPARED := $(prepared)
prepare-m1 measure-m1: export M1_PREPARE_NETWORK := $(or $(prepare_network),host)
prepare-m1 measure-m1: export PLAYWRIGHT_IMAGE := $(PLAYWRIGHT_IMAGE)
measure-m1: export M1_CDP := $(cdp)
measure-m1: export M1_PROFILE := $(profile)
measure-m1: export M1_CHROME := $(chrome)
measure-m1: export M1_DPR := $(dpr)
prepare-m1 measure-m1:
	@bash apps/workbench/benchmark/measure-m1.sh $(patsubst %-m1,%,$@)
