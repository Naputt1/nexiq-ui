# nexiq-ui

`nexiq-ui` is the desktop app for exploring React component graphs, project structure, snapshots, and git-aware analysis views powered by nexiq.

## Key Features

- Guided project setup flow for opening and configuring a codebase to analyse.
- Interactive graph exploration for component relationships and dependency paths.
- Snapshot and view generation support for storing and revisiting analysis output.
- Git-focused panels for history, change trees, and diff-driven inspection.
- Project and global settings screens for tuning how analysis runs locally.
- Extension-backed views that can surface custom detail panels and tasks.

## How It Fits With `nexiq`

`nexiq-ui` is the desktop frontend for the `nexiq` monorepo.

- The Electron main process starts or connects to the backend server from the sibling `nexiq` repository.
- The renderer loads shared contracts and the extension SDK outputs from `../nexiq/packages/...`.
- The backend communicates with the app over WebSocket while the UI handles project selection, graph rendering, and local state.

In practice, local UI development expects the `nexiq` repo to be checked out as a sibling directory and its required packages to be built.

## Quick Start

### Requirements

- Node.js
- `pnpm`
- A sibling checkout of `nexiq` at `../nexiq` (or set `NEXIQ_REPO` in `.env.local`)

### Install

```bash
cd nexiq-ui
pnpm install
```

### Run The App (Development)

`pnpm dev` will automatically build the required `@nexiq/*` packages (via Turborepo in the sibling repo) and link them before starting Vite:

```bash
pnpm dev
```

### Production Build

```bash
pnpm build
```

### Configuration

If your `nexiq` repo is at a different path, create a `.env.local` file:

```env
NEXIQ_REPO=/absolute/path/to/nexiq
```

`.env.local` is gitignored — safe for per-machine setup.

If the `nexiq` repo is not found, the app will use the published versions from npm.

## Main Scripts

- `pnpm setup` builds and links local `@nexiq/*` packages from the sibling repo (runs automatically before `dev` and `build`).
- `pnpm dev` builds/link local packages, then starts the Vite and Electron development workflow.
- `pnpm build` builds/link local packages, then builds the renderer and Electron bundles with `electron-builder`.
- `pnpm build:vite` builds the renderer and Electron entrypoints without packaging.
- `pnpm preview` previews the built Vite app.
- `pnpm typecheck` runs the TypeScript build checks.
- `pnpm lint` runs ESLint.
- `pnpm test` runs the Vitest suite.
- `pnpm test:e2e` runs the Playwright end-to-end suite.
- `pnpm test:coverage` builds with coverage instrumentation, runs e2e coverage, and merges results.

## Architecture

- Electron main process manages windows, local persistence, snapshot databases, and backend process coordination.
- React renderer provides the graph UI, settings pages, setup flow, and extension-driven panels.
- The backend server from `nexiq` provides project analysis and runtime data over WebSocket.

This split keeps analysis logic in the core monorepo while the desktop app focuses on visual exploration and workflow.

## Development Notes

- The app can use local `@nexiq/*` packages from the sibling `nexiq` repo via `scripts/link-extensions.sh`. It reads `NEXIQ_REPO` from `.env.local` (defaults to `../nexiq`) and uses Turborepo to build only changed packages before linking.
- If the backend server bundle is not found automatically, the app supports pointing at a built server via `REACT_MAP_SERVER_PATH`.
- Production packaging uses the repository's `build-electron.sh` script and `electron-builder`.
- The renderer stack is Vite, React, Tailwind, and Electron, with Vitest for unit tests and Playwright for e2e coverage.
