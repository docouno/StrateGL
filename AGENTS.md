# StrateGL repository guide

- Put domain-neutral TypeScript in `packages/strategl`. Keep the library entry points ESM and safe to import in Node. Keep `strategl/layout` independent of browser and GPU APIs.
- Put Workbench UI and browser tests in `apps/workbench`. Import library code through the public `strategl` entry points.
- Use `make setup`, `make doctor` and `make check test build`. From a clean checkout, run `make check test build package` to include npm packaging checks in the same build. Run `make test-webgl` for the full browser suite or select a [CI group](docs/workbench.md#verify-the-build) with `group=engine`, `group=workbench`, or `group=benchmark`.
- Manage dependencies through the containerized workspace workflow in the [Devkit guide](.devkit/runtime/GUIDE.md). Update managed `.devkit` files through Make targets.
- Keep generated outputs and local environment files out of Git. See the [README](README.md) for setup and Workbench commands.
