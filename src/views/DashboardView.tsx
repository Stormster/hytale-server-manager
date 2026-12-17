import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { rectSortingStrategy, SortableContext } from "@dnd-kit/sortable";
import { useQueryClient } from "@tanstack/react-query";
import { ExternalLink, FolderInput, GripVertical, Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useBackupScheduleList } from "@/api/hooks/useBackupSchedule";
import { useCreateBackup } from "@/api/hooks/useBackups";
import { useAppInfo, useManagerUpdate, usePublicIp } from "@/api/hooks/useInfo";
import { useInstances, useReorderInstances, useSetActiveInstance } from "@/api/hooks/useInstances";
import { useSparklines } from "@/api/hooks/useMetrics";
import { useServerStatus, useStartServer, useStopServer } from "@/api/hooks/useServer";
import { useSettings } from "@/api/hooks/useSettings";
import { useAllInstancesUpdateStatus } from "@/api/hooks/useUpdater";
import type { ViewName } from "@/components/AppSidebar";
import { useAppUpdate } from "@/components/AppUpdateProvider";
import { CloudSyncWarning } from "@/components/CloudSyncWarning";
import { MissingServersNotice } from "@/components/dashboard/MissingServersNotice";
import { ServerCard, shortVersion } from "@/components/dashboard/ServerCard";
import { StatusSummary } from "@/components/dashboard/StatusSummary";
import { InstallServerDialog } from "@/components/InstallServerDialog";
import { StatusIndicator } from "@/components/StatusIndicator";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { waitForServerStopped } from "@/lib/appLifecycle";
import { summarizeStates } from "@/lib/dashboardSummary";
import { instanceStatusFromServerStatus, withPendingStart } from "@/lib/instanceStatus";
import { usePendingStartNames } from "@/lib/pendingStart";

interface DashboardViewProps {
  onNavigate: (view: ViewName) => void;
  onAddServer?: () => void;
  onImportServer?: () => void;
}

function useDashboardSensors() {
  return useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 8 },
    }),
  );
}

