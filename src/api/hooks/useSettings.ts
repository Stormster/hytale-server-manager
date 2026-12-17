import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { api } from "@/api/client";
import type { AppSettings } from "@/api/types";

export function useSettings() {
  return useQuery<AppSettings>({
    queryKey: ["settings"],
    queryFn: () => api<AppSettings>("/api/settings"),
  });
}

export function useUpdateSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      root_dir?: string;
      experimental_addon_license_key?: string;
      experimental_addon_feature_flags?: Record<string, boolean>;
      instance_name?: string;
      instance_server_settings?: Record<string, unknown>;
      game_port?: number;
      webserver_port?: number;
      close_to_tray?: boolean;
      desktop_notifications?: boolean;
    }) =>
      api<AppSettings>("/api/settings", {
        method: "PUT",
        body: JSON.stringify(body),
      }),
    onSuccess: (_data, variables) => {
      qc.invalidateQueries({ queryKey: ["settings"] });
      if (variables.root_dir !== undefined) {
        qc.invalidateQueries({ queryKey: ["instances"] });
      }
      if (
        variables.experimental_addon_feature_flags !== undefined ||
        variables.experimental_addon_license_key !== undefined
      ) {
        qc.invalidateQueries({ queryKey: ["info"] });
      }
      if (variables.instance_name) {
        qc.invalidateQueries({ queryKey: ["instances"] });
        qc.invalidateQueries({ queryKey: ["server-status"] });
      }
      toast.success("Settings saved");
    },
    onError: (err) => toast.error((err as Error).message),
  });
}

/** Whether a folder is inside a cloud-synced folder, checked before it is saved. Debounced. */
export function useRootCheck(path: string) {
  const trimmed = path.trim();
  const [debounced, setDebounced] = useState(trimmed);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(trimmed), 300);
    return () => clearTimeout(t);
  }, [trimmed]);
  return useQuery<{ cloud_sync: string | null }>({
    queryKey: ["settings", "check-root", debounced],
    queryFn: () => api(`/api/settings/check-root?path=${encodeURIComponent(debounced)}`),
    enabled: debounced !== "",
    staleTime: 60_000,
  });
}
