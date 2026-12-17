import { useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  CheckCircle2,
  Download,
  Package,
  RefreshCw,
  Server,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useAggregatedPendingUpdates } from "@/api/hooks/useAggregatedUpdates";
import { useBackupScheduleList } from "@/api/hooks/useBackupSchedule";
import { useAppInfo } from "@/api/hooks/useInfo";
import { useAllNitradoUpdateStatus } from "@/api/hooks/useMods";
import { useServerStatus } from "@/api/hooks/useServer";
import { useSettings } from "@/api/hooks/useSettings";
import { useUpdateFlow, useUpdateRefresh } from "@/api/hooks/useUpdateFlow";
import {
  type InstanceUpdateInfo,
  useAllInstancesUpdateStatus,
  useUpdaterLocalStatus,
} from "@/api/hooks/useUpdater";
import type { ViewName } from "@/components/AppSidebar";
import { useAppUpdate } from "@/components/AppUpdateProvider";
import { InstallServerDialog } from "@/components/InstallServerDialog";
import { ManagerUpdateItem } from "@/components/ManagerUpdateItem";
import { StatusGlyph } from "@/components/StatusIndicator";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { UpdateProgress } from "@/components/updates/UpdateProgress";
import { UpdateRow, UpdateStatus } from "@/components/updates/UpdateRow";
import { backupBeforeUpdateNote } from "@/lib/backupSchedule";
import {
  ACTION_HIGHLIGHT_CLASS,
  ACTION_HIGHLIGHT_MS,
  setPendingActionHighlight,
} from "@/lib/pendingActionHighlight";

export interface UpdateViewProps {
  onNavigate?: (view: ViewName) => void;
}

