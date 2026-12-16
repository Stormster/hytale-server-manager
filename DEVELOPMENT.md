# Development cheat sheet

**Repo:** `hytale-server-manager` (Hytale Server Manager).

## One-time setup

```bash
cd hytale-server-manager
npm ci
pip install -r backend/requirements.txt
npm run build:backend    # builds the sidecar that `npm run dev` copies and runs
copy .env.example .env    # Windows — optional local overrides (cp on Linux)
```

## Commands to remember

| Goal | Command |
|------|---------|
| Run desktop app | `npm run dev` |
| Dev with Remote UI (frozen feature) | `npm run dev:remote` |
| Backend tests | `npm run test` |
| Bump manager version | `npm run bump:patch` (or `bump:minor` / `bump:major`) |
| Build installer (Windows or Linux package) | `npm run release` |
| Installer + VirusTotal | `npm run release:full` |

Same tasks via CLI: `.\scripts\hsm.ps1 dev` or `npm run hsm -- dev` (`npm run hsm -- help` lists everything)

## Ship a manager release

1. `npm run bump:patch` — updates `package.json` and syncs version to `backend/config.py`, `tauri.conf.json`, `Cargo.toml`
2. `npm run release` — builds PyInstaller sidecar + Tauri bundle
3. Artifacts: `src-tauri/target/release/bundle/`
4. Create a GitHub release on [Stormster/hytale-server-manager](https://github.com/Stormster/hytale-server-manager/releases)

## Running the backend on its own

`npm run dev` needs nothing extra: Tauri generates a token and passes it to the backend.

The backend refuses to start without a token. To run it by hand:

| Goal | Bash (from `backend/`) | PowerShell (from `backend\`) |
|------|---------|---------|
| With auth (send `X-Backend-Token`) | `HYTALE_BACKEND_TOKEN=<any string> python main.py` | `$env:HYTALE_BACKEND_TOKEN='<any string>'; py -3 main.py` |
| Without auth, for `npm run dev:vite` in a browser | `HSM_DEV_NO_AUTH=1 python main.py` | `$env:HSM_DEV_NO_AUTH='1'; py -3 main.py` |

`HSM_DEV_NO_AUTH=1` works only from source; a built (frozen) backend ignores it.
CORS allows the Tauri webview origins, plus `http://localhost:1420` when run from source.
Add more origins with `HSM_ALLOWED_ORIGINS` (comma-separated).

## You rarely run these directly

| Command | When |
|---------|------|
| `npm run build:backend` | Once before the first `dev`, and after backend code changes. `release` runs it too |
| `npm run version:sync` | Auto-runs on bump and release |
| `npm run dev:vite` | Started automatically by Tauri during `dev` |

## Legacy script names

Old names still work: `tauri:dev`, `build:release:no-vt`, `build:release`, `version:bump:patch`, etc.

## Maintainer-only: experimental addon

These need files that are not in this repo, so they fail for other contributors. Ignore them unless you maintain the addon.

| Command | Needs |
|---------|-------|
| `npm run dev:addon` / `npm run tauri:dev:addons` | `scripts/tauri-dev-addons.js` (gitignored) and the private sibling repo `../hytale-server-manager-experimental` |
| `npm run hsm -- addon build` / `addon test` | The same sibling repo (override the path with `HSM_EXPERIMENTAL_ADDON_REPO`) |

`scripts/hsm.mjs` also has `website` and `remote` commands that expect sibling checkouts (`../hytale-manager-website`, `../hytale-remote`).

## Related repos

| Repo | `hsm` shortcuts |
|------|-----------------|
| hytale-remote (private) | `hsm remote build` |
