import { AlertTriangle, Copy, Cpu, HardDrive, Loader2, Play, Square, Users } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { subscribeSSE } from "@/api/client";
import { usePublicIp } from "@/api/hooks/useInfo";
import { useAllNitradoUpdateStatus } from "@/api/hooks/useMods";
import { useServerStatus, useStartServer, useStopServer } from "@/api/hooks/useServer";
import { useSettings } from "@/api/hooks/useSettings";
import type { ViewName } from "@/components/AppSidebar";
import { ServerListPane } from "@/components/console/ServerListPane";
import { ServerAuthModal } from "@/components/ServerAuthModal";
import { ServerConsole } from "@/components/ServerConsole";
import { StatusIndicator } from "@/components/StatusIndicator";
import { Button } from "@/components/ui/button";
import { AuthLineTracker } from "@/lib/authOutput";
import { ConsoleStore } from "@/lib/consoleBuffer";
import { instanceStatusFromServerStatus, withPendingStart } from "@/lib/instanceStatus";
import { clearStartPending, usePendingStart } from "@/lib/pendingStart";
import { formatUptime } from "@/lib/timeAgo";
import { useMediaQuery } from "@/lib/useMediaQuery";

/**
 * Right pane (charts, favorites, history) shows from this window width up. Below it the log would
 * drop under about 550 px next to the server list and the 288 px pane.
 */
const WIDE_QUERY = "(min-width: 1280px)";
/** Left pane (server list) shows from this window width up. */
const MEDIUM_QUERY = "(min-width: 960px)";

export interface ServerViewProps {
  onNavigate?: (view: ViewName) => void;
  onNavigateToCustomCommands?: () => void;
  /** Asked before the server list switches instance; false keeps the current one. */
  onBeforeInstanceChange?: () => boolean;
}

