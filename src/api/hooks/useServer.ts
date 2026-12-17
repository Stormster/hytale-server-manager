import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "sonner";
import { instanceStatusFromServerStatus } from "@/lib/instanceStatus";
import {
  clearStartPending,
  getStartPending,
  getStartPendingSince,
  pendingStartNames,
  setStartPending,
} from "@/lib/pendingStart";
import { boostStatusPolling, statusPollInterval } from "@/lib/statusPolling";
import { api } from "../client";
import type { ServerStatus } from "../types";
import { useSettings } from "./useSettings";

/**
 * Shared status poll (one request per tick however many components use it).
 * Adaptive: 1 s while a server is starting, stopping, restarting or updating, 3 s while one
 * runs, 5 s when idle; paused while the window is hidden. See src/lib/statusPolling.ts.
 */
export function useServerStatus() {
  const { data: settings } = useSettings();
  const activeInstance = settings?.active_instance;
  const query = useQuery<ServerStatus>({
    queryKey: ["server", "status", activeInstance],
    queryFn: () => api("/api/server/status"),
    refetchInterval: (query) => statusPollInterval(query.state.data),
    // Interval ticks are skipped while the window is hidden; catch up as soon as it is shown.
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    enabled: true, // Always fetch for running_instances on dashboard
  });
  // A requested start is over once the status shows the instance doing anything, or
  // once it has exited since (a start that dies at once may never be listed as running).
  const data = query.data;
  useEffect(() => {
    if (!data) return;
    for (const name of pendingStartNames()) {
      if (getStartPending(name) !== "accepted") continue;
      const exitedAt = Date.parse(data.last_exits?.[name]?.exit_time ?? "");
      const exitedSince = exitedAt >= (getStartPendingSince(name) ?? Number.POSITIVE_INFINITY);
      // A crashed reading can be the previous run's; only a new exit ends the wait then.
      const state = instanceStatusFromServerStatus(data, name).state;
      if (exitedSince || (state !== "stopped" && state !== "crashed")) {
        clearStartPending(name);
      }
    }
  }, [data]);
  return query;
}

export function useStartServer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (instance?: string) =>
      api<{ ok: boolean }>("/api/server/start", {
        method: "POST",
        body: instance ? JSON.stringify({ instance }) : undefined,
      }),
    onMutate: (instance) => {
      // Show "Starting" now, not when the status poll sees the process: the request
      // itself can take a while. Entry points that run first (switching the active
      // instance) mark it earlier; this keeps the rest honest.
      if (instance) setStartPending(instance, "requested");
      boostStatusPolling();
    },
    onSuccess: (_data, instance) => {
      // Poll fast from now, and fetch right away so the UI doesn't lag the action.
      if (instance) setStartPending(instance, "accepted");
      boostStatusPolling();
      qc.invalidateQueries({ queryKey: ["server", "status"] });
    },
    onError: (err, instance) => {
      if (instance) clearStartPending(instance);
      toast.error("Failed to start server", {
        description: (err as Error).message,
      });
    },
  });
}

export function useStopServer() {
  const qc = useQueryClient();
  return useMutation({
    // wait: false — the backend gives the server time to save its world (up to
    // its stop timeout) in the background; status shows `stopping` until it exits.
    mutationFn: (instance?: string) =>
      api<{ ok: boolean }>("/api/server/stop", {
        method: "POST",
        body: JSON.stringify(instance ? { instance, wait: false } : { wait: false }),
      }),
    onMutate: () => boostStatusPolling(),
    onSuccess: () => {
      boostStatusPolling();
      qc.invalidateQueries({ queryKey: ["server", "status"] });
    },
    onError: (err) => {
      toast.error("Failed to stop server", {
        description: (err as Error).message,
      });
    },
  });
}
