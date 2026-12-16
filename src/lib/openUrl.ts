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

/**
 * Route every http(s) `<a target="_blank">` click through openExternalUrl.
 *
 * tauri-plugin-shell (kept in Rust to spawn the backend sidecar) always injects a
 * script that listens for clicks on `body` and sends such links to `plugin:shell|open`,
 * then calls preventDefault(). The webview is not granted shell open, so that call
 * fails, and the opener plugin's own handler (on `window`, bubble phase) then sees
 * defaultPrevented and does nothing, so the link would never open. This listener
 * runs first (window, capture phase), opens the link through the opener plugin, and
 * stops the event before either script sees it. It also covers links rendered by
 * addon scripts. The shell plugin has no option to turn its script off.
 */
export function installExternalLinkHandler(): void {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  window.addEventListener(
    "click",
    (e: MouseEvent) => {
      if (e.button !== 0) return;
      const anchor = e
        .composedPath()
        .find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);
      if (!anchor || anchor.target !== "_blank" || !anchor.href) return;
      let url: URL;
      try {
        url = new URL(anchor.href);
      } catch {
        return;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") return;
      e.preventDefault();
      e.stopPropagation();
      void openExternalUrl(url.href);
    },
    true,
  );
}
