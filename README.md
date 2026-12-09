# StrateGL

StrateGL is a TypeScript library for visualizing spatial graphs. This repository contains the library and its browser workbench.

- [`packages/strategl`](packages/strategl) is the `strategl` ESM package. Its three entry points are safe to import in Node. `strategl` exposes a browser engine with the Prisms theme, a WorldPack compiler, a WebGL 2 renderer, CPU picking, and accessible navigation. `strategl/layout` packs and indexes headless scenes, and `strategl/worker` defines the transport and fallback types.
- [`apps/workbench`](apps/workbench) is a private React app that displays the library version through its public package export.

Start with the [engine runtime guide](docs/engine.md) to mount a graph, navigate, and render live specimen previews. See [World packs and Assembly](docs/world-packs.md) to render Prisms and author a pack. See [Render backend](docs/render-backend.md) for a first frame, retained resources, and context recovery. See [Viewport camera and frame loop](docs/viewport.md) for a browser example, projection units and input handling. See [Spatial snapshots](docs/spatial-snapshots.md) for chunk ownership, the column format and a runnable Node example.

See [Picking and focus](docs/picking-and-focus.md) to query visible chunks, resolve pointer hits, manage interaction state and add keyboard focus.

## Develop

Use Linux (x86-64 or ARM64) with a POSIX shell, GNU coreutils, `awk`, and `grep`. Install Git, GNU Make, `curl`, and system CA certificates. Use a local Docker Engine with Docker Compose 5.0 or later.

The initial setup downloads the pinned tools, container images, and dependencies. See [Devkit 0.6.0](https://github.com/docouno/devkit/releases/tag/v0.6.0).

```sh
make setup
make doctor
make check
make test
make build
make package package=strategl
```

Run the packaging command from a clean Git checkout. It writes the npm tarball and a validation receipt to `packages/strategl/release/`. See the [Devkit project guide](.devkit/runtime/GUIDE.md) for additional commands and the dependency workflow.

## Browser smoke test

After `make setup`, run `make test-webgl` to build the library and check the public engine API, detail switching, input and ARIA, retained GPU updates, context recovery, and specimen previews in headless Chromium with SwiftShader. The first run pulls a separate pinned Playwright image. Test results are stored under `.artifacts/webgl/`.

## Open the workbench

```sh
make up app=workbench headless=1
make info
```

Open the loopback URL reported by `make info`. The Vite development server reads the library directly from its workspace source so edits appear as you work.

Run `make down` to stop the server. Use `make down cleanup=1` to also release the checkout's port lease.

## License

[MIT](LICENSE)
