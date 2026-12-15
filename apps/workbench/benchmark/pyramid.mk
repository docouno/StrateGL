PYRAMID_ARTIFACTS_DIR ?= .artifacts/26/pyramid

NAVIGATION_ARTIFACTS_DIR ?= .artifacts/27-load-map-regions

.PHONY: benchmark-pyramid benchmark-navigation
benchmark-pyramid: export PYRAMID_CASES := $(pyramid_cases)
benchmark-pyramid: export BENCHMARK_CDP := $(cdp)
benchmark-pyramid: map_output = $(PYRAMID_ARTIFACTS_DIR)
benchmark-pyramid: map_build = package=strategl
benchmark-pyramid: map_script = pyramid
benchmark-navigation: export NAVIGATION_CASES := $(navigation_cases)
benchmark-navigation: export BENCHMARK_CDP :=
benchmark-navigation: map_output = $(NAVIGATION_ARTIFACTS_DIR)
benchmark-navigation: map_build = app=workbench
benchmark-navigation: map_script = navigation
benchmark-pyramid benchmark-navigation:
	@test -z "$$BENCHMARK_CDP" || test -f "$(profile)" || { echo 'Supply profile=operator.json with cdp=URL'; exit 2; }
	@$(MAKE) --no-print-directory build $(map_build)
	@mkdir -p "$(map_output)"
	@set -eu; \
		results=$$(mktemp -d "$(abspath $(map_output))/run.XXXXXXXX"); \
		printf '$(map_script) report: %s/report.json\n' "$$results"; \
		dirty=0; test -z "$$(git status --porcelain)" || dirty=1; \
		set -- --network none; \
		if test -n "$$BENCHMARK_CDP"; then \
			set -- --network host --mount "type=bind,src=$(abspath $(profile)),dst=/operator.json,readonly"; \
			if test -t 0; then set -- "$$@" -it; fi; \
		fi; \
		docker run --rm --init "$$@" --shm-size=256m --user "$$(id -u):$$(id -g)" --env HOME=/tmp \
			--env BENCHMARK_CDP --env PYRAMID_CASES --env NAVIGATION_CASES --env BENCHMARK_DIRTY="$$dirty" \
			--env BENCHMARK_SHA="$$(git rev-parse HEAD)" --env BENCHMARK_TREE="$$(git rev-parse HEAD^{tree})" \
			--mount "type=bind,src=$(CURDIR)/node_modules,dst=/workspace/node_modules,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench,dst=/workspace/apps/workbench,readonly" \
			--mount "type=bind,src=$(CURDIR)/packages/strategl/dist,dst=/workspace/packages/strategl/dist,readonly" \
			--mount "type=bind,src=$(CURDIR)/packages/strategl/package.json,dst=/workspace/packages/strategl/package.json,readonly" \
			--mount "type=bind,src=$$results,dst=/results" \
			--workdir /workspace/apps/workbench "$(PLAYWRIGHT_IMAGE)" \
			node benchmark/$(map_script).mjs /results
