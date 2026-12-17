# Development cheat sheet

**Repo:** `hytale-server-manager` (Hytale Server Manager).

## One-time setup

Needs Node 22.22.2+ (the script tests import a `.ts` file, and jsdom 31 needs it), Python 3.12 and stable Rust.

```bash
cd hytale-server-manager
npm ci
pip install --require-hashes --only-binary=:all: -r backend/requirements.txt -r backend/requirements-build.txt -r backend/requirements-dev.txt
npm run build:backend    # builds the sidecar that `npm run dev` copies and runs
copy .env.example .env    # Windows — optional local overrides (cp on Linux)
```

## Commands to remember

| Goal                                        | Command                                                                                                                            |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Run desktop app                             | `npm run dev`                                                                                                                      |
| Dev with Remote UI (frozen feature)         | `npm run dev:remote`                                                                                                               |
| All tests (backend, frontend, scripts)      | `npm test`                                                                                                                         |
| Backend tests (pytest)                      | `npm run test:backend`                                                                                                             |
| Frontend unit tests (Vitest)                | `npm run test:web`                                                                                                                 |
| Release script tests                        | `npm run test:scripts`                                                                                                             |
| Lint and format check (Biome)               | `npm run lint` (fix: `npm run lint:fix`)                                                                                           |
| Type-check the frontend                     | `npm run typecheck`                                                                                                                |
| Python lint, format, types                  | `python -m ruff check backend`, `python -m ruff format backend`, `python -m mypy`                                                  |
| Rust format and lint                        | `cargo fmt --manifest-path src-tauri/Cargo.toml`, `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` |
| **Ship a release**                          | `npm run release -- patch` (or `minor` / `major`), see [Releasing](#releasing)                                                     |
| Build an unsigned installer on this machine | `npm run build:local`                                                                                                              |
| Local installer + VirusTotal                | `npm run build:local:vt`                                                                                                           |

Same tasks via CLI: `.\scripts\hsm.ps1 dev` or `npm run hsm -- dev` (`npm run hsm -- help` lists everything)

## Updating Python dependencies

The sidecar's packages are locked with hashes, and every install site (CI, release, `scripts/build-backend.*`) uses `pip install --require-hashes`. Never edit the `.txt` files by hand.

- `backend/requirements.in`: runtime dependencies (floors only)
- `backend/requirements-build.in`: PyInstaller. The release job that holds the signing key installs only this and the runtime lock.
- `backend/requirements-dev.in`: pytest, ruff, mypy. Never installed in the release job.

Both `.in` files are constrained to the pins in `requirements.txt`, so compile the runtime file first.

To change a dependency, edit the `.in` file and regenerate the locks (needs [uv](https://docs.astral.sh/uv/); `pip install uv` in a venv works). The locks are cross-platform (Windows and Linux, x86_64 and aarch64) for Python 3.12:

```bash
uv pip compile --universal --generate-hashes --python-version 3.12 backend/requirements.in -o backend/requirements.txt
uv pip compile --universal --generate-hashes --python-version 3.12 backend/requirements-build.in -o backend/requirements-build.txt
uv pip compile --universal --generate-hashes --python-version 3.12 backend/requirements-dev.in -o backend/requirements-dev.txt
```

To upgrade everything, add `--upgrade`. Commit the `.in` and `.txt` files together.

## Releasing

Releases are built by GitHub Actions ([`.github/workflows/release.yml`](.github/workflows/release.yml)), not on your PC.

1. Write the release notes for users in `release-notes/X.Y.Z.md` (the version you are about to
   release; see [`release-notes/README.md`](release-notes/README.md)). Either merge the file to
   `main` in a PR, or keep it anywhere and pass it to the release script in the next step.
2. On an up-to-date `main` with no uncommitted changes, run `npm run release -- patch` (or `minor` / `major`),
   adding `--notes path/to/notes.md` if the notes file is not committed yet.
   - It refuses to run unless you are on `main`, tracked files are unchanged (untracked files are
     fine), and `main` matches `origin/main`.
   - It needs the notes: `release-notes/X.Y.Z.md` already committed, or `--notes <file>`, which it
     copies to `release-notes/X.Y.Z.md` and commits with the version bump. It refuses an empty file.
     `--generated-notes` releases without notes; the app then shows GitHub's generated list of PR titles.
   - It bumps the version in `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`,
     `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` and `backend/config.py`.
   - It commits `Release vX.Y.Z`, tags `vX.Y.Z`, pushes both in one atomic push, and prints the Actions link.
   - If a step fails after the bump, it prints the exact `git` commands that undo it (and, for a
     failed push, the command to retry). Nothing reaches GitHub unless the push succeeds.
   - Add `--dry-run` to see what it would do, including where the notes come from, without changing anything.
3. Wait for the **Release** workflow to go green (about 30 minutes; Windows and Linux build one after the other).
   It creates a **draft** release containing:
   - `Hytale.Server.Manager_X.Y.Z_x64-setup.exe` (Windows),
   - `.AppImage` and `.deb` (Linux x86_64),
   - their `.sig` files and `latest.json` (the in-app updater reads these),
   - the notes from `release-notes/X.Y.Z.md` followed by GitHub's **Full Changelog** link
     (or, without the file, GitHub's generated notes and a warning on the run), plus VirusTotal
     links once that job finishes.
4. Open [Releases](https://github.com/Stormster/hytale-server-manager/releases), review the draft
   (edit the notes if you like, see below), and click **Publish release**.
   Nobody sees anything until then: the app and `/releases/latest` ignore drafts.
   Never tick **Set as a pre-release**: `/releases/latest` skips pre-releases, so users would not get it.
   Never create a release by hand either: without the workflow's `latest.json` the in-app update check
   fails, and installed copies only show a link to the release page.

About editing the notes: the workflow reads `release-notes/X.Y.Z.md` from the tagged commit and
puts it in `latest.json` (the `notes` field), and the app's **Updates** page shows that copy.
Edits you make to the draft later change only the release page (which the dashboard's
**What's new** link opens), not the in-app text, so get the notes file right before tagging.

To fix the in-app text after tagging, correct `release-notes/X.Y.Z.md` in your checkout and
replace `latest.json` on the draft before publishing, once the workflow has finished (re-running
its build jobs writes `latest.json` again). From the repo root:

```bash
gh release download vX.Y.Z --repo Stormster/hytale-server-manager --pattern latest.json
node -e 'const fs = require("fs"); const j = JSON.parse(fs.readFileSync("latest.json", "utf8")); j.notes = fs.readFileSync("release-notes/X.Y.Z.md", "utf8").replace(/\r/g, "").trimEnd(); fs.writeFileSync("latest.json", JSON.stringify(j, null, 2));'
gh release upload vX.Y.Z latest.json --repo Stormster/hytale-server-manager --clobber
```

That changes only `notes` and keeps the file valid JSON (a broken `latest.json` breaks the update
check for everyone once published). Delete the downloaded `latest.json` afterwards, edit the draft's
text on the release page to match, and commit the corrected notes file to `main`.

Once published, installed copies (3.3.0 and later) offer the update in the app within 6 hours,
or straight away from **Updates → Check for updates**.
Older versions (3.2.1 and earlier) show "update available" with a link to the release page.

If a build fails, fix it on `main` and release the next patch version, then delete the failed
version's leftover draft on the Releases page. To retry the same tag without a code change, re-run
the failed jobs in Actions (the draft is reused and its assets replaced). Never rebuild a version
that is already published; bump instead.

To try the workflow without releasing: **Actions → Release → Run workflow** with **dry run** ticked,
on any branch. It builds and verifies both platforms and uploads the installers as workflow
artifacts only. A dry run never gets the real signing key (see below): it signs with a throwaway
key made for that run and checks the signatures against it. Those builds can't be installed as
updates (the app trusts only the real key); use them for testing only.

### Updater signing key

Updates are signed. The app ships the **public** key (`plugins.updater.pubkey` in
`src-tauri/tauri.conf.json`) and only installs updates signed with the matching **private** key.

- The private key and its password are the secrets `TAURI_SIGNING_PRIVATE_KEY` and
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` of the GitHub environment **`release`**
  (**Settings → Environments → release**), not repo-level secrets. The environment's deployment
  policy admits only tags matching `v*.*.*`, so only a release tag's run can use the key; a branch
  or a dry run can't. In the workflow only the `build` job enters that environment, and every
  third-party action is pinned to a full commit SHA. `scripts/tests/release-workflow.test.mjs`
  checks both. Keep it that way: never add these secrets at repo level, and never reference them
  from another job. The backup is in the owner's password manager.
- **Never regenerate this key or change the public key.** Every installed copy trusts only this
  key; with a new one, existing installs can never update themselves again and users would have
  to reinstall by hand.
- The release workflow checks every signature against the committed public key and fails if the
  secret and the public key don't match (the Tauri CLI itself only warns).
- Local builds (`npm run build:local`) skip updater signing (`src-tauri/tauri.nosign.conf.json`), so they
  need no key. Don't hand those builds to users.

### VirusTotal

Optional. Add the repo secret `VIRUSTOTAL_API_KEY` (free key from your VirusTotal profile → API key)
with `gh secret set VIRUSTOTAL_API_KEY --repo Stormster/hytale-server-manager` (it prompts for the
value without echoing it), or under **Settings → Secrets and variables → Actions → New repository secret**.
With it, the release workflow scans the draft's installers and appends the report links to the
draft's notes. A detection is reported in the notes, not treated as a failure: judge it before publishing.
VirusTotal's free tier is rate limited; if the scan fails, the draft is still complete: re-run that
job, or publish without the links.
Without it the job is skipped. Locally, put the key in `.env` and run `npm run build:local:vt`.

### Upgrading from the old MSI

Releases up to 3.2.1 also shipped an `.msi`. The `.exe` installer finds an MSI install (same name
and publisher) and uninstalls it first, so MSI users just run the new `.exe` once. Settings and
servers live outside the install folder and are kept.

## Running the backend on its own

`npm run dev` needs nothing extra: Tauri generates a token and passes it to the backend.

The backend refuses to start without a token. To run it by hand:

| Goal                                              | Bash (from `backend/`)                             | PowerShell (from `backend\`)                              |
| ------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------- |
| With auth (send `X-Backend-Token`)                | `HYTALE_BACKEND_TOKEN=<any string> python main.py` | `$env:HYTALE_BACKEND_TOKEN='<any string>'; py -3 main.py` |
| Without auth, for `npm run dev:vite` in a browser | `HSM_DEV_NO_AUTH=1 python main.py`                 | `$env:HSM_DEV_NO_AUTH='1'; py -3 main.py`                 |

`HSM_DEV_NO_AUTH=1` works only from source; a built (frozen) backend ignores it.
CORS allows the Tauri webview origins, plus `http://localhost:1420` when run from source.
Add more origins with `HSM_ALLOWED_ORIGINS` (comma-separated).

## You rarely run these directly

| Command                 | When                                                                                   |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `npm run build:backend` | Once before the first `dev`, and after backend code changes. `build:local` runs it too |
| `npm run version:sync`  | Copies `package.json`'s version everywhere; runs on bump and every build               |
| `npm run version:check` | Fails if any version field disagrees (CI runs it on every release tag)                 |
| `npm run dev:vite`      | Started automatically by Tauri during `dev`                                            |

## Legacy script names

Old names still work: `tauri:dev`, `version:bump:patch`, etc.
`build:release`, `build:release:no-vt` and `release:full` are gone: use `build:local` / `build:local:vt`.
`npm run release` now ships a real release (see [Releasing](#releasing)).

## Maintainer-only: experimental addon

These need files that are not in this repo, so they fail for other contributors. Ignore them unless you maintain the addon.

| Command                                          | Needs                                                                                                           |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `npm run dev:addon` / `npm run tauri:dev:addons` | `scripts/tauri-dev-addons.js` (gitignored) and the private sibling repo `../hytale-server-manager-experimental` |
| `npm run hsm -- addon build` / `addon test`      | The same sibling repo (override the path with `HSM_EXPERIMENTAL_ADDON_REPO`)                                    |

`scripts/hsm.mjs` also has `website` and `remote` commands that expect sibling checkouts (`../hytale-manager-website`, `../hytale-remote`).

## Related repos

| Repo                    | `hsm` shortcuts    |
| ----------------------- | ------------------ |
| hytale-remote (private) | `hsm remote build` |
