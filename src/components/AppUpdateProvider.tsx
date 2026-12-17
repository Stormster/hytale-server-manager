import { Check, Circle, Download, LoaderCircle, TriangleAlert } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { useManagerUpdate } from "@/api/hooks/useInfo";
import { useAppLifecycle } from "@/components/AppLifecycleProvider";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import {
  AppUpdateCancelled,
  AppUpdateError,
  type AppUpdateInfo,
  checkForAppUpdate,
  type DownloadProgress,
  downloadAndInstallAppUpdate,
  isNewerVersion,
  isTauri,
  needsSystemPassword,
  releasePageUrl,
  restartManager,
  type UpdatePhase,
} from "@/lib/appUpdater";
import { cn } from "@/lib/utils";

const FIRST_CHECK_DELAY_MS = 15_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

type AppUpdateContextValue = {
  /** False outside the Tauri desktop app (browser dev, headless/web). */
  supported: boolean;
  /** The newer version found by the last check, if any. */
  update: AppUpdateInfo | null;
  checking: boolean;
  /** Error from the last *manual* check (background checks fail silently). */
  checkError: string | null;
  /** When the last check finished successfully. */
  lastChecked: Date | null;
  /** True while an update is downloading or installing. */
  updating: boolean;
  checkNow: () => Promise<void>;
  /** "Update now": confirms with the user if servers are running, then downloads, installs and relaunches. */
  startUpdate: () => void;
};

const AppUpdateContext = createContext<AppUpdateContextValue | null>(null);

export function useAppUpdate(): AppUpdateContextValue {
  const ctx = useContext(AppUpdateContext);
  if (!ctx) throw new Error("useAppUpdate must be used within AppUpdateProvider");
  return ctx;
}

const PHASE_TEXT: Record<UpdatePhase, string> = {
  downloading: "Downloading the update…",
  stopping: "Stopping your servers safely…",
  installing: "Installing…",
  restarting: "Restarting the manager…",
};

/** Display order of the steps; downloading comes first, servers stop only once it is done. */
const PHASE_ORDER: UpdatePhase[] = ["downloading", "stopping", "installing", "restarting"];

const PHASE_LABEL: Record<UpdatePhase, string> = {
  downloading: "Download the update",
  stopping: "Stop running servers, if any",
  installing: "Install",
  restarting: "Restart the manager",
};

