/** The native folder picker exists only in the desktop app. */
export function canPickFolder(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** Ask the desktop app's folder dialog for a folder. Null when cancelled or in a browser. */
export async function pickFolder(): Promise<string | null> {
  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({ directory: true, multiple: false });
    return typeof selected === "string" && selected ? selected : null;
  } catch {
    return null;
  }
}
