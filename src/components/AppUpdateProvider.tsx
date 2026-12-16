import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAppLifecycle } from "@/components/AppLifecycleProvider";
import {
  AppUpdateCancelled,
  AppUpdateError,
  checkForAppUpdate,
  downloadAndInstallAppUpdate,
  isTauri,
  needsSystemPassword,
  releasePageUrl,
  restartManager,
  type AppUpdateInfo,
  type DownloadProgress,
  type UpdatePhase,
} from "@/lib/appUpdater";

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
    [supported]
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

  const run = useCallback(async () => {
    if (updatingRef.current) return;
    updatingRef.current = true;
    const abort = new AbortController();
    abortRef.current = abort;
    setRunError(null);
    setProgress(null);
    setCancelling(false);
    setDialogOpen(true);
    try {
      await downloadAndInstallAppUpdate({
        onPhase: setPhase,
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
        <DialogContent hideClose={updating}>
          <DialogHeader>
            <DialogTitle>
              {runError ? "Update failed" : `Updating to v${update?.version ?? ""}`}
            </DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-3">
                {runError ? (
                  <>
                    <p className="text-destructive">{runError.message}</p>
                    {runError.restartRequired ? (
                      <p>
                        The manager stopped its background service to install the update and
                        needs to restart before you can keep using it.
                      </p>
                    ) : (
                      <p>
                        The update was not installed. You can try again, or install it by hand.
                      </p>
                    )}
                    <p>
                      Manual download:{" "}
                      <a
                        href={releasePageUrl(update?.version)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium text-blue-400 hover:underline"
                      >
                        GitHub release page
                      </a>
                    </p>
                  </>
                ) : (
                  <>
                    <p>{phase ? PHASE_TEXT[phase] : "Preparing…"}</p>
                    {phase === "downloading" && (
                      <div className="space-y-1">
                        <Progress value={pct ?? 0} />
                        <p className="text-xs">
                          {progress
                            ? pct != null && progress.total
                              ? `${formatMb(progress.downloaded)} of ${formatMb(progress.total)}`
                              : formatMb(progress.downloaded)
                            : "Starting…"}
                        </p>
                      </div>
                    )}
                    {phase === "installing" && needsSystemPassword(update) && (
                      <p className="text-xs">
                        Your system may ask for your password to install the new package.
                      </p>
                    )}
                    {phase === "installing" && update?.installer === "nsis" && (
                      <p className="text-xs">
                        The installer will open and the manager will start again when it is done.
                      </p>
                    )}
                  </>
                )}
              </div>
            </DialogDescription>
          </DialogHeader>
          {!runError && phase === "downloading" && (
            <DialogFooter>
              <Button variant="outline" onClick={cancelDownload} disabled={cancelling}>
                {cancelling ? "Cancelling…" : "Cancel"}
              </Button>
            </DialogFooter>
          )}
          {runError && (
            <DialogFooter>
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
