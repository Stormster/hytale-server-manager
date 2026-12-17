const STORAGE_KEY = "hsm:pending-action-highlight";
export const ACTION_HIGHLIGHT_MS = 7000;
export const ACTION_HIGHLIGHT_CLASS =
  "motion-safe:animate-pulse ring-2 ring-status-update ring-offset-2 ring-offset-background";

export type PendingActionHighlight = "mods-update-plugins" | "experimental-addon-update";

export function setPendingActionHighlight(action: PendingActionHighlight): void {
  if (typeof window === "undefined") return;
  window.sessionStorage.setItem(STORAGE_KEY, action);
}

export function consumePendingActionHighlight(): PendingActionHighlight | null {
  if (typeof window === "undefined") return null;
  const value = window.sessionStorage.getItem(STORAGE_KEY);
  if (!value) return null;
  window.sessionStorage.removeItem(STORAGE_KEY);
  if (value === "mods-update-plugins" || value === "experimental-addon-update") {
    return value;
  }
  return null;
}
