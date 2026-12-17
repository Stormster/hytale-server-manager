/**
 * In-app manager updates (Tauri only).
 *
 * Talks to the Rust commands in src-tauri/src/lib.rs (`check_app_update`,
 * `download_app_update`, `cancel_app_update`, `install_app_update`), which wrap
 * tauri-plugin-updater and
 * make sure the backend sidecar is shut down before the Windows installer runs.
 * Every function is a no-op (or reports "not supported") outside the Tauri webview,
 * so the UI keeps working in a plain browser (`npm run dev:vite`) or a headless/web
 * build, where the backend's GitHub release check is used instead.
 */
import { getAuthHeaders, getBaseUrl } from "@/api/client";
import type { ServerStatus } from "@/api/types";
import { stopAllServersAndWait } from "@/lib/appLifecycle";
import {
  activityFromStatus,
  describeActivity,
  isBusy,
  type ServerActivity,
} from "@/lib/serverActivity";

export const RELEASES_URL = "https://github.com/Stormster/hytale-server-manager/releases";

/** Must match RESTART_REQUIRED_PREFIX in src-tauri/src/lib.rs. */
const RESTART_REQUIRED_PREFIX = "RESTART_REQUIRED: ";
/** Must match DOWNLOAD_CANCELLED in src-tauri/src/lib.rs. */
const DOWNLOAD_CANCELLED = "DOWNLOAD_CANCELLED";

/** Ids for download attempts, so a cancel only hits the download it was meant for. Never 0. */
let lastAttempt = Date.now();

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
    readonly restartRequired = false,
  ) {
    super(message);
    this.name = "AppUpdateError";
  }
}

/** The user cancelled the download. Nothing was stopped or installed. */
export class AppUpdateCancelled extends Error {
  constructor() {
    super("Update cancelled.");
    this.name = "AppUpdateCancelled";
  }
}

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** True when dotted version `a` is numerically newer than `b` ("4.0.10" > "4.0.9"; a "v" prefix and "-suffix" are ignored). */
export function isNewerVersion(a: string, b: string): boolean {
  const parts = (v: string) =>
    v
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

export function releasePageUrl(version?: string | null): string {
  return version ? `${RELEASES_URL}/tag/v${version.replace(/^v/, "")}` : `${RELEASES_URL}/latest`;
}

/** .deb (and .rpm) installs need root: the updater asks for a password through pkexec. */
export function needsSystemPassword(
  info: Pick<AppUpdateInfo, "installer"> | null | undefined,
): boolean {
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

/** Live server activity. Throws when the backend can't be asked, so a failure never reads as idle. */
async function serverActivityStrict(): Promise<ServerActivity> {
  const ctrl = new AbortController();
  const timeoutId = setTimeout(() => ctrl.abort(), 5000);
  try {
    const base = await getBaseUrl();
    const res = await fetch(`${base}/api/server/status`, {
      headers: await getAuthHeaders(),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return activityFromStatus((await res.json()) as ServerStatus);
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Download, stop game servers (only if any are running), install, relaunch.
 *
 * Servers keep running during the download and are stopped only once the update is
 * on disk. Installing never starts while a server is running, starting or being
 * updated: on Windows the backend's Job Object would otherwise kill it mid-write.
 * Rust checks the backend once more before installing.
 *
 * `signal` cancels the download (rejects with AppUpdateCancelled). It is honoured
 * until the first server check after the download; once servers may be stopping it is not.
 * On Windows a successful install exits the app (the installer relaunches it), so
 * this promise never resolves there.
 */
export async function downloadAndInstallAppUpdate(handlers: {
  onPhase: (phase: UpdatePhase) => void;
  onProgress: (p: DownloadProgress) => void;
  signal?: AbortSignal;
}): Promise<void> {
  if (!isTauri()) throw new AppUpdateError("Updates can only be installed from the desktop app.");
  const { invoke, Channel } = await import("@tauri-apps/api/core");
  const { signal } = handlers;
  if (signal?.aborted) throw new AppUpdateCancelled();

  handlers.onPhase("downloading");
  const attempt = ++lastAttempt;
  const onAbort = () => {
    void invoke("cancel_app_update", { attempt }).catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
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
    await invoke("download_app_update", { onEvent: channel, attempt });
  } catch (err) {
    const msg = messageOf(err);
    if (msg === DOWNLOAD_CANCELLED || signal?.aborted) throw new AppUpdateCancelled();
    throw new AppUpdateError(`Download failed: ${msg}`);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  // Cancel clicked as the download finished: still nothing stopped, so honour it.
  if (signal?.aborted) throw new AppUpdateCancelled();

  let activity: ServerActivity;
  try {
    activity = await serverActivityStrict();
    // Cancel clicked while the check ran: nothing is stopped yet, so honour it.
    if (signal?.aborted) throw new AppUpdateCancelled();
    // Stopping servers can't end a game server update, so don't stop anything for one.
    if (activity.updating === null && isBusy(activity)) {
      // Only now is it known that something is running: the "stopping" phase is
      // skipped entirely on an idle manager so the UI never claims servers were stopped.
      handlers.onPhase("stopping");
      // Waits as long as the backend may take to stop every server (each
      // one's graceful window plus the kill phase), never a fixed shorter bound.
      // If they still aren't stopped, the check below refuses to install.
      await stopAllServersAndWait().catch(() => undefined);
      activity = await serverActivityStrict();
    }
  } catch (err) {
    if (err instanceof AppUpdateCancelled) throw err;
    throw new AppUpdateError(
      `Could not confirm that your servers are stopped (${messageOf(err)}). Nothing was installed; try again.`,
    );
  }
  if (activity.updating !== null) {
    throw new AppUpdateError(
      `${describeActivity(activity)}, so the update was not installed. Wait for it to finish, then try again.`,
    );
  }
  if (isBusy(activity)) {
    throw new AppUpdateError(
      `${describeActivity(activity)}, so the update was not installed. Stop your servers from the dashboard, then try again.`,
    );
  }

  handlers.onPhase("installing");
  try {
    await invoke("install_app_update");
  } catch (err) {
    const msg = messageOf(err);
    if (msg.startsWith(RESTART_REQUIRED_PREFIX)) {
      throw new AppUpdateError(
        `Install failed: ${msg.slice(RESTART_REQUIRED_PREFIX.length)}`,
        true,
      );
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
