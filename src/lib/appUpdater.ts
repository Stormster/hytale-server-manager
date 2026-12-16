/**
 * In-app manager updates (Tauri only).
 *
 * Talks to the Rust commands in src-tauri/src/lib.rs (`check_app_update`,
 * `download_app_update`, `install_app_update`), which wrap tauri-plugin-updater and
 * make sure the backend sidecar is shut down before the Windows installer runs.
 * Every function is a no-op (or reports "not supported") outside the Tauri webview,
 * so the UI keeps working in a plain browser (`npm run dev:vite`) or a headless/web
 * build, where the backend's GitHub release check is used instead.
 */
import { getAuthHeaders, getBaseUrl } from "@/api/client";
import type { ServerStatus } from "@/api/types";
import { countRunningFromStatus, stopAllServersAndWait } from "@/lib/appLifecycle";

export const RELEASES_URL = "https://github.com/Stormster/hytale-server-manager/releases";

/** Must match RESTART_REQUIRED_PREFIX in src-tauri/src/lib.rs. */
const RESTART_REQUIRED_PREFIX = "RESTART_REQUIRED: ";

/** Game servers get this long to stop gracefully before the update is abandoned. */
const STOP_SERVERS_TIMEOUT_MS = 120_000;

export type Installer = "nsis" | "msi" | "deb" | "rpm" | "appimage" | "unknown";

export interface AppUpdateInfo {
  version: string;
  current_version: string;
  date: string | null;
  notes: string | null;
  installer: Installer;
}

type DownloadEvent =
  | { event: "Started"; data: { content_length: number | null } }
  | { event: "Progress"; data: { chunk_length: number } }
  | { event: "Finished" };

export interface DownloadProgress {
  downloaded: number;
  total: number | null;
}

export type UpdatePhase = "downloading" | "stopping" | "installing" | "restarting";

/** An update failure. `restartRequired`: the backend was already shut down; only a restart recovers. */
export class AppUpdateError extends Error {
  constructor(
    message: string,
    readonly restartRequired = false
  ) {
    super(message);
    this.name = "AppUpdateError";
  }
}

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function releasePageUrl(version?: string | null): string {
  return version ? `${RELEASES_URL}/tag/v${version.replace(/^v/, "")}` : `${RELEASES_URL}/latest`;
}

/** .deb (and .rpm) installs need root: the updater asks for a password through pkexec. */
export function needsSystemPassword(info: Pick<AppUpdateInfo, "installer"> | null | undefined): boolean {
  return info?.installer === "deb" || info?.installer === "rpm";
}

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** Check GitHub (latest.json) for a newer manager. Resolves to null when up to date or outside Tauri. */
export async function checkForAppUpdate(): Promise<AppUpdateInfo | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<AppUpdateInfo | null>("check_app_update");
  } catch (err) {
    throw new AppUpdateError(messageOf(err));
  }
}

/** Live running-server count. Throws when the backend can't be asked, so a failure never reads as "0 running". */
async function runningServerCountStrict(): Promise<number> {
  const ctrl = new AbortController();
  const timeoutId = setTimeout(() => ctrl.abort(), 5000);
  try {
    const base = await getBaseUrl();
    const res = await fetch(`${base}/api/server/status`, {
      headers: await getAuthHeaders(),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return countRunningFromStatus((await res.json()) as ServerStatus);
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Download, stop game servers, install, relaunch.
 *
 * Servers keep running during the download and are stopped only once the update is
 * on disk. Installing never starts while a server is still reported running: on
 * Windows the backend's Job Object would otherwise kill it mid-write.
 * On Windows a successful install exits the app (the installer relaunches it), so
 * this promise never resolves there.
 */
export async function downloadAndInstallAppUpdate(handlers: {
  onPhase: (phase: UpdatePhase) => void;
  onProgress: (p: DownloadProgress) => void;
}): Promise<void> {
  if (!isTauri()) throw new AppUpdateError("Updates can only be installed from the desktop app.");
  const { invoke, Channel } = await import("@tauri-apps/api/core");

  handlers.onPhase("downloading");
  let downloaded = 0;
  let total: number | null = null;
  const channel = new Channel<DownloadEvent>();
  channel.onmessage = (msg) => {
    if (msg.event === "Started") total = msg.data.content_length ?? null;
    else if (msg.event === "Progress") downloaded += msg.data.chunk_length;
    else if (msg.event === "Finished" && total == null) total = downloaded;
    handlers.onProgress({ downloaded, total });
  };
  try {
    await invoke("download_app_update", { onEvent: channel });
  } catch (err) {
    throw new AppUpdateError(`Download failed: ${messageOf(err)}`);
  }

  handlers.onPhase("stopping");
  let running: number;
  try {
    running = await runningServerCountStrict();
    if (running > 0) {
      await stopAllServersAndWait(STOP_SERVERS_TIMEOUT_MS).catch(() => undefined);
      running = await runningServerCountStrict();
    }
  } catch (err) {
    throw new AppUpdateError(
      `Could not confirm that your servers are stopped (${messageOf(err)}). Nothing was installed; try again.`
    );
  }
  if (running > 0) {
    throw new AppUpdateError(
      `${running} ${running === 1 ? "server is" : "servers are"} still running, so the update was not installed. ` +
        "Stop them from the dashboard, then try again."
    );
  }

  handlers.onPhase("installing");
  try {
    await invoke("install_app_update");
  } catch (err) {
    const msg = messageOf(err);
    if (msg.startsWith(RESTART_REQUIRED_PREFIX)) {
      throw new AppUpdateError(`Install failed: ${msg.slice(RESTART_REQUIRED_PREFIX.length)}`, true);
    }
    throw new AppUpdateError(`Install failed: ${msg}`);
  }

  // Linux (AppImage / .deb): the new version is on disk; start it.
  handlers.onPhase("restarting");
  await restartManager();
}

export async function restartManager(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("restart_app");
}