function formatMb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function AppUpdateProvider({ children }: { children: ReactNode }) {
  const supported = isTauri();
  const { requestUpdate } = useAppLifecycle();
  const [update, setUpdate] = useState<AppUpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<Date | null>(null);
  const [phase, setPhase] = useState<UpdatePhase | null>(null);
  /** Whether the "stopping" phase happened; false means nothing was running and it was skipped. */
  const [stoppedServers, setStoppedServers] = useState(false);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [runError, setRunError] = useState<AppUpdateError | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const checkingRef = useRef(false);
  const updatingRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  const runCheck = useCallback(
    async (manual: boolean) => {
      if (!supported || checkingRef.current || updatingRef.current) return;
      checkingRef.current = true;
      setChecking(true);
      if (manual) setCheckError(null);
      try {
        const found = await checkForAppUpdate();
        setUpdate(found);
        setLastChecked(new Date());
      } catch (err) {
        if (manual) setCheckError(err instanceof Error ? err.message : String(err));
        else console.warn("[updater] background check failed:", err);
      } finally {
        checkingRef.current = false;
        setChecking(false);
      }
    },
    [supported],
  );

  useEffect(() => {
    if (!supported) return;
    const first = setTimeout(() => void runCheck(false), FIRST_CHECK_DELAY_MS);
    const every = setInterval(() => void runCheck(false), CHECK_INTERVAL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }, [supported, runCheck]);

  // The backend's GitHub release check can report a newer version before the in-app
  // updater's own (hours-long) schedule notices it. Ask the updater right away, once per
  // reported version, so "Update now" shows up without the user having to click anything.
  const { data: managerUpdate } = useManagerUpdate();
  const autoCheckedRef = useRef<string | null>(null);
  const reportedVersion = managerUpdate?.update_available ? managerUpdate.latest_version : null;
  const updatingNow = phase != null;
  const knownVersion = update?.version ?? null;
  useEffect(() => {
    if (!supported || !reportedVersion || checking || updatingNow) return;
    // Nothing to do when the updater already knows this version or a newer one.
    if (knownVersion && !isNewerVersion(reportedVersion, knownVersion)) return;
    if (autoCheckedRef.current === reportedVersion) return;
    autoCheckedRef.current = reportedVersion;
    void runCheck(false);
  }, [supported, reportedVersion, knownVersion, checking, updatingNow, runCheck]);

  const run = useCallback(async () => {
    if (updatingRef.current) return;
    updatingRef.current = true;
    const abort = new AbortController();
    abortRef.current = abort;
    setRunError(null);
    setStoppedServers(false);
    setProgress(null);
    setCancelling(false);
    setDialogOpen(true);
    try {
      await downloadAndInstallAppUpdate({
        onPhase: (p) => {
          if (p === "stopping") setStoppedServers(true);
          setPhase(p);
        },
        onProgress: setProgress,
        signal: abort.signal,
      });
    } catch (err) {
      if (err instanceof AppUpdateCancelled) {
        setDialogOpen(false);
      } else {
        setRunError(err instanceof AppUpdateError ? err : new AppUpdateError(String(err)));
      }
      setPhase(null);
      setCancelling(false);
      updatingRef.current = false;
    } finally {
      if (abortRef.current === abort) abortRef.current = null;
    }
  }, []);

  /** Only offered while downloading: nothing has been stopped or installed yet. */
  const cancelDownload = useCallback(() => {
    setCancelling(true);
    abortRef.current?.abort();
  }, []);

  const startUpdate = useCallback(() => {
    if (!supported || !update || updatingRef.current) return;
    void requestUpdate(() => void run());
  }, [supported, update, requestUpdate, run]);

  const updating = phase != null;
  const pct =
    progress?.total && progress.total > 0
      ? Math.min(100, Math.round((progress.downloaded / progress.total) * 100))
      : null;

  return (
    <AppUpdateContext.Provider
      value={{
        supported,
        update,
        checking,
        checkError,
        lastChecked,
        updating,
        checkNow: () => runCheck(true),
        startUpdate,
      }}
    >
      {children}
      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          // Can't be dismissed while the update runs.
          if (!open && !updating) setDialogOpen(false);
        }}
      >
        <DialogContent
          hideClose={updating}
          className="max-w-xl gap-0 overflow-x-hidden overflow-y-auto p-0"
        >
          <DialogHeader className="flex-row items-center gap-3 p-5 pb-4 text-left">
            <div
              className={cn(
                "flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-border bg-background",
                runError ? "text-status-crashed" : "text-status-update",
              )}
            >
              {runError ? (
                <TriangleAlert className="h-5 w-5" aria-hidden="true" />
              ) : phase ? (
                <LoaderCircle
                  className="h-5 w-5 text-status-busy motion-safe:animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <Download className="h-5 w-5" aria-hidden="true" />
              )}
            </div>
            <div className="min-w-0 space-y-1">
              <DialogTitle className="text-xl">
                {runError ? "Update failed" : `Updating to v${update?.version ?? ""}`}
              </DialogTitle>
              <DialogDescription className={runError ? "text-status-crashed" : undefined}>
                {runError
                  ? runError.message
                  : "Keep this window open. The app restarts when it finishes."}
              </DialogDescription>
            </div>
          </DialogHeader>
          <div className="space-y-3 px-5 pb-5 text-sm">
            {runError ? (
              <>
                {runError.restartRequired ? (
                  <p className="text-muted-foreground">
                    The manager stopped its background service to install the update and needs to
                    restart before you can keep using it.
                  </p>
                ) : (
                  <p className="text-muted-foreground">
                    The update was not installed. You can try again, or install it by hand.
                  </p>
                )}
                <p className="text-muted-foreground">
                  Manual download:{" "}
                  <a
                    href={releasePageUrl(update?.version)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium text-status-update hover:underline"
                  >
                    GitHub release page
                  </a>
                </p>
              </>
            ) : (
              <>
                <ol className="rounded-md border border-border bg-background">
                  {PHASE_ORDER.map((p, i) => {
                    const current = phase ? PHASE_ORDER.indexOf(phase) : -1;
                    const state = i < current ? "done" : i === current ? "busy" : "waiting";
                    return (
                      <li
                        key={p}
                        className="flex items-center gap-3 border-b border-border px-3 py-2 last:border-b-0"
                      >
                        {state === "done" ? (
                          <Check
                            className="h-4 w-4 shrink-0 text-status-running"
                            aria-hidden="true"
                          />
                        ) : state === "busy" ? (
                          <LoaderCircle
                            className="h-4 w-4 shrink-0 text-status-busy motion-safe:animate-spin"
                            aria-hidden="true"
                          />
                        ) : (
                          <Circle className="h-3 w-3 shrink-0 text-faint" aria-hidden="true" />
                        )}
                        <span
                          className={cn(
                            "min-w-0 flex-1",
                            state === "waiting" ? "text-muted-foreground" : "font-medium",
                          )}
                        >
                          {state === "busy"
                            ? PHASE_TEXT[p]
                            : p === "stopping" && state === "done"
                              ? stoppedServers
                                ? "Stop your servers safely"
                                : "No servers were running"
                              : PHASE_LABEL[p]}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {state === "done" ? "done" : state === "busy" ? "in progress" : "waiting"}
                        </span>
                      </li>
                    );
                  })}
                </ol>
                {!phase && <p className="text-muted-foreground">Preparing…</p>}
                {phase === "downloading" && (
                  <div className="space-y-1.5">
                    <Progress value={pct ?? 0} />
                    <div className="flex justify-between text-xs text-muted-foreground tabular-nums">
                      <span>
                        {progress
                          ? pct != null && progress.total
                            ? `${formatMb(progress.downloaded)} of ${formatMb(progress.total)}`
                            : formatMb(progress.downloaded)
                          : "Starting…"}
                      </span>
                      {pct != null && <span>{pct}%</span>}
                    </div>
                  </div>
                )}
                {phase === "installing" && needsSystemPassword(update) && (
                  <p className="text-xs text-muted-foreground">
                    Your system may ask for your password to install the new package.
                  </p>
                )}
                {phase === "installing" && update?.installer === "nsis" && (
                  <p className="text-xs text-muted-foreground">
                    The installer will open and the manager will start again when it is done.
                  </p>
                )}
              </>
            )}
          </div>
          {!runError && phase === "downloading" && (
            <DialogFooter className="items-center border-t border-border bg-background/40 px-5 py-3">
              <p className="mr-auto text-xs text-muted-foreground">
                Cancel is available until the install or server shutdown begins.
              </p>
              <Button variant="outline" onClick={cancelDownload} disabled={cancelling}>
                {cancelling ? "Cancelling…" : "Cancel"}
              </Button>
            </DialogFooter>
          )}
          {runError && (
            <DialogFooter className="border-t border-border bg-background/40 px-5 py-3">
              {runError.restartRequired ? (
                <Button onClick={() => void restartManager()}>Restart manager</Button>
              ) : (
                <>
                  <Button variant="outline" onClick={() => setDialogOpen(false)}>
                    Close
                  </Button>
                  <Button
                    onClick={() => {
                      setDialogOpen(false);
                      startUpdate();
                    }}
                  >
                    Try again
                  </Button>
                </>
              )}
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </AppUpdateContext.Provider>
  );
}
