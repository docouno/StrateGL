# StrateGL repository guide

- Put domain-neutral TypeScript in `packages/strategl`. Keep the library entry points ESM and safe to import in Node. Keep `strategl/layout` independent of browser and GPU APIs.
- Put Workbench UI and browser tests in `apps/workbench`. Import library code through the public `strategl` entry points.
- Use `make setup`, `make check`, `make test`, and `make build`. Use `make test-webgl` for the browser smoke test and `make package package=strategl` from a clean checkout for npm packaging checks.
- Manage dependencies through the containerized workspace workflow in the [Devkit guide](.devkit/runtime/GUIDE.md). Update managed `.devkit` files through Make targets.
- Keep generated outputs and local environment files out of Git. See the [README](README.md) for setup and Workbench commands.
