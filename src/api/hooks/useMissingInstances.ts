import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/api/client";
import type { MissingInstances } from "@/api/types";

/** Servers the manager remembers whose folder is gone. Under ["instances"], so any instance change refreshes it. */
export function useMissingInstances() {
  return useQuery<MissingInstances>({
    queryKey: ["instances", "missing"],
    queryFn: () => api<MissingInstances>("/api/instances/missing"),
  });
}

/** Clear saved settings for missing servers. The backend never touches files. */
export function useForgetMissingInstances() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (names: string[]) =>
      api<MissingInstances>("/api/instances/missing/forget", {
        method: "POST",
        body: JSON.stringify({ names }),
      }),
    onSuccess: (data) => {
      qc.setQueryData(["instances", "missing"], data);
      qc.invalidateQueries({ queryKey: ["instances"] });
      qc.invalidateQueries({ queryKey: ["settings"] });
      toast.success("Removed from the manager's list");
    },
    onError: (err) => toast.error((err as Error).message),
  });
}
