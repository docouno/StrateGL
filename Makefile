include .devkit/runtime/devkit.mk

PLAYWRIGHT_IMAGE := mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f
WEBGL_ARTIFACTS_DIR ?= .artifacts/webgl

.PHONY: test-webgl
test-webgl:
	@mkdir -p "$(WEBGL_ARTIFACTS_DIR)"
	@set -eu; \
		results=$$(mktemp -d "$(abspath $(WEBGL_ARTIFACTS_DIR))/run.XXXXXXXX"); \
		printf 'WebGL test results: %s\n' "$$results"; \
		docker run --rm --init --network none --shm-size=256m \
			--user "$$(id -u):$$(id -g)" --env HOME=/tmp \
			--mount "type=bind,src=$(CURDIR)/node_modules,dst=/workspace/node_modules,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench/node_modules,dst=/workspace/apps/workbench/node_modules,readonly" \
			--mount "type=bind,src=$(CURDIR)/apps/workbench/webgl,dst=/workspace/apps/workbench/webgl,readonly" \
			--mount "type=bind,src=$$results,dst=/test-results" \
			--workdir /workspace/apps/workbench "$(PLAYWRIGHT_IMAGE)" \
			node node_modules/@playwright/test/cli.js test --config webgl/playwright.config.ts --output /test-results/output
