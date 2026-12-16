import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "../client";
import type { ServerStatus } from "../types";
import { useSettings } from "./useSettings";

export function useServerStatus() {
  const { data: settings } = useSettings();
  const activeInstance = settings?.active_instance;
  return useQuery<ServerStatus>({
    queryKey: ["server", "status", activeInstance],
    queryFn: () => api("/api/server/status"),
    refetchInterval: 1000,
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
    onSuccess: () => {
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
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["server", "status"] });
    },
    onError: (err) => {
      toast.error("Failed to stop server", {
        description: (err as Error).message,
      });
    },
  });
}
