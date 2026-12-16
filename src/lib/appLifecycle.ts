/** Shared helpers for stopping game servers and exiting/restarting the Tauri app. */

import { invoke } from "@tauri-apps/api/core";
import { getAuthHeaders, getBaseUrl } from "@/api/client";
import type { ServerStatus } from "@/api/types";
import { IDLE, activityFromStatus, type ServerActivity } from "@/lib/serverActivity";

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

/**
 * Stop all game servers and wait until none are running or starting (or timeout).
 * The backend can only stop servers whose process is up, so a server that was
 * still starting gets another stop once it shows up. A game server update is
 * not stopped; callers check `updating` themselves.
 */
export async function stopAllServersAndWait(timeoutMs = 15000): Promise<void> {
  const base = await getBaseUrl();
  const authHeaders = await getAuthHeaders();
  const deadline = Date.now() + timeoutMs;
  const ctrl = new AbortController();
  const timeoutId = setTimeout(() => ctrl.abort(), timeoutMs);
  const stopAll = () =>
    fetch(`${base}/api/server/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({ all: true }),
      signal: ctrl.signal,
    });
  try {
    await stopAll();
    while (Date.now() < deadline) {
      let activity: ServerActivity;
      try {
        const res = await fetch(`${base}/api/server/status`, {
          signal: ctrl.signal,
          headers: authHeaders,
        });
        activity = activityFromStatus((await res.json()) as ServerStatus);
      } catch {
        break;
      }
      if (activity.running === 0 && !activity.starting) break;
      // The stop request waits for the servers it stops, so this doesn't spin.
      if (activity.running > 0) await stopAll().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 400));
    }
  } finally {
    clearTimeout(timeoutId);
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

export async function performLifecycleAction(action: LifecycleAction): Promise<void> {
  try {
    await stopAllServersAndWait();
  } catch {
    // Backend may already be gone — continue with exit/restart
  }
  if (action === "restart") {
    await restartApp();
  } else {
    await closeAppWindow();
  }
}
