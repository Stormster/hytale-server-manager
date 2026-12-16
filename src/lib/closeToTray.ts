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
  /** The normal exit flow: confirm, stop the servers gracefully, then exit. */
  | "exit";

export interface CloseInputs {
  /** The "Close button hides to the tray" setting; unknown (not loaded yet) counts as its default, on. */
  closeToTray: boolean | undefined;
  /** The shell confirmed a visible tray icon. */
  trayAvailable: boolean;
}

/**
 * Hide only when the setting is on AND a tray is confirmed. Without a tray the
 * close button quits as it always has, so the manager can never end up with
 * no way to quit it.
 */
export function decideCloseAction({ closeToTray, trayAvailable }: CloseInputs): CloseAction {
  return closeToTray !== false && trayAvailable ? "hide" : "exit";
}

export interface CloseRequestDeps {
  closeToTray: boolean | undefined;
  /** Asks the shell whether a tray is confirmed. */
  trayAvailable: () => Promise<boolean>;
  /** Hides the window; true only when it really was hidden. */
  hideToTray: () => Promise<boolean>;
  /** The normal exit flow ("Close manager?" confirm, graceful stop, exit). */
  exit: () => Promise<void>;
}

/**
 * Everything the close button does, in order. If the hide fails (the tray went
 * away between the check and the hide), it falls back to the exit flow rather
 * than leave the window where it is with nothing having happened.
 */
export async function runCloseRequest(deps: CloseRequestDeps): Promise<"hidden" | "exit"> {
  const action =
    deps.closeToTray === false
      ? "exit"
      : decideCloseAction({
          closeToTray: deps.closeToTray,
          trayAvailable: await deps.trayAvailable(),
        });
  if (action === "hide" && (await deps.hideToTray())) return "hidden";
  await deps.exit();
  return "exit";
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
