import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  AlertTriangle,
  Archive,
  CalendarClock,
  Clock,
  Copy,
  Cpu,
  Download,
  FolderOpen,
  GripVertical,
  Loader2,
  MemoryStick,
  Play,
  RotateCw,
  Square,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useCancelAutoRestart, useSetAutoRestart } from "@/api/hooks/useAutoRestart";
import type { useCreateBackup } from "@/api/hooks/useBackups";
import type { useSetActiveInstance } from "@/api/hooks/useInstances";
import type { useStartServer, useStopServer } from "@/api/hooks/useServer";
import type { SparklineSeries } from "@/api/metricsTypes";
import type { BackupScheduleStatus, Instance, ServerStatus } from "@/api/types";
import type { ViewName } from "@/components/AppSidebar";
import { StatusGlyph, StatusIndicator } from "@/components/StatusIndicator";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { autoRestartView } from "@/lib/autoRestart";
import { deferredText, formatIn, formatLocalWhen } from "@/lib/backupSchedule";
import {
  instanceStatusFromServerStatus,
  type ServerState,
  withPendingStart,
} from "@/lib/instanceStatus";
import { clearStartPending, setStartPending, usePendingStart } from "@/lib/pendingStart";
import { formatUptime, isBackupOverdue, timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";
import { Sparkline } from "./Sparkline";
import { useNow } from "./useNow";

export interface ServerCardProps {
  inst: Instance;
  activeInstance: string;
  serverStatus: ServerStatus | undefined;
  spark: SparklineSeries | undefined;
  schedule: BackupScheduleStatus | undefined;
  /** The saved per-server auto-restart switch (settings); unset means on. */
  autoRestartSetting: boolean | undefined;
  /** A restart of this instance is waiting for the old process to exit. */
  restarting: boolean;
  updateAvailable: boolean;
  hasUpdateStatus: boolean;
  onNavigate: (view: ViewName) => void;
  onRestart: (instanceName: string) => void;
  onCreateBackup: (instanceName: string) => void;
  onOpenFolder: (name: string) => void;
  onCopyIp?: (gamePort: number) => void;
  onInstall: () => void;
  onSelect: () => void;
  setActive: ReturnType<typeof useSetActiveInstance>;
  startServer: ReturnType<typeof useStartServer>;
  stopServer: ReturnType<typeof useStopServer>;
  createBackup: ReturnType<typeof useCreateBackup>;
}

const ACCENT: Record<ServerState, string> = {
  running: "bg-status-running",
  stopped: "bg-status-stopped",
  starting: "bg-status-busy",
  stopping: "bg-status-busy",
  restarting: "bg-status-busy",
  crashed: "bg-status-crashed",
  update: "bg-status-update",
  warning: "bg-status-busy",
  info: "bg-status-update",
};

const SPARK_COLOR: Record<ServerState, string> = {
  running: "text-status-running",
  stopped: "text-status-stopped",
  starting: "text-status-busy",
  stopping: "text-status-busy",
  restarting: "text-status-busy",
  crashed: "text-status-crashed",
  update: "text-status-update",
  warning: "text-status-busy",
  info: "text-status-update",
};

export function shortVersion(version: string): string {
  const m = version.match(/v?(\d{4})\.(\d{2})\.(\d{2})/);
  return m ? `v${m[2]}.${m[3]}.${m[1]}` : version;
}

function formatRam(mb: number | null): string {
  if (mb == null) return "—";
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

interface StatProps {
  icon: React.ReactNode;
  title: string;
  value: string;
  muted: boolean;
  children?: React.ReactNode;
}

function Stat({ icon, title, value, muted, children }: StatProps) {
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-1.5 text-[10.5px] font-extrabold uppercase tracking-[0.08em] text-faint">
        {icon}
        {title}
      </div>
      <div className={cn("mb-0.5 mt-px text-[17px] font-bold tabular-nums", muted && "text-faint")}>
        {value}
      </div>
      <div className="h-[26px]">{children}</div>
    </div>
  );
}

export function ServerCard({
  inst,
  activeInstance,
  serverStatus,
  spark,
  schedule,
  autoRestartSetting,
  restarting,
  updateAvailable,
  hasUpdateStatus,
  onNavigate,
  onRestart,
  onCreateBackup,
  onOpenFolder,
  onCopyIp,
  onInstall,
  onSelect,
  setActive,
  startServer,
  stopServer,
  createBackup,
}: ServerCardProps) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useSortable({
    id: inst.name,
    transition: null,
  });
  const cancelRestart = useCancelAutoRestart();
  const setAutoRestart = useSetAutoRestart();

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition: "none", // no animations on drag/drop
  };

  const runningInstances = serverStatus?.running_instances ?? [];
  const isActive = inst.name === activeInstance;
  const installed = inst.installed;
  const runInfo = runningInstances.find((r) => r.name === inst.name);
  const thisRunning = runInfo !== undefined;
  const thisStopping = runInfo?.stopping === true;
  // An old manager backend (before a relaunch) is still saving this world.
  const stoppingElsewhere = !thisRunning && !!serverStatus?.stopping_elsewhere?.includes(inst.name);

  const restartState = serverStatus?.auto_restart?.[inst.name];
  const countingDown = !!restartState?.restart_pending && !restartState.postponed_reason;
  const now = useNow(1000, countingDown);
  const view = autoRestartView(restartState, now);
  // The status only carries `enabled` while there is crash state; the saved setting covers the rest.
  const autoRestartOn = restartState?.enabled ?? autoRestartSetting ?? true;

  // A Start click the status poll can't show yet reads as "Starting" right away.
  const pendingStart = usePendingStart(inst.name) !== undefined;
  const base = withPendingStart(
    instanceStatusFromServerStatus(serverStatus, inst.name),
    pendingStart,
  );
  const state: ServerState = !installed ? "warning" : restarting ? "restarting" : base.state;
  const countdown = view?.kind === "restarting" ? view.countdownSeconds : base.countdownSeconds;
  const statusLabel = !installed ? "Not installed" : restarting ? "Restarting" : undefined;

  const accent = ACCENT[state];
  const sparkColor = SPARK_COLOR[state];
  const live = thisRunning;
  // serverStatus.players is the active instance's only; never show it for another server.
  const players = live
    ? (spark?.latest?.players ?? (isActive ? (serverStatus?.players ?? null) : null))
    : null;
  const cpu = live ? (runInfo?.cpu_percent ?? null) : null;
  const ram = live ? (runInfo?.ram_mb ?? null) : null;
  const uptime = live ? (runInfo?.uptime_seconds ?? null) : null;
  const patchline = inst.patchline.charAt(0).toUpperCase() + inst.patchline.slice(1);

  const legacyExit = serverStatus?.last_exits?.[inst.name];
  const legacyCrash =
    installed && !live && !view && !pendingStart && legacyExit && legacyExit.exit_code !== 0;

  const scheduleText = !schedule
    ? null
    : schedule.enabled && schedule.next_run_at
      ? `${formatLocalWhen(schedule.next_run_at)} · ${formatIn(schedule.next_run_in_seconds)}`
      : "off";
  const deferred = schedule?.enabled ? deferredText(schedule.deferred_reason) : null;

  const stale = isBackupOverdue(inst.last_backup_created ?? null, inst.has_world);

  const starting = installed && !restarting && state === "starting";
  const startStopDisabled =
    startServer.isPending ||
    starting ||
    stopServer.isPending ||
    thisStopping ||
    restarting ||
    stoppingElsewhere ||
    !!serverStatus?.update_in_progress;

  const handleStartStop = () => {
    if (thisRunning) {
      stopServer.mutate(inst.name);
      return;
    }
    // Feedback first: "Starting" on this card, and the Console (where the startup
    // output streams) opens now instead of after the request. This card unmounts with
    // the navigation, so the work below uses promises, not mutate() callbacks.
    setStartPending(inst.name);
    onNavigate("server");
    void (async () => {
      try {
        if (inst.name !== activeInstance) {
          try {
            await setActive.mutateAsync(inst.name);
          } catch (err) {
            clearStartPending(inst.name);
            toast.error("Failed to start server", { description: (err as Error).message });
            return;
          }
        }
        await startServer.mutateAsync(inst.name);
      } catch {
        // useStartServer shows the error toast and clears the pending start.
      }
    })();
  };

  const startStopTip = restarting
    ? "Restarting: waiting for the server to save and stop"
    : thisStopping
      ? `Stopping… saving world (${Math.round(runInfo?.stop_elapsed_seconds ?? 0)} s)`
      : stoppingElsewhere
        ? "Still stopping from a previous session; you can start it once it has stopped"
        : serverStatus?.update_in_progress
          ? "Update in progress – cannot start"
          : starting
            ? "Starting…"
            : thisRunning
              ? "Stop server"
              : "Start server";

  const iconBtn = "h-8 w-8 text-muted-foreground";

  return (
    <Card
      ref={setNodeRef}
      style={style}
      className={cn(
        "group relative overflow-hidden py-3.5 pl-[18px] pr-3.5 transition-colors",
        state === "crashed" && "border-status-crashed/50",
        isActive ? "border-ring ring-1 ring-ring" : "cursor-pointer hover:bg-muted/50",
        isDragging && "opacity-50",
      )}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        if (!isActive) onSelect();
      }}
      role="button"
      tabIndex={0}
      aria-pressed={isActive}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          // Only the card itself selects; keys on its buttons, switch and drag handle are theirs.
          if (e.target !== e.currentTarget) return;
          e.preventDefault();
          if (!isActive) onSelect();
        }
      }}
    >
      <span aria-hidden="true" className={cn("absolute inset-y-0 left-0 w-[3px]", accent)} />

      <div
        {...attributes}
        {...listeners}
        className="flex cursor-grab items-center gap-2.5 select-none active:cursor-grabbing"
        title="Drag to reorder"
      >
        <GripVertical className="h-3.5 w-3.5 shrink-0 text-faint" />
        <h3 className="min-w-0 flex-1 truncate text-base font-extrabold" title={inst.name}>
          {inst.name}
        </h3>
        <StatusIndicator state={state} label={statusLabel} countdownSeconds={countdown} size="md" />
      </div>

      <div className="mb-2.5 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
        {installed ? (
          <>
            <span title={inst.version}>{shortVersion(inst.version)}</span>
            <span className="rounded-[3px] border border-input px-1.5 text-[11px]">
              {patchline}
            </span>
            <span className="text-faint">|</span>
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="cursor-default tabular-nums">Port {inst.game_port ?? 5520}</span>
              </TooltipTrigger>
              <TooltipContent>Game port</TooltipContent>
            </Tooltip>
            {inst.webserver_port != null && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="cursor-default tabular-nums">Web {inst.webserver_port}</span>
                </TooltipTrigger>
                <TooltipContent>Nitrado WebServer port</TooltipContent>
              </Tooltip>
            )}
            {hasUpdateStatus && !updateAvailable && <span className="text-faint">Up to date</span>}
          </>
        ) : (
          <span>—</span>
        )}
      </div>

      {installed && (
        <>
          <div className="grid grid-cols-[0.9fr_1.1fr_1.1fr_1.1fr] gap-3 border-y border-border py-2">
            <Stat
              icon={<Clock className="h-3 w-3" aria-hidden="true" />}
              title="Uptime"
              value={live ? formatUptime(uptime) : "—"}
              muted={!live}
            />
            <Stat
              icon={<Cpu className="h-3 w-3" aria-hidden="true" />}
              title="CPU"
              value={cpu != null ? `${Math.round(cpu)} %` : "—"}
              muted={cpu == null}
            >
              {live && spark && (
                <Sparkline
                  values={spark.cpu_percent}
                  gaps={spark.gap}
                  label="CPU history"
                  zeroBased
                  minSpan={20}
                  className={sparkColor}
                />
              )}
            </Stat>
            <Stat
              icon={<MemoryStick className="h-3 w-3" aria-hidden="true" />}
              title="RAM"
              value={formatRam(ram)}
              muted={ram == null}
            >
              {live && spark && (
                <Sparkline
                  values={spark.ram_mb}
                  gaps={spark.gap}
                  label="RAM history"
                  zeroBased={false}
                  minSpan={256}
                  className={sparkColor}
                />
              )}
            </Stat>
            <Stat
              icon={<Users className="h-3 w-3" aria-hidden="true" />}
              title="Players"
              value={players != null ? String(players) : "—"}
              muted={players == null}
            >
              {live && spark && (
                <Sparkline
                  values={spark.players}
                  gaps={spark.gap}
                  label="Players history"
                  zeroBased
                  minSpan={4}
                  className={sparkColor}
                />
              )}
            </Stat>
          </div>

          <div className="my-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <Archive className="h-3.5 w-3.5" aria-hidden="true" />
              Last backup{" "}
              {inst.last_backup_created ? (
                <b className="font-bold tabular-nums text-foreground">
                  {timeAgo(inst.last_backup_created)}
                </b>
              ) : (
                <b className="font-bold text-foreground">never</b>
              )}
              {stale && (
                <span className="inline-flex items-center gap-1 font-semibold text-status-busy">
                  <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                  Overdue
                </span>
              )}
            </span>
            <span
              className={cn(
                "inline-flex items-center gap-1.5",
                scheduleText === "off" && "text-faint",
              )}
            >
              <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
              {scheduleText === "off" ? (
                "Next: off"
              ) : scheduleText ? (
                <>
                  Next <b className="font-bold tabular-nums text-foreground">{scheduleText}</b>
                </>
              ) : (
                "Next —"
              )}
            </span>
            {deferred && <span className="text-faint">{deferred}</span>}
          </div>
        </>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        {installed ? (
          <>
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex">
                  <Button
                    size="sm"
                    variant={thisRunning || thisStopping ? "outline" : "default"}
                    className="gap-1.5"
                    onClick={handleStartStop}
                    disabled={startStopDisabled}
                  >
                    {starting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : thisRunning ? (
                      <Square className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Play className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {restarting
                      ? "Restarting…"
                      : thisStopping || stoppingElsewhere
                        ? "Stopping…"
                        : starting
                          ? "Starting…"
                          : thisRunning
                            ? "Stop"
                            : "Start"}
                  </Button>
                </span>
              </TooltipTrigger>
              <TooltipContent>{startStopTip}</TooltipContent>
            </Tooltip>
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5"
              onClick={() => onRestart(inst.name)}
              disabled={!thisRunning || thisStopping || restarting}
            >
              <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
              Restart
            </Button>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="icon"
                  variant="ghost"
                  className={iconBtn}
                  aria-label="Backup now"
                  onClick={() => onCreateBackup(inst.name)}
                  disabled={createBackup.isPending}
                >
                  <Archive className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Backup now</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="icon"
                  variant="ghost"
                  className={iconBtn}
                  aria-label="Open folder"
                  onClick={() => onOpenFolder(inst.name)}
                >
                  <FolderOpen className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Open folder</TooltipContent>
            </Tooltip>
            {thisRunning && onCopyIp && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    size="icon"
                    variant="ghost"
                    className={iconBtn}
                    aria-label="Copy public IP and port"
                    onClick={() => onCopyIp(runInfo?.game_port ?? inst.game_port ?? 5520)}
                  >
                    <Copy className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Copy public IP and port</TooltipContent>
              </Tooltip>
            )}
            {/* biome-ignore lint/a11y/noStaticElementInteractions: keeps the switch from selecting the card */}
            <div
              className="ml-auto flex items-center gap-2 text-xs text-muted-foreground"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <label htmlFor={`auto-restart-${inst.name}`} className="cursor-pointer">
                Auto-restart
              </label>
              <Switch
                id={`auto-restart-${inst.name}`}
                checked={autoRestartOn}
                disabled={setAutoRestart.isPending}
                onCheckedChange={(enabled) =>
                  setAutoRestart.mutate({ instance: inst.name, enabled })
                }
              />
            </div>
          </>
        ) : (
          <Button size="sm" onClick={onInstall} className="gap-2">
            <Download className="h-4 w-4" />
            Install Server
          </Button>
        )}
      </div>

      {view && !(pendingStart && view.kind === "crashed") && (
        <div
          role="status"
          className={cn(
            "mt-2.5 flex items-center gap-2.5 rounded-[4px] border px-2.5 py-2 text-[12.5px]",
            view.kind === "restarting" || view.kind === "postponed"
              ? "border-status-busy/40 bg-status-busy/10"
              : "border-status-crashed/40 bg-status-crashed/10",
          )}
        >
          <StatusGlyph
            state={
              view.kind === "restarting" || view.kind === "postponed" ? "restarting" : "crashed"
            }
            size="md"
          />
          <span className="min-w-0 flex-1">
            <b>{view.label}</b>
            {view.detail && <span className="text-muted-foreground"> · {view.detail}</span>}
          </span>
          {view.cancellable && (
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5"
              disabled={cancelRestart.isPending}
              onClick={() => cancelRestart.mutate(inst.name)}
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              Cancel restart
            </Button>
          )}
        </div>
      )}

      {legacyCrash && legacyExit && (
        <div
          role="status"
          className="mt-2.5 flex items-center gap-2.5 rounded-[4px] border border-status-crashed/40 bg-status-crashed/10 px-2.5 py-2 text-[12.5px]"
        >
          <StatusGlyph state="crashed" size="md" />
          <span>
            <b>Crashed {timeAgo(legacyExit.exit_time)}</b>
            <span className="text-muted-foreground"> · Exit code {legacyExit.exit_code}</span>
          </span>
        </div>
      )}

      {installed && updateAvailable && (
        <div
          role="status"
          className="mt-2.5 flex items-center gap-2.5 rounded-[4px] border border-status-update/40 bg-status-update/10 px-2.5 py-2 text-[12.5px]"
        >
          <StatusGlyph state="update" size="md" />
          <b className="flex-1">Update available</b>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              if (inst.name !== activeInstance) {
                setActive.mutate(inst.name, { onSuccess: () => onNavigate("updates") });
              } else {
                onNavigate("updates");
              }
            }}
          >
            Review update
          </Button>
        </div>
      )}
    </Card>
  );
}