export function ServerView({
  onNavigate,
  onNavigateToCustomCommands,
  onBeforeInstanceChange,
}: ServerViewProps = {}) {
  const { data: settings } = useSettings();
  const { data: status } = useServerStatus();
  const startServer = useStartServer();
  const stopServer = useStopServer();

  const activeInstance = settings?.active_instance ?? "";
  const runningInstance = status?.running_instance ?? null;
  const runningInstances = status?.running_instances ?? [];
  const viewingRunningInstance = !!activeInstance && activeInstance === runningInstance;
  const isActiveInstanceRunning =
    !!activeInstance && runningInstances.some((r) => r.name === activeInstance);

  // The console lives in a store, not React state: lines arrive in bursts and only the
  // log pane subscribes, so this view does not re-render per line.
  const storeRef = useRef<ConsoleStore | null>(null);
  if (storeRef.current === null) storeRef.current = new ConsoleStore();
  const store = storeRef.current;
  const trackerRef = useRef(new AuthLineTracker());
  const [authFlags, setAuthFlags] = useState({ needed: false, loaded: false });
  const [authLines, setAuthLines] = useState<string[]>([]);
  const [connected, setConnected] = useState(false);
  const connectedRef = useRef(false);
  connectedRef.current = connected;
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const authShownRef = useRef(false);
  const authPendingRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<(() => void) | null>(null);
  const exitedRef = useRef(false);
  // Bumped on every (dis)connect so events of a stream we already left are ignored.
  const connIdRef = useRef(0);
  const wide = useMediaQuery(WIDE_QUERY);
  const medium = useMediaQuery(MEDIUM_QUERY);

  const addLine = useCallback(
    (line: string) => {
      store.push(line);
      const tracker = trackerRef.current;
      if (tracker.feed([line])) {
        setAuthLines(tracker.relevant);
        setAuthFlags((prev) =>
          prev.needed === tracker.needed && prev.loaded === tracker.loaded
            ? prev
            : { needed: tracker.needed, loaded: tracker.loaded },
        );
      }
    },
    [store],
  );

  const resetConsole = useCallback(() => {
    store.clear();
    trackerRef.current.reset();
    setAuthLines([]);
    setAuthFlags((prev) => (prev.needed || prev.loaded ? { needed: false, loaded: false } : prev));
  }, [store]);
  const startPhase = usePendingStart(activeInstance);
  const running = status?.running ?? false;
  const installed = status?.installed ?? false;
  const { data: publicIpData } = usePublicIp(installed);
  const { data: nitradoAll } = useAllNitradoUpdateStatus();
  const nitradoForActive = activeInstance ? nitradoAll?.instances?.[activeInstance] : undefined;
  const nitradoPluginUpdatePending =
    !!nitradoForActive?.installed && nitradoForActive.update_available === true;

  const displayRunInfo = running
    ? runningInstances.find(
        (r) => r.name === (viewingRunningInstance ? activeInstance : runningInstance),
      )
    : null;

  // Detect "No server tokens configured" - only show modal if credentials aren't already loaded.
  // Server may output "No server tokens" briefly during boot before loading encrypted store.
  useEffect(() => {
    if (!running || authShownRef.current || !authFlags.needed) return;
    if (authFlags.loaded) {
      // Credentials loaded - cancel any pending modal
      if (authPendingRef.current) {
        clearTimeout(authPendingRef.current);
        authPendingRef.current = null;
      }
      return;
    }

    // Delay 2.5s before showing - give server time to load credentials from disk
    if (authPendingRef.current) return;
    authPendingRef.current = setTimeout(() => {
      authPendingRef.current = null;
      if (trackerRef.current.loaded) return;
      authShownRef.current = true;
      setAuthModalOpen(true);
    }, 2500);
    return () => {
      if (authPendingRef.current) {
        clearTimeout(authPendingRef.current);
        authPendingRef.current = null;
      }
    };
  }, [running, authFlags]);

  useEffect(() => {
    if (!running) {
      // The next run's output starts a fresh login check.
      trackerRef.current.reset();
      setAuthLines([]);
      setAuthFlags((prev) =>
        prev.needed || prev.loaded ? { needed: false, loaded: false } : prev,
      );
      authShownRef.current = false;
      exitedRef.current = false;
      if (authPendingRef.current) {
        clearTimeout(authPendingRef.current);
        authPendingRef.current = null;
      }
    }
  }, [running]);

  // Connect to the console SSE stream when server is running
  const connectConsole = useCallback(
    (instance: string) => {
      if (abortRef.current) abortRef.current();
      const connId = ++connIdRef.current;

      setConnected(true);
      const consoleUrl = `/api/server/console?instance=${encodeURIComponent(instance)}`;
      abortRef.current = subscribeSSE(consoleUrl, {
        onEvent(event, data) {
          if (connId !== connIdRef.current) return;
          const d = data as Record<string, unknown>;
          if (event === "output") {
            addLine(d.line as string);
          } else if (event === "done") {
            if (exitedRef.current) return;
            exitedRef.current = true;
            // A start that died at once: nothing is starting any more.
            clearStartPending(instance);
            addLine(`[Manager] Server exited (code ${d.code}).`);
            setConnected(false);
          }
        },
        onError() {
          if (connId === connIdRef.current) setConnected(false);
        },
        onDone() {
          if (connId === connIdRef.current) setConnected(false);
        },
      });
    },
    [addLine],
  );

  const doConnect = useCallback(() => {
    if (activeInstance) connectConsole(activeInstance);
  }, [activeInstance, connectConsole]);

  // When switching instances: disconnect and clear console
  useEffect(() => {
    if (abortRef.current) abortRef.current();
    connIdRef.current++;
    resetConsole();
    setConnected(false);
    exitedRef.current = false;
  }, [activeInstance, resetConsole]);

  // Auto-connect when the active instance is running (any of the running instances)
  useEffect(() => {
    if (isActiveInstanceRunning && running && !connected && !exitedRef.current && activeInstance) {
      doConnect();
    }
  }, [isActiveInstanceRunning, running, connected, activeInstance, doConnect]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      connIdRef.current++;
      store.dispose();
      if (abortRef.current) abortRef.current();
    };
  }, [store]);

  // The backend accepted a start: its console is fresh, so attach now rather than
  // waiting for the status poll to list the process (also after a start from the Dashboard).
  useEffect(() => {
    if (startPhase !== "accepted" || !activeInstance || connectedRef.current) return;
    exitedRef.current = false;
    connectConsole(activeInstance);
  }, [startPhase, activeInstance, connectConsole]);

  const handleStart = () => {
    resetConsole();
    exitedRef.current = false;
    startServer.mutate(activeInstance || undefined);
  };

  const handleStop = () => {
    addLine("[Manager] Stopping server...");
    // Stop the instance we're viewing, or the running one if viewing a different instance
    const toStop = viewingRunningInstance ? activeInstance : runningInstance;
    stopServer.mutate(toStop ?? undefined);
  };

  const gamePort = displayRunInfo?.game_port ?? status?.running_instances?.[0]?.game_port ?? 5520;
  const copyIp = async () => {
    const ip = publicIpData?.ip;
    if (!ip) return;
    const text = `${ip}:${gamePort}`;
    try {
      await navigator.clipboard.writeText(text);
      toast.success("IP copied to clipboard");
    } catch {
      // Fallback for non-HTTPS
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      toast.success("IP copied to clipboard");
    }
  };

  const activeStatus = withPendingStart(
    instanceStatusFromServerStatus(status, activeInstance),
    startPhase !== undefined,
  );
  const starting = activeStatus.state === "starting";
  const instanceLabel = activeInstance || "No instance";
  const uptime = displayRunInfo?.uptime_seconds ?? status?.uptime_seconds ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-6 pt-5 pb-3">
        <h2 className="flex items-baseline gap-2 text-xl font-bold">
          Console
          <span className="max-w-[16rem] truncate text-base font-semibold text-muted-foreground">
            {instanceLabel}
          </span>
        </h2>
        <StatusIndicator
          state={activeStatus.state}
          countdownSeconds={activeStatus.countdownSeconds}
          size="md"
        />
        <span className="text-sm text-muted-foreground">
          {gamePort ? `Port ${gamePort}` : null}
          {running && uptime !== null ? ` · up ${formatUptime(uptime)}` : null}
        </span>
        {/* Without the side pane, the live numbers sit in the header (no row of their own). */}
        {installed && !wide && (
          <div className="flex items-center gap-x-3 rounded-md border bg-card/60 px-2.5 py-1 text-sm">
            <span className="flex items-center gap-1" title="RAM">
              <HardDrive className="h-4 w-4" />
              {displayRunInfo?.ram_mb ?? status?.ram_mb ?? 0} MB
            </span>
            <span className="flex items-center gap-1" title="CPU">
              <Cpu className="h-4 w-4" />
              {displayRunInfo?.cpu_percent ?? status?.cpu_percent ?? 0}%
            </span>
            <span className="flex items-center gap-1" title="Players">
              <Users className="h-4 w-4" />
              {status?.players ?? 0}
            </span>
          </div>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {installed && (
            <Button
              size="sm"
              variant="outline"
              onClick={copyIp}
              disabled={!publicIpData?.ip}
              title="Copy public IP and port"
            >
              <Copy className="h-3.5 w-3.5" />
              Copy IP
            </Button>
          )}
          <Button
            size="sm"
            onClick={handleStart}
            disabled={
              isActiveInstanceRunning || starting || !installed || !!status?.update_in_progress
            }
            title={
              status?.update_in_progress
                ? "Update in progress – cannot start"
                : nitradoPluginUpdatePending
                  ? "Plugin updates are available — update from Mods after stopping"
                  : undefined
            }
          >
            {starting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Play className="h-3.5 w-3.5" />
            )}
            {starting ? "Starting…" : "Start"}
          </Button>
          <Button
            size="sm"
            variant="destructive"
            onClick={handleStop}
            disabled={!running || displayRunInfo?.stopping === true}
          >
            <Square className="h-3.5 w-3.5" />
            {displayRunInfo?.stopping
              ? `Stopping… saving world (${Math.round(displayRunInfo.stop_elapsed_seconds ?? 0)} s)`
              : "Stop"}
          </Button>
        </div>
      </div>

      {installed && nitradoPluginUpdatePending && (
        <div className="mx-6 mb-3 rounded-lg border border-status-busy/50 bg-status-busy/10 px-4 py-3 text-sm">
          <div className="flex flex-wrap items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-busy" />
            <div className="min-w-0 flex-1 space-y-2">
              <p className="font-medium text-foreground">
                Nitrado WebServer / Query plugin update available
              </p>
              <p className="text-muted-foreground">
                Stop the server, then update from{" "}
                <button
                  type="button"
                  className="font-medium text-foreground underline decoration-status-busy/80 underline-offset-2 hover:text-status-busy"
                  onClick={() => onNavigate?.("mods")}
                >
                  Mods
                </button>{" "}
                or see all pending items on{" "}
                <button
                  type="button"
                  className="font-medium text-foreground underline decoration-status-busy/80 underline-offset-2 hover:text-status-busy"
                  onClick={() => onNavigate?.("updates")}
                >
                  Updates
                </button>
                . Using older plugin versions can cause missing remote features and inaccurate
                player counts.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Servers | log | charts and commands */}
      <div className="flex min-h-0 flex-1 border-t">
        {medium && <ServerListPane onBeforeInstanceChange={onBeforeInstanceChange} />}
        <ServerConsole
          store={store}
          instance={activeInstance}
          running={viewingRunningInstance && running}
          starting={starting}
          showSidePane={wide}
          onAddCustomCommands={onNavigateToCustomCommands}
        />
      </div>

      <ServerAuthModal
        open={authModalOpen}
        onOpenChange={setAuthModalOpen}
        lines={authLines}
        running={running}
      />
    </div>
  );
}
