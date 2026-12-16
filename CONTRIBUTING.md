# Contributing to Hytale Server Manager

## Prerequisites

- **Node.js** 22.22.2+ (the script tests import a `.ts` file, and jsdom 31 needs 22.22.2 or newer)
- **Rust** (stable) — for Tauri
- **Python** 3.12+ — for the FastAPI backend
- On Linux: WebKit/GTK dev packages (see `.github/workflows/build.yml`)

## Setup

```bash
npm ci
pip install --require-hashes --only-binary=:all: -r backend/requirements.txt -r backend/requirements-build.txt -r backend/requirements-dev.txt
npm run build:backend
```

## Development

See **[DEVELOPMENT.md](DEVELOPMENT.md)** for the full cheat sheet (daily commands, releases).

```bash
npm run dev              # Desktop app
```

The backend listens on a dynamic localhost port; Tauri injects `HYTALE_BACKEND_TOKEN` for API auth in release builds.

Copy `.env.example` to `.env` if you need optional local overrides.

## Environment variables

See `.env.example` and [DEVELOPMENT.md](DEVELOPMENT.md). Key vars:

| Variable               | Purpose                                                |
| ---------------------- | ------------------------------------------------------ |
| `HSM_ENABLE_REMOTE`    | Set to `1` for Remote UI (or use `npm run dev:remote`) |
| `HYTALE_ROOT_DIR`      | Default server data root (optional)                    |
| `HYTALE_BACKEND_TOKEN` | Backend auth token (set by Tauri in production)        |

## Scripts

| Command                 | Description                                                                              |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| `npm run dev`           | Desktop app (Tauri + backend)                                                            |
| `npm run build:local`   | Unsigned installer build on this machine (Windows installer or Linux package)            |
| `npm test`              | Everything: backend pytest, Vitest and script tests                                      |
| `npm run test:backend`  | Backend pytest                                                                           |
| `npm run test:web`      | Frontend unit tests (Vitest, jsdom)                                                      |
| `npm run test:scripts`  | Tests for the release/version scripts                                                    |
| `npm run lint`          | Biome lint and format check (what CI runs); `npm run lint:fix` / `npm run format` fix it |
| `npm run typecheck`     | `tsc -b`                                                                                 |
| `npm run check:secrets` | Scan for accidental secrets                                                              |

## Project layout

- `src/` — React UI
- `src-tauri/` — Tauri/Rust shell
- `backend/` — FastAPI server and services
- `scripts/` — Build and dev helpers

## Pull requests

- Run `npm run check:secrets` before pushing.
- CI has a fast `lint` job. Run the same checks locally: `npm run lint`, `npm run typecheck`, `npm test`,
  `python -m ruff check backend`, `python -m ruff format --check backend`, `python -m mypy`
  and `cargo fmt --manifest-path src-tauri/Cargo.toml --check`.
- Optional: `pip install pre-commit && pre-commit install` runs gitleaks, ruff and Biome on commit.
- CI builds Windows and Linux on push/PR to `main`/`master`.
- Releases are cut by the maintainer with `npm run release` (see [DEVELOPMENT.md](DEVELOPMENT.md#releasing)); don't bump versions in PRs.

## Related repos

- [hytale-remote](https://github.com/Stormster/Hytale-Remote) — Hosted-server remote plugin
