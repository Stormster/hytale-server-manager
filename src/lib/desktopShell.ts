/**
 * The desktop shell's tray, login-autostart and notification commands
 * (src-tauri/src/lib.rs). Every call is guarded: in a plain browser
 * (`npm run dev:vite`) they resolve to a harmless default instead of throwing.
 */

async function call<T>(cmd: string, args: Record<string, unknown> | undefined, fallback: T) {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<T>(cmd, args);
  } catch {
    return fallback;
  }
}

/** A tray icon exists and can be seen (Linux: a tray host is running). */
export function trayAvailable(): Promise<boolean> {
  return call("tray_available", undefined, false);
}

/** Hide the window to the tray. The shell refuses without a confirmed tray. True when hidden. */
export function hideToTray(): Promise<boolean> {
  return call("hide_to_tray", undefined, false);
}

/** Tray tooltip: how many servers are running. */
export function setTrayRunning(running: number): Promise<void> {
  return call("set_tray_running", { running: Math.max(0, Math.floor(running)) }, undefined);
}

/** When the app process started (ms since the epoch), or null outside the desktop app. */
export function appStartedAt(): Promise<number | null> {
  return call<number | null>("app_started_at", undefined, null);
}

/** Whether the OS starts the manager at login, or null when it can't be read. */
export async function autostartEnabled(): Promise<boolean | null> {
  return call<boolean | null>("autostart_enabled", undefined, null);
}

/** Turn launch at login on or off. Resolves to the OS state afterwards; throws on failure. */
export async function setAutostart(enabled: boolean): Promise<boolean> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<boolean>("set_autostart", { enabled });
}

/** A desktop notification. False when unavailable; never throws. */
export function notify(title: string, body: string): Promise<boolean> {
  return call("notify", { title, body }, false);
}

/** Tray menu events (src-tauri/src/tray.rs). */
export const TRAY_EVENT_QUIT = "tray-quit";
export const TRAY_EVENT_STOP_ALL = "tray-stop-all";

/** Listen for a shell event; returns an unlisten function (a no-op in a browser). */
export async function listenShell(event: string, handler: () => void): Promise<() => void> {
  try {
    const { listen } = await import("@tauri-apps/api/event");
    return await listen(event, () => handler());
  } catch {
    return () => undefined;
  }
}

export function isDesktopApp(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}
