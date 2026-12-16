import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { boostStatusPolling } from "@/lib/statusPolling";
import { api } from "../client";

/** "Cancel restart": POST /api/server/auto-restart/cancel. The crash stays visible in /status. */
export function useCancelAutoRestart() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (instance: string) =>
      api<{ ok: boolean; cancelled: boolean }>("/api/server/auto-restart/cancel", {
        method: "POST",
        body: JSON.stringify({ instance }),
      }),
    onSuccess: () => {
      boostStatusPolling();
      qc.invalidateQueries({ queryKey: ["server", "status"] });
    },
    onError: (err) =>
      toast.error("Could not cancel the restart", { description: (err as Error).message }),
  });
}

/** Per-server auto-restart switch: PUT /api/server/auto-restart. Off also cancels a pending restart. */
export function useSetAutoRestart() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ instance, enabled }: { instance: string; enabled: boolean }) =>
      api<{ ok: boolean; instance: string; enabled: boolean }>("/api/server/auto-restart", {
        method: "PUT",
        body: JSON.stringify({ instance, enabled }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["server", "status"] });
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (err) =>
      toast.error("Could not change auto-restart", { description: (err as Error).message }),
  });
}
