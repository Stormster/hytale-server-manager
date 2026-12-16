/**
 * What the window's close button does. Decided only in AppLifecycleProvider's
 * close handler: Tauri sends every close to that JS listener, so a second
 * decision in Rust would run alongside it (hide AND ask to quit). The app's own
 * exits (quit, restart, updater) destroy the window or exit the process and
 * never come through here.
 */

export type CloseAction =
  /** Hide to the tray; the servers keep running. */
  | "hide"
  /** No tray can be confirmed: minimize so the app is never unreachable. */
  | "minimize"
  /** The normal exit flow: confirm, stop the servers gracefully, then exit. */
  | "exit";

export interface CloseInputs {
  /** The "Close button hides to the tray" setting; unknown (not loaded yet) counts as its default, on. */
  closeToTray: boolean | undefined;
  /** The shell confirmed a visible tray icon. */
  trayAvailable: boolean;
}

export function decideCloseAction({ closeToTray, trayAvailable }: CloseInputs): CloseAction {
  if (closeToTray === false) return "exit";
  return trayAvailable ? "hide" : "minimize";
}

/** Show the one-time "still running in the tray" notice now? Only once settings are known. */
export function shouldShowTrayHint(
  hidden: boolean,
  hintShown: boolean | undefined,
  alreadyShownThisSession: boolean,
): boolean {
  return hidden && hintShown === false && !alreadyShownThisSession;
}

export const TRAY_HINT_TITLE = "Hytale Server Manager";
export const TRAY_HINT_BODY = "Still running in the tray. Right-click the tray icon to quit.";
