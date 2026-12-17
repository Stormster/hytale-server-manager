import { useQueryClient } from "@tanstack/react-query";
import {
  Download,
  LoaderCircle,
  type LucideIcon,
  Power,
  RotateCw,
  TriangleAlert,
} from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { api } from "@/api/client";
import { useServerStatus } from "@/api/hooks/useServer";
import { useSettings } from "@/api/hooks/useSettings";
import type { ServerStatus } from "@/api/types";
import { DesktopNotifications } from "@/components/DesktopNotifications";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  canExitAfter,
  finishLifecycleAction,
  forceStopAllServers,
  getServerActivity,
  type LifecycleAction,
  performLifecycleAction,
  type StopOutcome,
  type StopProgress,
  stopAllServersAndWait,
} from "@/lib/appLifecycle";
import {
  runCloseRequest,
  shouldShowTrayHint,
  TRAY_HINT_BODY,
  TRAY_HINT_TITLE,
} from "@/lib/closeToTray";
import {
  hideToTray,
  listenShell,
  notify,
  setTrayRunning,
  TRAY_EVENT_QUIT,
  TRAY_EVENT_STOP_ALL,
  trayAvailable,
} from "@/lib/desktopShell";
import {
  activityFromStatus,
  describeActivity,
  IDLE,
  isBusy,
  mergeActivity,
  type ServerActivity,
} from "@/lib/serverActivity";
import { cn } from "@/lib/utils";

type AppLifecycleContextValue = {
  /** Restart the manager app (prompts if game servers are running). */
  requestRestart: () => Promise<void>;
  /**
   * Start a manager update: runs `start` right away when no game server is running,
   * starting or updating, otherwise only after the user confirms.
   * `start` is responsible for stopping the servers (src/lib/appUpdater.ts).
   */
  requestUpdate: (start: () => void) => Promise<void>;
};

type DialogAction = LifecycleAction | "update";

/**
 * confirm: asking before stopping. stopping: waiting for the servers to save
 * and exit. timed_out / unreachable: they haven't been confirmed stopped, so
 * the app stays open until the user picks what to do. Nothing is ever
 * force-stopped without the user pressing "Force stop now".
 */
type Phase = "confirm" | "stopping" | "timed_out" | "unreachable";

const AppLifecycleContext = createContext<AppLifecycleContextValue | null>(null);

export function useAppLifecycle(): AppLifecycleContextValue {
  const ctx = useContext(AppLifecycleContext);
  if (!ctx) {
    throw new Error("useAppLifecycle must be used within AppLifecycleProvider");
  }
  return ctx;
}

function cachedActivity(queryClient: ReturnType<typeof useQueryClient>): ServerActivity {
  const entries = queryClient.getQueriesData<ServerStatus>({
    queryKey: ["server", "status"],
  });
  let merged = IDLE;
  for (const [, data] of entries) {
    merged = mergeActivity(merged, activityFromStatus(data));
  }
  return merged;
}

