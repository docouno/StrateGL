PYRAMID_ARTIFACTS_DIR ?= .artifacts/26/pyramid

.PHONY: benchmark-pyramid
benchmark-pyramid: export PYRAMID_CASES := $(pyramid_cases)
benchmark-pyramid: export BENCHMARK_CDP := $(cdp)
benchmark-pyramid:
	@test -z "$$BENCHMARK_CDP" || test -f "$(profile)" || { echo 'Supply profile=operator.json with cdp=URL'; exit 2; }
	@$(MAKE) --no-print-directory build package=strategl
	@mkdir -p "$(PYRAMID_ARTIFACTS_DIR)"
	@set -eu; \
		results=$$(mktemp -d "$(abspath $(PYRAMID_ARTIFACTS_DIR))/run.XXXXXXXX"); \
		printf 'Pyramid report: %s/report.json\n' "$$results"; \
		dirty=0; test -z "$$(git status --porcelain)" || dirty=1; \
		set -- --network none; \
		if test -n "$$BENCHMARK_CDP"; then \
			set -- --network host --mount "type=bind,src=$(abspath $(profile)),dst=/operator.json,readonly"; \
			if test -t 0; then set -- "$$@" -it; fi; \
		fi; \
		docker run --rm --init "$$@" --shm-size=256m --user "$$(id -u):$$(id -g)" --env HOME=/tmp \
			--env BENCHMARK_CDP --env PYRAMID_CASES --env BENCHMARK_DIRTY="$$dirty" \
			--env BENCHMARK_SHA="$$(git rev-parse HEAD)" --env BENCHMARK_TREE="$$(git rev-parse HEAD^{tree})" \
			--mount "type=bind,src=$(CURDIR)/node_modules,dst=/workspace/node_modules,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench,dst=/workspace/apps/workbench,readonly" \
			--mount "type=bind,src=$(CURDIR)/packages/strategl/dist,dst=/workspace/packages/strategl/dist,readonly" \
			--mount "type=bind,src=$(CURDIR)/packages/strategl/package.json,dst=/workspace/packages/strategl/package.json,readonly" \
			--mount "type=bind,src=$$results,dst=/results" \
			--workdir /workspace/apps/workbench "$(PLAYWRIGHT_IMAGE)" \
			node benchmark/pyramid.mjs /results
