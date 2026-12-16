/** Shared helpers for stopping game servers and exiting/restarting the Tauri app. */

import { invoke } from "@tauri-apps/api/core";
import { getAuthHeaders, getBaseUrl } from "@/api/client";
import type { ServerStatus } from "@/api/types";
import {
  IDLE,
  activityFromStatus,
  createStopDeadline,
  stoppingServersFromStatus,
  type ServerActivity,
  type StoppingServer,
} from "@/lib/serverActivity";

export { countRunningFromStatus } from "@/lib/serverActivity";

export type LifecycleAction = "exit" | "restart";

/**
 * Live server activity (uses cached base URL / auth). Reads as idle when the
 * backend can't be asked; callers that must not guess use a strict check
 * (src/lib/appUpdater.ts).
 */
export async function getServerActivity(timeoutMs = 1500): Promise<ServerActivity> {
  const ctrl = new AbortController();
  const timeoutId = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const base = await getBaseUrl();
    const authHeaders = await getAuthHeaders();
    const res = await fetch(`${base}/api/server/status`, {
      headers: authHeaders,
      signal: ctrl.signal,
    });
    if (!res.ok) return IDLE;
    return activityFromStatus((await res.json()) as ServerStatus);
  } catch {
    return IDLE;
  } finally {
    clearTimeout(timeoutId);
  }
}

/** What a wait for the servers to stop is seeing; reported on every poll. */
export interface StopProgress {
  /** Servers still up (stopping or not yet asked). */
  remaining: string[];
  /** Of those, the ones shutting down, with elapsed time and graceful window. */
  stopping: StoppingServer[];
  /** A server is still starting (not listed yet). */
  starting: boolean;
  /** Seconds since this wait began. */
  waitedSeconds: number;
}

/**
 * - `stopped`: nothing is running or starting.
 * - `timed_out`: servers are still up after the backend's whole graceful
 *   window plus its kill phase. Nothing was force-stopped by the frontend.
 * - `unreachable`: the backend stopped answering. `sawServers`: it had
 *   reported running servers earlier in this wait.
 * - `aborted`: the caller's signal fired.
 */
export type StopOutcome =
  | { kind: "stopped" }
  | { kind: "timed_out"; remaining: string[] }
  | { kind: "unreachable"; sawServers: boolean }
  | { kind: "aborted" };

export interface StopWaitOptions {
  onProgress?: (p: StopProgress) => void;
  signal?: AbortSignal;
}

const POLL_MS = 500;
const STATUS_TIMEOUT_MS = 5000;
const RESTOP_INTERVAL_MS = 2000;
/** Consecutive failed status reads before the backend counts as gone. */
const MAX_STATUS_FAILURES = 4;