export function AppLifecycleProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  // Keep status subscription warm so close/restart can use a fresh cache without waiting.
  const { data: serverStatus } = useServerStatus();
  const [dialog, setDialog] = useState<{
    action: DialogAction;
    activity: ServerActivity;
  } | null>(null);
  const updateStartRef = useRef<(() => void) | null>(null);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<Phase>("confirm");
  const [progress, setProgress] = useState<StopProgress | null>(null);
  const [forcing, setForcing] = useState(false);
  const waitAbortRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const dialogOpenRef = useRef(false);
  const activityRef = useRef<ServerActivity>(IDLE);
  dialogOpenRef.current = dialog != null;
  activityRef.current = mergeActivity(
    activityFromStatus(serverStatus),
    cachedActivity(queryClient),
  );
  const runningCount = activityRef.current.running;

  // Close button behaviour ("Background & startup" settings).
  const { data: settings } = useSettings();
  const closeToTrayRef = useRef<boolean | undefined>(undefined);
  closeToTrayRef.current = settings?.close_to_tray;
  const trayHintShownRef = useRef<boolean | undefined>(undefined);
  trayHintShownRef.current = settings ? settings.tray_hint_shown === true : undefined;
  const trayHintSentRef = useRef(false);
  // Tray "Stop all servers": asked first, then the same graceful stop the exit flow uses.
  const [stopAllPrompt, setStopAllPrompt] = useState<ServerActivity | null>(null);
  const stopAllRunningRef = useRef(false);

  const closeDialog = useCallback(() => {
    updateStartRef.current = null;
    setDialog(null);
    setPhase("confirm");
    setProgress(null);
  }, []);

  /** `serversSeen`: servers were known to be up (the dialog showed them, or this is a retry). */
  const runAction = useCallback(
    async (action: LifecycleAction, serversSeen = false) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setPhase("stopping");
      setProgress(null);
      const ctrl = new AbortController();
      waitAbortRef.current = ctrl;
      let outcome: StopOutcome = { kind: "aborted" };
      try {
        outcome = await performLifecycleAction(action, {
          signal: ctrl.signal,
          assumeServers: serversSeen,
          onProgress: (p) => {
            setProgress(p);
            // Opened straight from an idle check: show the wait once servers turn up.
            setDialog((d) => d ?? { action, activity: IDLE });
          },
        });
      } finally {
        waitAbortRef.current = null;
        busyRef.current = false;
        setBusy(false);
      }
      if (canExitAfter(outcome) || outcome.kind === "aborted" || outcome.kind === "stopped") {
        closeDialog();
        return;
      }
      // Servers not confirmed stopped: stay open and let the user decide.
      setDialog((d) => d ?? { action, activity: IDLE });
      setPhase(outcome.kind === "timed_out" ? "timed_out" : "unreachable");
    },
    [closeDialog],
  );

  const forceStop = useCallback(
    async (action: LifecycleAction) => {
      setForcing(true);
      try {
        await forceStopAllServers().catch(() => undefined);
      } finally {
        setForcing(false);
      }
      // A wait still running sees the servers go and finishes the action;
      // otherwise start a new wait to confirm they are gone first.
      if (!busyRef.current) await runAction(action, true);
    },
    [runAction],
  );

  const requestWithServerCheck = useCallback(
    async (action: LifecycleAction) => {
      if (busyRef.current) return;

      // Prefer the already-polled status so the dialog opens immediately.
      let activity = activityRef.current;
      if (isBusy(activity)) {
        setDialog({ action, activity });
        return;
      }

      // Cache says idle — quick verify in case a server just started.
      activity = await getServerActivity(800);
      if (isBusy(activity)) {
        setDialog({ action, activity });
        return;
      }
      await runAction(action);
    },
    [runAction],
  );

  const requestRestart = useCallback(async () => {
    await requestWithServerCheck("restart");
  }, [requestWithServerCheck]);

  const requestUpdate = useCallback(async (start: () => void) => {
    if (busyRef.current || dialogOpenRef.current) return;
    let activity = activityRef.current;
    if (!isBusy(activity)) activity = await getServerActivity(800);
    // A wrong "idle" here is safe: the update itself re-checks (and Rust checks
    // again) before installing, and refuses while anything is busy.
    if (isBusy(activity)) {
      updateStartRef.current = start;
      setDialog({ action: "update", activity });
      return;
    }
    start();
  }, []);

  /** First hide to the tray: say once that the app still runs there. */
  const showTrayHintOnce = useCallback(async () => {
    trayHintSentRef.current = true;
    await notify(TRAY_HINT_TITLE, TRAY_HINT_BODY);
    try {
      // Not useUpdateSettings: its "Settings saved" toast would pop up as the window hides.
      await api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({ tray_hint_shown: true }),
      });
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
    } catch {
      // Shown again next session at worst.
    }
  }, [queryClient]);

  // The one place that decides what the close button does (see src/lib/closeToTray.ts).
  // The app's own exits (quit, restart, updater) never send a close request.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const win = getCurrentWindow();
        unlisten = await win.onCloseRequested(async (event) => {
          event.preventDefault();
          if (busyRef.current || dialogOpenRef.current) return;
          // Hides only with the setting on and a confirmed tray; otherwise
          // (or if the hide fails) it is today's exit flow.
          const result = await runCloseRequest({
            closeToTray: closeToTrayRef.current,
            trayAvailable,
            hideToTray,
            exit: async () => {
              await requestWithServerCheck("exit");
            },
          });
          const hidden = result === "hidden";
          if (shouldShowTrayHint(hidden, trayHintShownRef.current, trayHintSentRef.current)) {
            void showTrayHintOnce();
          }
        });
      } catch {
        // Not in Tauri (browser dev)
      }
    })();
    return () => unlisten?.();
  }, [requestWithServerCheck, showTrayHintOnce]);

  const requestStopAll = useCallback(async () => {
    if (busyRef.current || dialogOpenRef.current || stopAllRunningRef.current) return;
    let activity = activityRef.current;
    if (!isBusy(activity)) activity = await getServerActivity(800);
    if (activity.running === 0 && !activity.starting) {
      toast.info("No servers are running.");
      return;
    }
    setStopAllPrompt(activity);
  }, []);

  const confirmStopAll = useCallback(async () => {
    setStopAllPrompt(null);
    if (stopAllRunningRef.current) return;
    stopAllRunningRef.current = true;
    const id = toast.loading("Stopping all servers. Each one saves its world first…");
    try {
      const outcome = await stopAllServersAndWait().catch(
        (): StopOutcome => ({ kind: "unreachable", sawServers: true }),
      );
      if (outcome.kind === "stopped") {
        toast.success("All servers stopped.", { id });
      } else if (outcome.kind === "timed_out") {
        toast.warning(
          `Still running after their full shutdown time: ${outcome.remaining.join(", ")}`,
          {
            id,
            duration: Number.POSITIVE_INFINITY,
            description: "Force stopping skips the world save and can lose recent progress.",
            action: {
              label: "Force stop",
              onClick: () => void forceStopAllServers().catch(() => undefined),
            },
          },
        );
      } else {
        toast.error("Can't reach the manager's backend to confirm the servers stopped.", { id });
      }
    } finally {
      stopAllRunningRef.current = false;
    }
  }, []);

  // Tray menu: Quit runs the normal exit flow (the shell has already shown the window).
  useEffect(() => {
    const offs: Array<() => void> = [];
    let disposed = false;
    void (async () => {
      const quit = await listenShell(TRAY_EVENT_QUIT, () => {
        if (busyRef.current || dialogOpenRef.current) return;
        setStopAllPrompt(null);
        void requestWithServerCheck("exit");
      });
      const stopAll = await listenShell(TRAY_EVENT_STOP_ALL, () => void requestStopAll());
      offs.push(quit, stopAll);
      if (disposed) for (const off of offs) off();
    })();
    return () => {
      disposed = true;
      for (const off of offs) off();
    };
  }, [requestWithServerCheck, requestStopAll]);

  // Tray tooltip: how many servers run.
  useEffect(() => {
    void setTrayRunning(runningCount);
  }, [runningCount]);

  const confirm = () => {
    if (!dialog || busy) return;
    if (phase !== "confirm") return;
    if (dialog.action === "update") {
      const start = updateStartRef.current;
      updateStartRef.current = null;
      setDialog(null);
      start?.();
      return;
    }
    void runAction(dialog.action, isBusy(dialog.activity));
  };

  const title =
    dialog?.action === "update"
      ? "Update manager?"
      : dialog?.action === "restart"
        ? "Restart manager?"
        : "Close manager?";
  const actionVerb =
    dialog?.action === "update" ? "Update" : dialog?.action === "restart" ? "Restart" : "Close";
  const actionGerund =
    dialog?.action === "update"
      ? "Updating"
      : dialog?.action === "restart"
        ? "Restarting"
        : "Closing";
  const activity = dialog?.activity ?? IDLE;
  const isUpdate = dialog?.action === "update";
  const lifecycleAction: LifecycleAction | null =
    dialog && dialog.action !== "update" ? dialog.action : null;
  const waiting = phase !== "confirm" && lifecycleAction !== null;

  return (
    <AppLifecycleContext.Provider value={{ requestRestart, requestUpdate }}>
      {children}
      <DesktopNotifications />
      <Dialog
        open={stopAllPrompt != null}
        onOpenChange={(open) => {
          if (!open) setStopAllPrompt(null);
        }}
      >
        <DialogContent className="max-w-xl gap-0 overflow-x-hidden overflow-y-auto p-0">
          <DialogHeader className="flex-row items-center gap-3 p-5 pb-4 text-left">
            <IconTile icon={Power} tone="warning" />
            <DialogTitle className="text-xl">Stop all servers?</DialogTitle>
          </DialogHeader>
          <DialogDescription asChild>
            <div className="space-y-3 px-5 pb-5 text-sm">
              <Callout>{describeActivity(stopAllPrompt ?? IDLE)}.</Callout>
              <p className="text-muted-foreground">
                Players will be disconnected. Each server gets time to save its world first. The
                manager keeps running.
              </p>
            </div>
          </DialogDescription>
          <DialogFooter className="border-t border-border bg-background/40 px-5 py-3">
            <Button variant="outline" onClick={() => setStopAllPrompt(null)}>
              Cancel
            </Button>
            <Button onClick={() => void confirmStopAll()}>Stop all servers</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={dialog != null}
        onOpenChange={(open) => {
          if (!open && !busy && phase !== "stopping") closeDialog();
        }}
      >
        <DialogContent
          hideClose={busy}
          className="max-w-xl gap-0 overflow-x-hidden overflow-y-auto p-0"
        >
          {waiting && lifecycleAction ? (
            <>
              <DialogHeader className="flex-row items-center gap-3 p-5 pb-4 text-left">
                <IconTile
                  icon={phase === "stopping" ? LoaderCircle : TriangleAlert}
                  tone={phase === "stopping" ? "busy" : "warning"}
                  spin={phase === "stopping"}
                />
                <DialogTitle className="text-xl">
                  {phase === "stopping"
                    ? `${actionGerund} manager…`
                    : phase === "timed_out"
                      ? "Servers haven't stopped"
                      : "Can't reach the manager's backend"}
                </DialogTitle>
              </DialogHeader>
              <DialogDescription asChild>
                <div className="space-y-3 px-5 pb-5 text-sm text-muted-foreground">
                  {phase === "stopping" ? (
                    <p>
                      Waiting for your servers to save their worlds and shut down. The manager{" "}
                      {lifecycleAction === "restart" ? "restarts" : "closes"} as soon as they have
                      stopped. If you keep the manager open, they still finish stopping.
                    </p>
                  ) : phase === "timed_out" ? (
                    <p>
                      These servers are still running after their full shutdown time. You can keep
                      waiting, or force them to stop.
                    </p>
                  ) : (
                    <p>
                      The manager can't confirm that your servers have stopped. {actionGerund}{" "}
                      anyway may cut a world save short.
                    </p>
                  )}
                  <StopProgressList progress={progress} />
                  {phase !== "unreachable" ? (
                    <p className="text-xs">
                      Force stopping skips the world save and can lose recent progress.
                    </p>
                  ) : null}
                </div>
              </DialogDescription>
              <DialogFooter className="border-t border-border bg-background/40 px-5 py-3">
                {phase === "stopping" ? (
                  <Button
                    variant="outline"
                    onClick={() => waitAbortRef.current?.abort()}
                    disabled={forcing}
                  >
                    Keep manager open
                  </Button>
                ) : (
                  <>
                    <Button variant="outline" onClick={closeDialog} disabled={forcing}>
                      Cancel
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => void runAction(lifecycleAction, true)}
                      disabled={forcing}
                    >
                      {phase === "timed_out" ? "Keep waiting" : "Try again"}
                    </Button>
                  </>
                )}
                {phase === "unreachable" ? (
                  <Button
                    variant="destructive"
                    onClick={() => {
                      closeDialog();
                      void finishLifecycleAction(lifecycleAction);
                    }}
                  >
                    {actionVerb} anyway
                  </Button>
                ) : (
                  <Button
                    variant="destructive"
                    onClick={() => void forceStop(lifecycleAction)}
                    disabled={forcing}
                  >
                    {forcing ? "Force stopping…" : "Force stop now"}
                  </Button>
                )}
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogHeader className="flex-row items-center gap-3 p-5 pb-4 text-left">
                <IconTile
                  icon={isUpdate ? Download : dialog?.action === "restart" ? RotateCw : Power}
                  tone="update"
                />
                <DialogTitle className="text-xl">{title}</DialogTitle>
              </DialogHeader>
              <DialogDescription asChild>
                <div className="space-y-3 px-5 pb-5 text-sm">
                  <Callout>{describeActivity(activity)}.</Callout>
                  <div className="space-y-2 text-muted-foreground">
                    {activity.running > 0 ? (
                      <p>
                        {actionGerund} the manager will safely shut{" "}
                        {activity.running === 1 ? "it" : "them"} down first
                        {isUpdate ? ", after the update has downloaded." : "."}
                      </p>
                    ) : activity.starting ? (
                      <p>
                        {isUpdate
                          ? "Once the update has downloaded, the manager will stop it when it has started, and won't install while it is still starting."
                          : `${actionGerund} the manager now will try to stop it as it comes up, and may cut its start short. You can cancel and wait for it to finish starting.`}
                      </p>
                    ) : null}
                    {activity.updating !== null ? (
                      <p>
                        {isUpdate
                          ? "The manager can't be updated until the game server update finishes; it will tell you if it is still running."
                          : `${actionGerund} the manager now will interrupt the game server update. You can cancel and wait for it to finish.`}
                      </p>
                    ) : null}
                    <p className="text-xs">
                      Players will be disconnected when the server stops. Each server gets time to
                      save its world first. You can cancel and stop servers yourself first if you
                      prefer.
                    </p>
                  </div>
                </div>
              </DialogDescription>
              <DialogFooter className="border-t border-border bg-background/40 px-5 py-3">
                <Button variant="outline" onClick={closeDialog} disabled={busy}>
                  Cancel
                </Button>
                <Button onClick={confirm} disabled={busy}>
                  {busy ? "Shutting down…" : `${actionVerb} manager`}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </AppLifecycleContext.Provider>
  );
}

