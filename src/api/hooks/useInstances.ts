import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/api/client";
import type { Instance } from "@/api/types";
import { boostStatusPolling } from "@/lib/statusPolling";

export function useInstances() {
  return useQuery<Instance[]>({
    queryKey: ["instances"],
    queryFn: () => api<Instance[]>("/api/instances"),
  });
}

export function useSetActiveInstance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) =>
      api("/api/instances/active", {
        method: "PUT",
        body: JSON.stringify({ name }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["settings"] });
      qc.invalidateQueries({ queryKey: ["instances"] });
      // Refresh all instance-dependent data
      qc.invalidateQueries({ queryKey: ["server", "status"] });
      qc.invalidateQueries({ queryKey: ["updater", "local-status"] });
      qc.invalidateQueries({ queryKey: ["backups"] });
    },
  });
}

export function useCreateInstance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) =>
      api("/api/instances", {
        method: "POST",
        body: JSON.stringify({ name }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["instances"] });
      qc.invalidateQueries({ queryKey: ["settings"] });
      qc.invalidateQueries({ queryKey: ["server", "status"] });
      qc.invalidateQueries({ queryKey: ["updater", "local-status"] });
      toast.success("Instance created");
    },
    onError: (err) => toast.error((err as Error).message),
  });
}

export function useImportInstance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { name: string; source_path: string }) =>
      api("/api/instances/import", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["instances"] });
      qc.invalidateQueries({ queryKey: ["settings"] });
      qc.invalidateQueries({ queryKey: ["server", "status"] });
      qc.invalidateQueries({ queryKey: ["updater", "local-status"] });
      toast.success("Instance imported");
    },
    onError: (err) => toast.error((err as Error).message),
  });
}

export function useRenameInstance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ name, newName }: { name: string; newName: string }) =>
      api(`/api/instances/${encodeURIComponent(name)}/rename`, {
        method: "PUT",
        body: JSON.stringify({ new_name: newName }),
      }),
    onSuccess: () => {
      boostStatusPolling();
      qc.invalidateQueries({ queryKey: ["instances"] });
      qc.invalidateQueries({ queryKey: ["settings"] });
      qc.invalidateQueries({ queryKey: ["server", "status"] });
      qc.invalidateQueries({ queryKey: ["updater", "local-status"] });
      qc.invalidateQueries({ queryKey: ["backups"] });
      toast.success("Instance renamed");
    },
    onError: (err) => toast.error((err as Error).message),
  });
}

export function useReorderInstances() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (names: string[]) =>
      api("/api/instances/reorder", {
        method: "PUT",
        body: JSON.stringify({ names }),
      }),
    onMutate: async (names) => {
      await qc.cancelQueries({ queryKey: ["instances"] });
      const prev = qc.getQueryData<Instance[]>(["instances"]);
      if (prev) {
        const byName = new Map(prev.map((i) => [i.name, i]));
        const reordered = names.map((n) => byName.get(n)).filter(Boolean) as Instance[];
        if (reordered.length === prev.length) {
          qc.setQueryData(["instances"], reordered);
        }
      }
      return { prev };
    },
    onSuccess: () => toast.success("Order saved"),
    onError: (err, _names, ctx) => {
      if (ctx?.prev) qc.setQueryData(["instances"], ctx.prev);
      toast.error((err as Error).message);
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["instances"] });
    },
  });
}

export function useDeleteInstance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ name, deleteFiles }: { name: string; deleteFiles: boolean }) =>
      api(`/api/instances/${encodeURIComponent(name)}?delete_files=${deleteFiles}`, {
        method: "DELETE",
      }),
    onSuccess: () => {
      boostStatusPolling();
      qc.invalidateQueries({ queryKey: ["instances"] });
      qc.invalidateQueries({ queryKey: ["settings"] });
      qc.invalidateQueries({ queryKey: ["server", "status"] });
      qc.invalidateQueries({ queryKey: ["updater", "local-status"] });
      qc.invalidateQueries({ queryKey: ["backups"] });
    },
  });
}