export function UpdateView({ onNavigate }: UpdateViewProps = {}) {
  const { data: settings } = useSettings();
  const queryClient = useQueryClient();
  const refreshOnUpdateComplete = useUpdateRefresh();
  const {
    updating,
    progress,
    progressStatus,
    progressDetail,
    updateDone,
    setUpdateDone,
    backupFailureDialogOpen,
    setBackupFailureDialogOpen,
    backupFailureMessage,
    lastUpdateAttempt,
    doUpdateActual,
    runUpdateAll,
  } = useUpdateFlow(refreshOnUpdateComplete);
  const [installOpen, setInstallOpen] = useState(false);
  const { data: localStatus } = useUpdaterLocalStatus();
  const {
    data: allUpdateStatus,
    isLoading: checkingUpdates,
    refetch: refetchUpdates,
  } = useAllInstancesUpdateStatus();
  const { data: appInfo } = useAppInfo();
  const { checkNow: checkAppUpdate } = useAppUpdate();
  const { refetch: refetchNitradoAll } = useAllNitradoUpdateStatus();
  const aggregated = useAggregatedPendingUpdates();
  const { data: scheduleList } = useBackupScheduleList();

  const activeInstance = settings?.active_instance || "None";
  const activeStatus =
    activeInstance !== "None" ? allUpdateStatus?.instances?.[activeInstance] : undefined;
  const rr = allUpdateStatus?.remote_release ?? null;
  const rp = allUpdateStatus?.remote_prerelease ?? null;
  const updateAvailable = activeStatus?.update_available ?? false;
  const hasStatus = !!allUpdateStatus;

  const instancesWithUpdates = hasStatus
    ? Object.entries(allUpdateStatus?.instances ?? {}).filter(([, info]) => info.update_available)
    : [];

  const { data: serverStatus } = useServerStatus();
  const runningInstanceNames = new Set(serverStatus?.running_instances?.map((r) => r.name) ?? []);
  /** True if the active instance (being updated) is running */
  const activeInstanceRunning =
    activeInstance !== "None" && runningInstanceNames.has(activeInstance);
  /** Instances with updates that are currently running (for Update all dialog) */
  const instancesToUpdateRunning = instancesWithUpdates.filter(([name]) =>
    runningInstanceNames.has(name),
  );
  const runningCountForUpdateAll = instancesToUpdateRunning.length;
  const backgroundUpdateInProgress = !!serverStatus?.update_in_progress;

  const [shutdownConfirmOpen, setShutdownConfirmOpen] = useState(false);
  const [updateLeaveWarningOpen, setUpdateLeaveWarningOpen] = useState(false);
  const [updateLeaveDontShow, setUpdateLeaveDontShow] = useState(false);
  const [updateCurrentChoiceOpen, setUpdateCurrentChoiceOpen] = useState(false);
  const [pendingUpdateCurrentPatchline, setPendingUpdateCurrentPatchline] =
    useState<string>("release");
  const [pendingUpdate, setPendingUpdate] = useState<
    | {
        type: "current";
        patchline: string;
        graceful?: boolean;
      }
    | { type: "all"; graceful?: boolean }
    | null
  >(null);

  const SKIP_UPDATE_LEAVE_KEY = "hytale-manager:skipUpdateLeaveWarning";

  const updateActionsRef = useRef<HTMLDivElement | null>(null);
  const updateCurrentActionRef = useRef<HTMLButtonElement | null>(null);
  const updateAllActionRef = useRef<HTMLButtonElement | null>(null);
  const highlightTimeoutRef = useRef<number | null>(null);
  const [highlightedAction, setHighlightedAction] = useState<"current" | "all" | null>(null);

  const handleRefresh = () => {
    setUpdateDone(null);
    void refetchUpdates();
    void refetchNitradoAll();
    void queryClient.invalidateQueries({ queryKey: ["info"] });
    void queryClient.invalidateQueries({ queryKey: ["info", "manager-update"] });
    void checkAppUpdate();
    void queryClient.invalidateQueries({ queryKey: ["mods", "nitrado-update-status"] });
  };

  const flashUpdateAction = useCallback((action: "current" | "all") => {
    if (highlightTimeoutRef.current != null) {
      window.clearTimeout(highlightTimeoutRef.current);
    }
    setHighlightedAction(action);
    highlightTimeoutRef.current = window.setTimeout(() => {
      setHighlightedAction(null);
      highlightTimeoutRef.current = null;
    }, ACTION_HIGHLIGHT_MS);
  }, []);

  const scrollToUpdateActions = useCallback(() => {
    updateActionsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    const actionToHighlight = updateAvailable
      ? "current"
      : instancesWithUpdates.length > 0
        ? "all"
        : null;
    if (actionToHighlight) {
      flashUpdateAction(actionToHighlight);
    }
  }, [flashUpdateAction, instancesWithUpdates.length, updateAvailable]);

  useEffect(() => {
    return () => {
      if (highlightTimeoutRef.current != null) {
        window.clearTimeout(highlightTimeoutRef.current);
      }
    };
  }, []);

  const confirmAndRunUpdate = useCallback(
    (
      update:
        | { type: "current"; patchline: string; graceful?: boolean }
        | { type: "all"; graceful?: boolean },
    ) => {
      if (typeof localStorage !== "undefined" && localStorage.getItem(SKIP_UPDATE_LEAVE_KEY)) {
        if (update.type === "current") {
          doUpdateActual(update.patchline, { graceful: update.graceful ?? false });
        } else {
          setShutdownConfirmOpen(false);
          runUpdateAll(update.graceful ?? false);
        }
        return;
      }
      setPendingUpdate(update);
      setUpdateLeaveWarningOpen(true);
    },
    [doUpdateActual, runUpdateAll],
  );

  const handleUpdateLeaveContinue = useCallback(() => {
    if (updateLeaveDontShow && typeof localStorage !== "undefined") {
      localStorage.setItem(SKIP_UPDATE_LEAVE_KEY, "1");
    }
    setUpdateLeaveWarningOpen(false);
    setUpdateLeaveDontShow(false);
    if (pendingUpdate) {
      if (pendingUpdate.type === "current") {
        doUpdateActual(pendingUpdate.patchline, {
          graceful: pendingUpdate.graceful ?? false,
        });
      } else {
        runUpdateAll(pendingUpdate.graceful ?? false);
      }
      setPendingUpdate(null);
    }
  }, [pendingUpdate, updateLeaveDontShow, doUpdateActual, runUpdateAll]);

  const doUpdateAll = useCallback(() => {
    if (runningCountForUpdateAll > 0) {
      setShutdownConfirmOpen(true);
      return;
    }
    confirmAndRunUpdate({ type: "all" });
  }, [runningCountForUpdateAll, confirmAndRunUpdate]);

  const handleUpdateChoice = useCallback(
    (graceful: boolean) => {
      setShutdownConfirmOpen(false);
      confirmAndRunUpdate({ type: "all", graceful });
    },
    [confirmAndRunUpdate],
  );

  const handleUpdateCurrentChoice = useCallback(
    (patchline: string, graceful: boolean) => {
      setUpdateCurrentChoiceOpen(false);
      confirmAndRunUpdate({ type: "current", patchline, graceful });
    },
    [confirmAndRunUpdate],
  );

  const iv = localStatus?.installed_version ?? "...";
  const ip = localStatus?.installed_patchline ?? "release";
  const notInstalled = iv === "unknown" || iv === "...";

  const backupNote = (names: string[]) => backupBeforeUpdateNote(names, scheduleList);
  const pendingTargets =
    pendingUpdate?.type === "current"
      ? [activeInstance]
      : pendingUpdate?.type === "all"
        ? instancesWithUpdates.map(([name]) => name)
        : [];
  const pendingBackupNote = backupNote(pendingTargets);
  const allBackupNote = backupNote(instancesWithUpdates.map(([name]) => name));
  const currentBackupNote = backupNote([activeInstance]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex-1 overflow-y-auto">
        <div className="page-wrap space-y-5 px-6 py-6">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-xl font-bold">Updates</h2>
            <Button
              onClick={handleRefresh}
              disabled={checkingUpdates || updating}
              className="gap-2"
            >
              <RefreshCw className="h-4 w-4" />
              {checkingUpdates ? "Checking..." : "Refresh all"}
            </Button>
          </div>

          <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
            <section aria-labelledby="updates-all-heading" className="space-y-2">
              <h3
                id="updates-all-heading"
                className="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
              >
                Everything in one place
              </h3>
              {aggregated.pendingCount === 0 && (
                <p className="flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-2.5 text-sm font-medium">
                  <CheckCircle2 aria-hidden="true" className="h-4 w-4 text-status-running" />
                  Everything is up to date right now.
                </p>
              )}
              <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card text-sm">
                <ManagerUpdateItem />
                {appInfo?.experimental_addon_installed && (
                  <UpdateRow
                    icon={Sparkles}
                    title="Experimental addon"
                    status={
                      appInfo.experimental_addon_update_error ? (
                        <UpdateStatus kind="error" text="Update check failed" />
                      ) : appInfo.experimental_addon_update_available ? (
                        <UpdateStatus
                          kind="available"
                          text={`Update available${
                            appInfo.experimental_addon_latest_version
                              ? ` → v${appInfo.experimental_addon_latest_version}`
                              : ""
                          }`}
                        />
                      ) : (
                        <UpdateStatus
                          kind="current"
                          text={`Up to date${
                            appInfo.experimental_addon_installed_version
                              ? ` (v${appInfo.experimental_addon_installed_version})`
                              : ""
                          }`}
                        />
                      )
                    }
                  >
                    {appInfo.experimental_addon_update_error && (
                      <p className="text-xs text-muted-foreground">
                        {appInfo.experimental_addon_update_error}
                      </p>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      onClick={() => {
                        setPendingActionHighlight("experimental-addon-update");
                        onNavigate?.("experimental");
                      }}
                    >
                      Open addon settings
                    </Button>
                  </UpdateRow>
                )}
                <UpdateRow
                  icon={Server}
                  title="Hytale game server (per instance)"
                  status={
                    aggregated.gameInstances.length > 0 ? (
                      <UpdateStatus
                        kind="available"
                        text={`${aggregated.gameInstances.length} with updates`}
                      />
                    ) : (
                      <UpdateStatus kind="current" text="Up to date" />
                    )
                  }
                >
                  {aggregated.gameInstances.length > 0 && (
                    <>
                      <ul className="space-y-1 text-muted-foreground">
                        {aggregated.gameInstances.map(([name, info]) => (
                          <li key={name}>
                            <span className="font-medium text-foreground">{name}</span>
                            {": "}
                            {info.installed_version} →{" "}
                            {info.installed_patchline === "release"
                              ? (allUpdateStatus?.remote_release ?? "?")
                              : (allUpdateStatus?.remote_prerelease ?? "?")}
                            <span className="text-xs"> ({info.installed_patchline})</span>
                          </li>
                        ))}
                      </ul>
                      <Button
                        size="sm"
                        variant="outline"
                        type="button"
                        onClick={scrollToUpdateActions}
                      >
                        Go to update actions
                      </Button>
                    </>
                  )}
                </UpdateRow>
                <UpdateRow
                  icon={Package}
                  title="Required server plugins (Nitrado WebServer + Query)"
                  status={
                    aggregated.nitradoInstances.length > 0 ? (
                      <UpdateStatus
                        kind="available"
                        text={`${aggregated.nitradoInstances.length} instance(s)`}
                      />
                    ) : (
                      <UpdateStatus kind="current" text="Up to date" />
                    )
                  }
                >
                  {aggregated.nitradoInstances.length > 0 && (
                    <>
                      <ul className="space-y-1 text-muted-foreground">
                        {aggregated.nitradoInstances.map(([name, row]) => (
                          <li key={name}>
                            <span className="font-medium text-foreground">{name}</span>
                            {": WebServer "}
                            {row.webserver.installed ?? "—"} → {row.webserver.latest ?? "?"}
                            {", Query "}
                            {row.query.installed ?? "—"} → {row.query.latest ?? "?"}
                          </li>
                        ))}
                      </ul>
                      <Button
                        size="sm"
                        variant="outline"
                        type="button"
                        onClick={() => {
                          setPendingActionHighlight("mods-update-plugins");
                          onNavigate?.("mods");
                        }}
                      >
                        Open Mods to update plugins
                      </Button>
                    </>
                  )}
                </UpdateRow>
              </ul>
            </section>

            <section aria-labelledby="updates-game-heading" className="space-y-2">
              <h3
                id="updates-game-heading"
                className="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
              >
                Game server version and channel
              </h3>

              {/* Not installed: offer Install Server */}
              {notInstalled && activeInstance !== "None" && (
                <div className="space-y-3 rounded-lg border border-border bg-card px-4 py-4">
                  <p className="text-sm text-muted-foreground">
                    No server is installed for this instance. Install the Hytale server to check for
                    updates.
                  </p>
                  <Button onClick={() => setInstallOpen(true)} className="gap-2">
                    <Download className="h-4 w-4" />
                    Install Server
                  </Button>
                </div>
              )}

              <InstallServerDialog
                open={installOpen}
                onOpenChange={setInstallOpen}
                onSuccess={() => {
                  queryClient.invalidateQueries({ queryKey: ["instances"] });
                  queryClient.invalidateQueries({ queryKey: ["server", "status"] });
                  queryClient.invalidateQueries({ queryKey: ["updater", "local-status"] });
                  queryClient.invalidateQueries({ queryKey: ["updater", "all-instances"] });
                }}
              />

              {/* Version info and update actions - only when server is installed */}
              {!notInstalled && (
                <>
                  {/* Action card - update on current channel */}
                  {hasStatus && !updating && !updateDone && !backgroundUpdateInProgress && (
                    <div ref={updateActionsRef}>
                      <div className="space-y-4 rounded-lg border border-border bg-card px-4 py-4">
                        {updateAvailable ? (
                          <>
                            <div>
                              <p className="flex items-center gap-2 text-sm font-semibold">
                                <StatusGlyph state="update" size="md" />
                                New {ip === "release" ? "Release" : "Pre-release"} version available
                              </p>
                              <p className="mt-1 text-sm text-muted-foreground">
                                {iv} → {ip === "release" ? rr : rp}
                              </p>
                            </div>
                            <div className="flex flex-wrap gap-2">
                              <Button
                                ref={updateCurrentActionRef}
                                onClick={() => {
                                  if (activeInstanceRunning) {
                                    setPendingUpdateCurrentPatchline(ip);
                                    setUpdateCurrentChoiceOpen(true);
                                  } else {
                                    confirmAndRunUpdate({ type: "current", patchline: ip });
                                  }
                                }}
                                disabled={updating}
                                className={
                                  highlightedAction === "current"
                                    ? ACTION_HIGHLIGHT_CLASS
                                    : undefined
                                }
                              >
                                Update this server
                              </Button>
                              {instancesWithUpdates.length > 0 && (
                                <Button
                                  ref={updateAllActionRef}
                                  variant="outline"
                                  onClick={doUpdateAll}
                                  disabled={checkingUpdates || updating}
                                  className={`gap-2 ${
                                    highlightedAction === "all" ? ACTION_HIGHLIGHT_CLASS : ""
                                  }`}
                                >
                                  <RefreshCw className="h-4 w-4" />
                                  Update all servers ({instancesWithUpdates.length})
                                </Button>
                              )}
                            </div>
                            {instancesWithUpdates.length > 0 && (
                              <InstanceUpdateList
                                rows={instancesWithUpdates}
                                release={rr}
                                prerelease={rp}
                              />
                            )}
                          </>
                        ) : instancesWithUpdates.length > 0 ? (
                          <div className="space-y-3">
                            <p className="flex items-center gap-2 text-sm font-semibold">
                              <StatusGlyph state="update" size="md" />
                              {instancesWithUpdates.length} instance(s) have updates available
                            </p>
                            <InstanceUpdateList
                              rows={instancesWithUpdates}
                              release={rr}
                              prerelease={rp}
                            />
                            <Button
                              ref={updateAllActionRef}
                              onClick={doUpdateAll}
                              disabled={checkingUpdates || updating}
                              className={`gap-2 ${
                                highlightedAction === "all" ? ACTION_HIGHLIGHT_CLASS : ""
                              }`}
                            >
                              <RefreshCw className="h-4 w-4" />
                              Update all servers ({instancesWithUpdates.length})
                            </Button>
                          </div>
                        ) : (
                          <p className="flex items-center gap-2 text-sm font-semibold">
                            <CheckCircle2
                              aria-hidden="true"
                              className="h-4 w-4 text-status-running"
                            />
                            All servers are up to date.
                          </p>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Leave-page warning before starting update */}
                  <Dialog
                    open={updateLeaveWarningOpen}
                    onOpenChange={(open) => {
                      setUpdateLeaveWarningOpen(open);
                      if (!open) {
                        setPendingUpdate(null);
                        setUpdateLeaveDontShow(false);
                      }
                    }}
                  >
                    <DialogContent>
                      <DialogHeader>
                        <DialogTitle>Starting update</DialogTitle>
                        <DialogDescription asChild>
                          <p className="text-sm text-muted-foreground">
                            You can leave this page during the download and install. You&apos;ll get
                            a notification when it completes. It&apos;s recommended not to make any
                            changes to your servers until the process finishes.
                          </p>
                        </DialogDescription>
                      </DialogHeader>
                      {pendingBackupNote && (
                        <p className="flex items-center gap-2 text-sm font-medium">
                          <Archive aria-hidden="true" className="h-4 w-4 shrink-0" />
                          {pendingBackupNote}
                        </p>
                      )}
                      <div className="flex items-start gap-3 py-2">
                        <input
                          id="update-leave-dont-show"
                          type="checkbox"
                          checked={updateLeaveDontShow}
                          onChange={(e) => setUpdateLeaveDontShow(e.target.checked)}
                          className="mt-1 h-4 w-4 rounded border-2 border-input bg-transparent accent-primary focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:ring-offset-background"
                        />
                        <Label htmlFor="update-leave-dont-show" className="cursor-pointer text-sm">
                          Don&apos;t show this again
                        </Label>
                      </div>
                      <DialogFooter>
                        <Button variant="outline" onClick={() => setUpdateLeaveWarningOpen(false)}>
                          Cancel
                        </Button>
                        <Button onClick={handleUpdateLeaveContinue}>Continue</Button>
                      </DialogFooter>
                    </DialogContent>
                  </Dialog>

                  {/* Shutdown confirmation when servers running - update all */}
                  <Dialog open={shutdownConfirmOpen} onOpenChange={setShutdownConfirmOpen}>
                    <DialogContent className="w-fit max-w-[min(32rem,90vw)]">
                      <DialogHeader>
                        <DialogTitle>Servers are running</DialogTitle>
                        <DialogDescription asChild>
                          <div className="space-y-2">
                            <p>
                              {runningCountForUpdateAll}{" "}
                              {runningCountForUpdateAll === 1 ? "server is" : "servers are"}{" "}
                              currently running. How would you like to proceed?
                            </p>
                            <p className="text-xs">
                              <strong>Graceful:</strong> Notifies players in-game (1 min, 30s, 10s
                              warnings), then shuts down—giving them time to save and disconnect
                              safely.
                            </p>
                            <p className="text-xs">
                              <strong>Update now:</strong> Stops immediately. Use only when no
                              players are online.
                            </p>
                            {allBackupNote && (
                              <p className="flex items-center gap-2 text-xs font-medium">
                                <Archive aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                                {allBackupNote}
                              </p>
                            )}
                          </div>
                        </DialogDescription>
                      </DialogHeader>
                      <DialogFooter className="flex flex-col items-stretch gap-3 pt-2 sm:flex-col">
                        <div className="flex flex-nowrap gap-2">
                          <Button variant="outline" onClick={() => handleUpdateChoice(false)}>
                            Update now (stop immediately)
                          </Button>
                          <Button onClick={() => handleUpdateChoice(true)}>
                            Graceful update (1 min warning)
                          </Button>
                        </div>
                        <div className="flex justify-end">
                          <Button variant="outline" onClick={() => setShutdownConfirmOpen(false)}>
                            Cancel
                          </Button>
                        </div>
                      </DialogFooter>
                    </DialogContent>
                  </Dialog>

                  {/* Backup failed during update */}
                  <Dialog open={backupFailureDialogOpen} onOpenChange={setBackupFailureDialogOpen}>
                    <DialogContent>
                      <DialogHeader>
                        <DialogTitle>Pre-update backup failed</DialogTitle>
                        <DialogDescription asChild>
                          <div className="space-y-2 text-sm text-muted-foreground">
                            <p>
                              {backupFailureMessage ||
                                "The update stopped because the automatic pre-update backup failed."}
                            </p>
                            <p>
                              You can try again, or continue without backup. Skipping backup is
                              riskier.
                            </p>
                            <p className="font-medium text-status-busy">
                              If you skip backup, make a manual backup as soon as the update
                              finishes.
                            </p>
                          </div>
                        </DialogDescription>
                      </DialogHeader>
                      <DialogFooter>
                        <Button variant="outline" onClick={() => setBackupFailureDialogOpen(false)}>
                          Cancel
                        </Button>
                        <Button
                          variant="outline"
                          onClick={() => {
                            if (!lastUpdateAttempt) return;
                            setBackupFailureDialogOpen(false);
                            doUpdateActual(lastUpdateAttempt.patchline, {
                              graceful: lastUpdateAttempt.graceful,
                              skipBackup: false,
                            });
                          }}
                          disabled={!lastUpdateAttempt}
                        >
                          Try again
                        </Button>
                        <Button
                          onClick={() => {
                            if (!lastUpdateAttempt) return;
                            setBackupFailureDialogOpen(false);
                            toast.warning(
                              "Continuing without pre-update backup. Please make a manual backup after the update.",
                            );
                            doUpdateActual(lastUpdateAttempt.patchline, {
                              graceful: lastUpdateAttempt.graceful,
                              skipBackup: true,
                            });
                          }}
                          disabled={!lastUpdateAttempt}
                        >
                          Skip backup and continue
                        </Button>
                      </DialogFooter>
                    </DialogContent>
                  </Dialog>

                  {/* Update current choice when server running */}
                  <Dialog
                    open={updateCurrentChoiceOpen}
                    onOpenChange={(open) => {
                      setUpdateCurrentChoiceOpen(open);
                      if (!open) setPendingUpdateCurrentPatchline("release");
                    }}
                  >
                    <DialogContent className="w-fit max-w-[min(32rem,90vw)]">
                      <DialogHeader>
                        <DialogTitle>Server is running</DialogTitle>
                        <DialogDescription asChild>
                          <div className="space-y-2">
                            <p>The current server is running. How would you like to proceed?</p>
                            <p className="text-xs">
                              <strong>Graceful:</strong> Notifies players in-game (1 min, 30s, 10s
                              warnings), then shuts down—giving them time to save and disconnect
                              safely.
                            </p>
                            <p className="text-xs">
                              <strong>Update now:</strong> Stops immediately. Use only when no
                              players are online.
                            </p>
                            {currentBackupNote && (
                              <p className="flex items-center gap-2 text-xs font-medium">
                                <Archive aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                                {currentBackupNote}
                              </p>
                            )}
                          </div>
                        </DialogDescription>
                      </DialogHeader>
                      <DialogFooter className="flex flex-col items-stretch gap-3 pt-2 sm:flex-col">
                        <div className="flex flex-nowrap gap-2">
                          <Button
                            variant="outline"
                            onClick={() =>
                              handleUpdateCurrentChoice(pendingUpdateCurrentPatchline, false)
                            }
                          >
                            Update now (stop immediately)
                          </Button>
                          <Button
                            onClick={() =>
                              handleUpdateCurrentChoice(pendingUpdateCurrentPatchline, true)
                            }
                          >
                            Graceful update (1 min warning)
                          </Button>
                        </div>
                        <div className="flex justify-end">
                          <Button
                            variant="outline"
                            onClick={() => setUpdateCurrentChoiceOpen(false)}
                          >
                            Cancel
                          </Button>
                        </div>
                      </DialogFooter>
                    </DialogContent>
                  </Dialog>

                  {/* Progress card */}
                  {(updating || updateDone || backgroundUpdateInProgress) && (
                    <UpdateProgress
                      title={
                        updateDone
                          ? updateDone.message
                          : backgroundUpdateInProgress && !updating
                            ? `Update in progress${serverStatus?.update_in_progress && serverStatus.update_in_progress !== "__update_all__" ? ` (${serverStatus.update_in_progress})` : ""}… (running in background)`
                            : progressStatus || "Preparing download..."
                      }
                      detail={updating ? progressDetail : undefined}
                      percent={progress}
                      done={updateDone}
                      indeterminate={backgroundUpdateInProgress && !updating}
                    />
                  )}
                </>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}

function InstanceUpdateList({
  rows,
  release,
  prerelease,
}: {
  rows: [string, InstanceUpdateInfo][];
  release: string | null;
  prerelease: string | null;
}) {
  return (
    <ul className="divide-y divide-border rounded-md border border-border bg-background/40 text-sm">
      {rows.map(([name, info]) => {
        const targetVer = info.installed_patchline === "release" ? release : prerelease;
        const channel = info.installed_patchline === "release" ? "Release" : "Pre-release";
        return (
          <li key={name} className="flex flex-col gap-0.5 px-3 py-2">
            <span className="font-medium">{name}</span>
            <span className="text-muted-foreground">
              {channel}: {info.installed_version} → {targetVer ?? "?"}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