export function DashboardView({ onNavigate, onAddServer, onImportServer }: DashboardViewProps) {
  const { data: settings } = useSettings();
  const { data: instances } = useInstances();
  const { data: serverStatus } = useServerStatus();
  const { data: allUpdateStatus } = useAllInstancesUpdateStatus();
  const { data: appInfo } = useAppInfo();
  const { data: managerUpdate } = useManagerUpdate();
  const { data: sparklines } = useSparklines({ points: 60, window: 1800 });
  const { data: scheduleList } = useBackupScheduleList();
  const appUpdate = useAppUpdate();
  const startServer = useStartServer();
  const stopServer = useStopServer();
  const setActive = useSetActiveInstance();
  const reorderInstances = useReorderInstances();
  const queryClient = useQueryClient();
  const [installOpen, setInstallOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  // Instances whose restart is waiting for the old process to exit (up to its stop window).
  const [restarting, setRestarting] = useState<ReadonlySet<string>>(new Set());
  const setRestartingFor = (name: string, on: boolean) =>
    setRestarting((prev) => {
      const next = new Set(prev);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });
  const dndSensors = useDashboardSensors();

  const anyRunning = (serverStatus?.running_instances?.length ?? 0) > 0;
  const activeInstance = settings?.active_instance || "None";
  const rootDir = (settings?.root_dir || "").replace(/[/\\]+$/, "");
  const { data: publicIpData } = usePublicIp(anyRunning);

  const updateCount = (instances ?? []).filter(
    (i) => i.installed && allUpdateStatus?.instances?.[i.name]?.update_available,
  ).length;
  const pendingStarts = usePendingStartNames();
  const summaryChips = summarizeStates(
    (instances ?? []).map((i) =>
      i.installed
        ? withPendingStart(
            instanceStatusFromServerStatus(serverStatus, i.name),
            pendingStarts.has(i.name),
          ).state
        : "warning",
    ),
    updateCount,
  );

  const handleCopyIp = async (gamePort: number) => {
    const ip = publicIpData?.ip;
    if (!ip) return;
    const text = `${ip}:${gamePort}`;
    try {
      await navigator.clipboard.writeText(text);
      toast.success("IP copied to clipboard");
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      toast.success("IP copied to clipboard");
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    setActiveId(null);
    if (!over || active.id === over.id || !instances) return;
    const oldIndex = instances.findIndex((i) => i.name === active.id);
    const newIndex = instances.findIndex((i) => i.name === over.id);
    if (oldIndex < 0 || newIndex < 0) return;
    const newOrder = [...instances];
    const [removed] = newOrder.splice(oldIndex, 1);
    newOrder.splice(newIndex, 0, removed);
    reorderInstances.mutate(newOrder.map((i) => i.name));
  };

  const createBackup = useCreateBackup();

  const handleCreateBackup = (instanceName: string) => {
    const doBackup = () => createBackup.mutate(undefined);
    if (instanceName !== activeInstance) {
      setActive.mutate(instanceName, {
        onSuccess: () => doBackup(),
      });
    } else {
      doBackup();
    }
  };

  const handleRestart = (instanceName: string) => {
    if (restarting.has(instanceName)) return;
    setRestartingFor(instanceName, true);
    stopServer.mutate(instanceName, {
      onSuccess: async () => {
        // The stop runs in the background while the world saves; start again
        // only once the old process is gone.
        if (!(await waitForServerStopped(instanceName))) {
          setRestartingFor(instanceName, false);
          toast.error("Restart cancelled", {
            description: `${instanceName} did not stop, so it was not started again. Check its console.`,
          });
          return;
        }
        setTimeout(() => {
          // Same as the Start button: open the Console now and show "Starting" while the
          // request runs. This view unmounts with the navigation, so use the promise.
          onNavigate("server");
          startServer
            .mutateAsync(instanceName)
            .catch(() => {
              // useStartServer shows the error toast and clears the pending start.
            })
            .finally(() => setRestartingFor(instanceName, false));
        }, 1500);
      },
      onError: () => setRestartingFor(instanceName, false),
    });
  };

  const handleOpenFolder = async (instanceName: string) => {
    if (!rootDir) return;
    const sep = rootDir.includes("\\") ? "\\" : "/";
    const path = [rootDir.replace(/[/\\]+$/, ""), instanceName].join(sep);
    const { openPathInExplorer } = await import("@/lib/openPath");
    await openPathInExplorer(path);
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex-1 overflow-y-auto">
        <div className="page-wrap space-y-5 px-6 py-6">
          {/* Manager update banner: in-app updater in the desktop app, release link otherwise */}
          {appUpdate.update ? (
            <div className="flex flex-col gap-2 rounded-lg border bg-accent/50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-sm">
                Manager v{appUpdate.update.version} is available (current: v
                {appInfo?.manager_version ?? appUpdate.update.current_version})
              </p>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => onNavigate("updates")}
                  className="text-sm font-medium text-status-update hover:underline"
                >
                  What&apos;s new
                </button>
                <Button size="sm" onClick={appUpdate.startUpdate} disabled={appUpdate.updating}>
                  {appUpdate.updating ? "Updating…" : "Update now"}
                </Button>
              </div>
            </div>
          ) : (
            managerUpdate?.update_available && (
              <div className="flex flex-col gap-2 rounded-lg border bg-accent/50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-sm">
                  Manager v{managerUpdate.latest_version} is available (current: v
                  {appInfo?.manager_version})
                </p>
                {managerUpdate.download_url && (
                  <a
                    href={managerUpdate.download_url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 text-sm font-medium text-status-update hover:underline"
                  >
                    View release <ExternalLink className="h-3 w-3 shrink-0" />
                  </a>
                )}
              </div>
            )
          )}

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <h2 className="text-[22px] font-extrabold tracking-tight">Dashboard</h2>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-3">
              <StatusSummary chips={summaryChips} />
              <Button size="sm" onClick={onAddServer} className="gap-1.5">
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                Add server
              </Button>
            </div>
          </div>

          <MissingServersNotice />
          <CloudSyncWarning provider={settings?.root_dir_cloud_sync} />

          {/* Instance blocks */}
          <DndContext
            sensors={dndSensors}
            collisionDetection={closestCenter}
            onDragStart={({ active }) => setActiveId(active.id as string)}
            onDragEnd={handleDragEnd}
          >
            <SortableContext
              items={instances?.map((i) => i.name) ?? []}
              strategy={rectSortingStrategy}
            >
              {/* Columns follow the width of this block (window minus the sidebar), not the window. */}
              <div className="@container">
                <div className="grid grid-cols-1 gap-3.5 @min-[960px]:grid-cols-2 @min-[1500px]:grid-cols-3">
                  {instances?.length ? (
                    instances.map((inst) => (
                      <ServerCard
                        key={inst.name}
                        inst={inst}
                        activeInstance={activeInstance}
                        serverStatus={serverStatus}
                        spark={sparklines?.instances?.[inst.name]}
                        schedule={scheduleList?.instances?.[inst.name]}
                        autoRestartSetting={
                          settings?.instance_server_settings?.[inst.name]?.auto_restart
                        }
                        updateAvailable={
                          inst.installed &&
                          !!allUpdateStatus?.instances?.[inst.name]?.update_available
                        }
                        hasUpdateStatus={
                          !!(inst.installed && allUpdateStatus?.instances?.[inst.name])
                        }
                        onNavigate={onNavigate}
                        onRestart={handleRestart}
                        restarting={restarting.has(inst.name)}
                        onCreateBackup={handleCreateBackup}
                        onOpenFolder={handleOpenFolder}
                        onCopyIp={handleCopyIp}
                        onInstall={() => setInstallOpen(true)}
                        onSelect={() => setActive.mutate(inst.name)}
                        setActive={setActive}
                        startServer={startServer}
                        stopServer={stopServer}
                        createBackup={createBackup}
                      />
                    ))
                  ) : (
                    <Card className="col-span-full">
                      <CardContent className="py-12 text-center">
                        <p className="mb-6 text-muted-foreground">No instances yet.</p>
                        <div className="flex flex-wrap justify-center gap-3">
                          <Button onClick={onAddServer} className="gap-2">
                            <Plus className="h-4 w-4" />
                            Add new
                          </Button>
                          <Button variant="outline" onClick={onImportServer} className="gap-2">
                            <FolderInput className="h-4 w-4" />
                            Import existing
                          </Button>
                        </div>
                      </CardContent>
                    </Card>
                  )}
                </div>
              </div>
            </SortableContext>

            <DragOverlay dropAnimation={null}>
              {activeId && instances
                ? (() => {
                    const inst = instances.find((i) => i.name === activeId);
                    if (!inst) return null;
                    const { state } = inst.installed
                      ? withPendingStart(
                          instanceStatusFromServerStatus(serverStatus, inst.name),
                          pendingStarts.has(inst.name),
                        )
                      : { state: "warning" as const };
                    return (
                      <Card className="cursor-grabbing opacity-90 shadow-xl ring-2 ring-primary/50 rotate-2">
                        <CardContent className="space-y-3 pt-5">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              <GripVertical className="h-4 w-4 shrink-0 text-muted-foreground" />
                              <p className="line-clamp-2 text-base font-semibold leading-tight">
                                {inst.name}
                              </p>
                            </div>
                            <StatusIndicator
                              state={state}
                              label={!inst.installed ? "Not installed" : undefined}
                              size="md"
                            />
                          </div>
                          <p className="text-xs text-muted-foreground">
                            {inst.installed
                              ? `${shortVersion(inst.version)} · ${inst.patchline}`
                              : "—"}
                          </p>
                        </CardContent>
                      </Card>
                    );
                  })()
                : null}
            </DragOverlay>
          </DndContext>

          <InstallServerDialog
            open={installOpen}
            onOpenChange={setInstallOpen}
            onSuccess={() => {
              queryClient.invalidateQueries({ queryKey: ["instances"] });
              queryClient.invalidateQueries({ queryKey: ["updater", "all-instances"] });
              queryClient.invalidateQueries({ queryKey: ["updater", "local-status"] });
              queryClient.invalidateQueries({ queryKey: ["server", "status"] });
            }}
          />

          <p className="text-xs text-muted-foreground">
            <a
              href="https://github.com/Stormster/hytale-server-manager/issues"
              target="_blank"
              rel="noreferrer"
              className="text-foreground hover:underline"
            >
              Report issues on GitHub
            </a>
          </p>
        </div>
      </div>
    </div>
  );
}
