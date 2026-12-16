import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "sonner";
import { api, apiUpload, subscribeSSE } from "../client";
import type { Mod } from "../types";
import { useInstances } from "./useInstances";
import { useSettings } from "./useSettings";

interface ModsResponse {
  mods: Mod[];
}

export function useMods() {
  const { data: settings } = useSettings();
  const activeInstance = settings?.active_instance;
  const queryClient = useQueryClient();

  const query = useQuery<ModsResponse>({
    queryKey: ["mods", activeInstance],
    queryFn: () => api<ModsResponse>("/api/mods"),
    enabled: !!activeInstance,
    refetchInterval: 10000, // Fallback poll if watch disconnects
  });

  // Subscribe to mods folder file watcher for instant updates
  useEffect(() => {
    if (!activeInstance) return;
    const unsubscribe = subscribeSSE(
      "/api/mods/watch",
      {
        onEvent(event) {
          if (event === "mods_changed") {
            queryClient.invalidateQueries({ queryKey: ["mods"] });
          }
        },
        onError() {
          // Ignore – refetchInterval will pick up changes
        },
      },
      { method: "GET" },
    );
    return unsubscribe;
  }, [activeInstance, queryClient]);

  return query;
}

interface UploadModsResponse {
  ok: boolean;
  uploaded?: string[];
  errors?: string[] | null;
}

export function useUploadMods() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (files: File[]) => {
      const form = new FormData();
      for (const f of files) form.append("files", f);
      return apiUpload<UploadModsResponse>("/api/mods/upload", form);
    },
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ["mods"] });
      if (data.uploaded?.length) {
        toast.success(`Added ${data.uploaded.join(", ")}`);
      }
      if (data.errors?.length) {
        data.errors.forEach((e) => toast.error(e));
      }
    },
    onError: (err) => toast.error((err as Error).message),
  });
}

export function useToggleMod() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { path: string; enabled: boolean }) =>
      api<{ ok: boolean }>("/api/mods/toggle", {
        method: "PUT",
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["mods"] });
    },
  });
}

interface NitradoUpdateStatus {
  update_available: boolean;
  webserver: { installed: string | null; latest: string | null };
  query: { installed: string | null; latest: string | null };
}

export function useNitradoUpdateStatus() {
  const { data: settings } = useSettings();
  const activeInstance = settings?.active_instance;
  return useQuery<NitradoUpdateStatus>({
    queryKey: ["mods", "nitrado-update-status", activeInstance],
    queryFn: () => api<NitradoUpdateStatus>("/api/mods/nitrado-update-status"),
    enabled: !!activeInstance,
    staleTime: 60000, // 1 min – don't hammer GitHub
  });
}

export interface NitradoInstanceUpdateStatus extends NitradoUpdateStatus {
  installed: boolean;
}

export interface AllNitradoUpdateStatus {
  instances: Record<string, NitradoInstanceUpdateStatus>;
}

/** Per-instance Nitrado WebServer + Query update check (backend batches GitHub latest). */
export function useAllNitradoUpdateStatus() {
  const { data: instances } = useInstances();
  const hasInstalled = instances?.some((i) => i.installed) ?? false;
  return useQuery<AllNitradoUpdateStatus>({
    queryKey: ["mods", "nitrado-update-status-all"],
    queryFn: () => api<AllNitradoUpdateStatus>("/api/mods/nitrado-update-status-all"),
    enabled: hasInstalled,
    staleTime: 120000,
  });
}
