import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useServerStatus } from "@/api/hooks/useServer";
import type { ServerStatus } from "@/api/types";
import {
  getServerActivity,
  performLifecycleAction,
  type LifecycleAction,
} from "@/lib/appLifecycle";
import {
  IDLE,
  activityFromStatus,
  describeActivity,
  isBusy,
  mergeActivity,
  type ServerActivity,
} from "@/lib/serverActivity";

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
  const busyRef = useRef(false);
  const dialogOpenRef = useRef(false);
  const activityRef = useRef<ServerActivity>(IDLE);
  dialogOpenRef.current = dialog != null;
  activityRef.current = mergeActivity(
    activityFromStatus(serverStatus),
    cachedActivity(queryClient)
  );

  const runAction = useCallback(async (action: LifecycleAction) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await performLifecycleAction(action);
    } finally {
      busyRef.current = false;
      setBusy(false);
      setDialog(null);
    }
  }, []);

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
    [runAction]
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

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const win = getCurrentWindow();
        unlisten = await win.onCloseRequested(async (event) => {
          event.preventDefault();
          if (busyRef.current || dialogOpenRef.current) return;
          await requestWithServerCheck("exit");
        });
      } catch {
        // Not in Tauri (browser dev)
      }
    })();
    return () => unlisten?.();
  }, [requestWithServerCheck]);

  const confirm = () => {
    if (!dialog || busy) return;
    if (dialog.action === "update") {
      const start = updateStartRef.current;
      updateStartRef.current = null;
      setDialog(null);
      start?.();
      return;
    }
    void runAction(dialog.action);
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
    dialog?.action === "update" ? "Updating" : dialog?.action === "restart" ? "Restarting" : "Closing";
  const activity = dialog?.activity ?? IDLE;
  const isUpdate = dialog?.action === "update";

  return (
    <AppLifecycleContext.Provider value={{ requestRestart, requestUpdate }}>
      {children}
      <Dialog
        open={dialog != null}
        onOpenChange={(open) => {
          if (!open && !busy) {
            updateStartRef.current = null;
            setDialog(null);
          }
        }}
      >
        <DialogContent hideClose={busy}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2">
                <p>{describeActivity(activity)}.</p>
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
                  Players will be disconnected when the server stops. You can
                  cancel and stop servers yourself first if you prefer.
                </p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                updateStartRef.current = null;
                setDialog(null);
              }}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button onClick={confirm} disabled={busy}>
              {busy ? "Shutting down…" : `${actionVerb} manager`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppLifecycleContext.Provider>
  );
}