async function postStop(body: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
  const base = await getBaseUrl();
  const authHeaders = await getAuthHeaders();
  const ctrl = new AbortController();
  const timeoutId = setTimeout(() => ctrl.abort(), 10_000);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await fetch(`${base}/api/server/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      // wait: false — the backend stops in the background; progress comes from /status.
      body: JSON.stringify({ ...body, wait: false }),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function fetchStatus(signal?: AbortSignal): Promise<ServerStatus> {
  const base = await getBaseUrl();
  const authHeaders = await getAuthHeaders();
  const ctrl = new AbortController();
  const timeoutId = setTimeout(() => ctrl.abort(), STATUS_TIMEOUT_MS);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetch(`${base}/api/server/status`, { headers: authHeaders, signal: ctrl.signal });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return (await res.json()) as ServerStatus;
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", onAbort);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const id = setTimeout(done, ms);
    function done() {
      clearTimeout(id);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Ask the backend to stop every game server, then wait until none is running
 * or starting. Never force-stops anything: the backend gives each server its
 * graceful window (to save the world) and kills only a server that is still
 * up after it. This waits at least that long for every server it sees, so it
 * never gives up while the backend may still be saving.
 *
 * A server that was still starting gets another stop once it shows up. A
 * game server update is not stopped; callers check `updating` themselves.
 */
export async function stopAllServersAndWait(options: StopWaitOptions = {}): Promise<StopOutcome> {
  const { onProgress, signal } = options;
  const startedAt = Date.now();
  const deadlineFor = createStopDeadline(startedAt);
  let lastStopRequest = 0;
  let failures = 0;
  let sawServers = false;

  for (;;) {
    if (signal?.aborted) return { kind: "aborted" };
    let status: ServerStatus;
    try {
      status = await fetchStatus(signal);
      failures = 0;
    } catch {
      if (signal?.aborted) return { kind: "aborted" };
      failures += 1;
      if (failures >= MAX_STATUS_FAILURES) return { kind: "unreachable", sawServers };
      await sleep(POLL_MS, signal);
      continue;
    }

    const activity = activityFromStatus(status);
    if (activity.running === 0 && !activity.starting) return { kind: "stopped" };
    sawServers = true;

    const now = Date.now();
    const list = status.running_instances ?? [];
    // Ask again for any listed server that isn't stopping yet (it was starting,
    // or an earlier request was lost). The backend joins a stop in progress,
    // so repeats never resend `stop` or restart its clock.
    const notYetAsked = list.some((r) => r.stopping !== true);
    if ((notYetAsked || lastStopRequest === 0) && now - lastStopRequest >= RESTOP_INTERVAL_MS) {
      lastStopRequest = now;
      void postStop({ all: true }, signal).catch(() => undefined);
    }

    onProgress?.({
      remaining: list.map((r) => r.name),
      stopping: stoppingServersFromStatus(status),
      starting: activity.starting,
      waitedSeconds: Math.round((now - startedAt) / 1000),
    });

    if (now >= deadlineFor(status, now)) {
      return { kind: "timed_out", remaining: list.map((r) => r.name) };
    }
    await sleep(POLL_MS, signal);
  }
}

/**
 * Kill every game server now, without waiting for a world save. Only for an
 * explicit "Force stop now" from the user; follow it with
 * stopAllServersAndWait to confirm they are gone.
 */
export async function forceStopAllServers(): Promise<void> {
  await postStop({ all: true, force: true });
}

/**
 * Wait until `instance` is no longer running (after a stop request).
 * Resolves true once it is gone, false on timeout or if the backend can't be asked.
 */
export async function waitForServerStopped(instance: string, signal?: AbortSignal): Promise<boolean> {
  const startedAt = Date.now();
  const deadlineFor = createStopDeadline(startedAt);
  let failures = 0;
  for (;;) {
    if (signal?.aborted) return false;
    try {
      const status = await fetchStatus(signal);
      failures = 0;
      const entry = (status.running_instances ?? []).find((r) => r.name === instance);
      if (!entry) return true;
      const now = Date.now();
      if (now >= deadlineFor({ ...status, running_instances: [entry] }, now)) return false;
    } catch {
      failures += 1;
      if (failures >= MAX_STATUS_FAILURES) return false;
    }
    await sleep(POLL_MS, signal);
  }
}

export async function closeAppWindow(): Promise<void> {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const win = getCurrentWindow();
  try {
    await win.destroy();
  } catch {
    try {
      await win.close();
    } catch {
      /* give up */
    }
  }
}

export async function restartApp(): Promise<void> {
  await invoke("restart_app");
}

/** Close or restart the app now. Callers make sure the servers are stopped first. */
export async function finishLifecycleAction(action: LifecycleAction): Promise<void> {
  if (action === "restart") {
    await restartApp();
  } else {
    await closeAppWindow();
  }
}

/**
 * Whether exiting is safe after this outcome. Exiting kills whatever is still
 * running (on Windows the sidecar's Job Object takes the game servers with it),
 * so only when they are confirmed stopped, or when the backend was never
 * reachable in this wait (nothing known to be running, as before).
 */
export function canExitAfter(outcome: StopOutcome): boolean {
  return outcome.kind === "stopped" || (outcome.kind === "unreachable" && !outcome.sawServers);
}

/**
 * Stop all servers gracefully, then close or restart. Returns the stop outcome;
 * when it isn't safe to exit (see canExitAfter) the app stays open and the
 * caller asks the user what to do.
 */
export async function performLifecycleAction(
  action: LifecycleAction,
  options: StopWaitOptions = {}
): Promise<StopOutcome> {
  let outcome: StopOutcome;
  try {
    outcome = await stopAllServersAndWait(options);
  } catch {
    outcome = { kind: "unreachable", sawServers: false };
  }
  if (canExitAfter(outcome)) await finishLifecycleAction(action);
  return outcome;
}
