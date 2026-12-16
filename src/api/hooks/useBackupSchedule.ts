import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "../client";
import type { BackupScheduleList, BackupScheduleStatus, BackupScheduleUpdate } from "../types";

/** The scheduler ticks every 30 s; the countdowns on screen tick locally in between. */
export const BACKUP_SCHEDULE_REFETCH_MS = 15_000;

/** Every instance's schedule status in one request (dashboard cards, update dialogs). */
export function useBackupScheduleList(enabled = true) {
  return useQuery<BackupScheduleList>({
    queryKey: ["backup-schedule", "list"],
    queryFn: () => api("/api/backup-schedule"),
    enabled,
    refetchInterval: BACKUP_SCHEDULE_REFETCH_MS,
  });
}

export function useBackupSchedule(instance: string | undefined) {
  return useQuery<BackupScheduleStatus>({
    queryKey: ["backup-schedule", "instance", instance],
    queryFn: () => api(`/api/backup-schedule/${encodeURIComponent(instance ?? "")}`),
    enabled: !!instance,
    refetchInterval: BACKUP_SCHEDULE_REFETCH_MS,
  });
}

/** Save settings. Errors (400 with a range message) are left to the caller to show inline. */
export function useUpdateBackupSchedule(instance: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: BackupScheduleUpdate) =>
      api<BackupScheduleStatus>(`/api/backup-schedule/${encodeURIComponent(instance)}`, {
        method: "PUT",
        body: JSON.stringify(body),
      }),
    onSuccess: (status) => {
      qc.setQueryData(["backup-schedule", "instance", instance], status);
      qc.invalidateQueries({ queryKey: ["backup-schedule"] });
    },
  });
}

/** "Back up now": 202 queued, or 409 when a backup is already running. */
export function useRunScheduledBackup(instance: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api<{ ok: boolean; queued: boolean }>(
        `/api/backup-schedule/${encodeURIComponent(instance)}/run`,
        { method: "POST" },
      ),
    onSuccess: () => {
      toast.success("Backup queued");
      qc.invalidateQueries({ queryKey: ["backup-schedule"] });
      // The backup shows up in the lists once the scheduler has run it.
      window.setTimeout(() => qc.invalidateQueries({ queryKey: ["backups"] }), 5000);
    },
    onError: (err) => toast.error((err as Error).message),
  });
}
