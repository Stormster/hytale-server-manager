import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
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
  return useQuery<ServerStatus>({
    queryKey: ["server", "status", activeInstance],
    queryFn: () => api("/api/server/status"),
    refetchInterval: (query) => statusPollInterval(query.state.data),
    // Interval ticks are skipped while the window is hidden; catch up as soon as it is shown.
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    enabled: true, // Always fetch for running_instances on dashboard
  });
}

export function useStartServer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (instance?: string) =>
      api<{ ok: boolean }>("/api/server/start", {
        method: "POST",
        body: instance ? JSON.stringify({ instance }) : undefined,
      }),
    onMutate: () => boostStatusPolling(),
    onSuccess: () => {
      // Poll fast from now, and fetch right away so the UI doesn't lag the action.
      boostStatusPolling();
      qc.invalidateQueries({ queryKey: ["server", "status"] });
    },
    onError: (err) => {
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