const TILE_TONE = {
  update: "text-status-update",
  busy: "text-status-busy",
  warning: "text-status-busy",
} as const;

/** Icon tile that leads a dialog header (same look as the self-update dialog). */
function IconTile({
  icon: Icon,
  tone,
  spin,
}: {
  icon: LucideIcon;
  tone: keyof typeof TILE_TONE;
  spin?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-border bg-background",
        TILE_TONE[tone],
      )}
    >
      <Icon className={cn("h-5 w-5", spin && "motion-safe:animate-spin")} aria-hidden="true" />
    </div>
  );
}

/** Bordered lead line that states what is running right now. */
function Callout({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-md border border-border bg-background px-3 py-2.5 font-semibold text-foreground">
      {children}
    </p>
  );
}

/** Which servers are still up while the manager waits for them to stop. */
function StopProgressList({ progress }: { progress: StopProgress | null }) {
  if (!progress) return null;
  const stopping = new Map(progress.stopping.map((s) => [s.name, s]));
  return (
    <ul className="space-y-1 rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground">
      {progress.remaining.map((name) => {
        const s = stopping.get(name);
        return (
          <li key={name} className="flex items-center justify-between gap-3">
            <span className="truncate font-medium">{name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">
              {s
                ? `Stopping… saving world (${Math.round(s.elapsedSeconds)} s of up to ${Math.round(s.timeoutSeconds)} s)`
                : "Waiting to stop"}
            </span>
          </li>
        );
      })}
      {progress.starting ? (
        <li className="text-xs text-muted-foreground">
          A server is still starting; it will be stopped once it is up.
        </li>
      ) : null}
      <li className="pt-1 text-xs text-muted-foreground">Waited {progress.waitedSeconds} s</li>
    </ul>
  );
}
