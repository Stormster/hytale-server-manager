import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
