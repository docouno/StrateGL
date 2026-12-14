include .devkit/runtime/devkit.mk
include apps/workbench/benchmark/pyramid.mk

TRANSFER_ARTIFACTS_DIR ?= .artifacts/23-adapt-detail-across-regions/transfer
DETAIL_ARTIFACTS_DIR ?= .artifacts/24-interruptible-detail-transitions/benchmark
BENCHMARK_ARTIFACTS_DIR ?= .artifacts/8-visual-workbench-and-benchmarks/benchmark

PLAYWRIGHT_IMAGE := mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f
WEBGL_ARTIFACTS_DIR ?= .artifacts/webgl

.PHONY: test-webgl update-workbench-snapshots
update-workbench-snapshots: snapshot_mount = --mount "type=bind,src=$(CURDIR)/apps/workbench/webgl/baselines,dst=/workspace/apps/workbench/webgl/baselines"
update-workbench-snapshots: snapshot_options = --update-snapshots=all --grep @snapshot
test-webgl update-workbench-snapshots:
	@$(MAKE) --no-print-directory build app=workbench
	@mkdir -p "$(WEBGL_ARTIFACTS_DIR)"
	@set -eu; \
		results=$$(mktemp -d "$(abspath $(WEBGL_ARTIFACTS_DIR))/run.XXXXXXXX"); \
		printf 'WebGL test results: %s\n' "$$results"; \
		docker run --rm --init --network none --shm-size=256m \
			--user "$$(id -u):$$(id -g)" --env HOME=/tmp \
			--mount "type=bind,src=$(CURDIR)/node_modules,dst=/workspace/node_modules,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench/node_modules,dst=/workspace/apps/workbench/node_modules,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench/webgl,dst=/workspace/apps/workbench/webgl,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench/benchmark,dst=/workspace/apps/workbench/benchmark,readonly" \
			$(snapshot_mount) \
			--mount "type=bind,src=$(CURDIR)/apps/workbench/dist,dst=/workspace/apps/workbench/dist,readonly" \
			--mount "type=bind,src=$(CURDIR)/packages/strategl/dist,dst=/workspace/packages/strategl/dist,readonly" \
			--mount "type=bind,src=$(CURDIR)/packages/strategl/package.json,dst=/workspace/packages/strategl/package.json,readonly" \
			--mount "type=bind,src=$$results,dst=/test-results" \
			--workdir /workspace/apps/workbench "$(PLAYWRIGHT_IMAGE)" \
			sh -ec 'node node_modules/typescript/bin/tsc -p webgl/types && \
				node node_modules/typescript/bin/tsc -p webgl/types/tsconfig.browser.json && \
				node node_modules/@playwright/test/cli.js test --config webgl/playwright.config.ts --output /test-results/output $(snapshot_options)'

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

.PHONY: benchmark-detail
benchmark-detail: export DETAIL_WIDTH := $(or $(detail_width),640)
benchmark-detail: export DETAIL_DPR := $(or $(detail_dpr),1)
benchmark-detail:
	@$(MAKE) --no-print-directory build app=workbench
	@mkdir -p "$(DETAIL_ARTIFACTS_DIR)"
	@set -eu; \
		results=$$(mktemp -d "$(abspath $(DETAIL_ARTIFACTS_DIR))/run.XXXXXXXX"); \
		printf 'Detail transition diagnostics: %s/report.json\n' "$$results"; \
		dirty=0; test -z "$$(git status --porcelain)" || dirty=1; \
		docker run --rm --init --network none --shm-size=256m \
			--user "$$(id -u):$$(id -g)" --env HOME=/tmp --env DETAIL_WIDTH --env DETAIL_DPR \
			--env BENCHMARK_SHA="$$(git rev-parse HEAD)" --env BENCHMARK_TREE="$$(git rev-parse HEAD^{tree})" \
			--env BENCHMARK_DIRTY="$$dirty" \
			--mount "type=bind,src=$(CURDIR)/node_modules,dst=/workspace/node_modules,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench,dst=/workspace/apps/workbench,readonly" \
			--mount "type=bind,src=$$results,dst=/results" \
			--workdir /workspace/apps/workbench "$(PLAYWRIGHT_IMAGE)" \
			node benchmark/detail.mjs /results/report.json
