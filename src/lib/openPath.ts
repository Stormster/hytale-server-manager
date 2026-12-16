import { toast } from "sonner";

/**
 * Show a folder (or a file in its folder) in the system file manager.
 *
 * Only the backend's /api/info/open-path does this: it checks the path against the
 * servers folder and the app's data folders and never runs a file. There is no
 * webview fallback (opener `openPath` / shell `open`) on purpose, because that would
 * open whatever the backend refused, with the file's default handler. If the backend
 * refuses or is unreachable, the user sees the reason instead.
 */
export async function openPathInExplorer(path: string): Promise<void> {
  if (!path) return;
  try {
    const { api } = await import("@/api/client");
    await api<{ ok: boolean }>("/api/info/open-path", {
      method: "POST",
      body: JSON.stringify({ path }),
    });
  } catch (err) {
    toast.error(`Could not open folder: ${(err as Error)?.message || "unknown error"}`);
  }
}
