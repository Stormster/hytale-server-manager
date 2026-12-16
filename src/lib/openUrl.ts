/**
 * Open an http(s) URL in the user's default browser.
 *
 * In the app this goes through the Tauri opener plugin, whose `open_url` scope is
 * limited to http:// and https:// in src-tauri/capabilities/default.json. The shell
 * plugin's `open` is deliberately not granted to the webview.
 * Outside Tauri (plain `npm run dev:vite` in a browser) it falls back to window.open.
 */
export async function openExternalUrl(url: string): Promise<void> {
  if (!url) return;
  const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  if (!inTauri) {
    window.open(url, "_blank", "noopener");
    return;
  }
  try {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } catch (err) {
    console.warn("[openExternalUrl] Could not open URL:", err);
  }
}
