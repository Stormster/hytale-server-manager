import {
  ChevronDown,
  ChevronUp,
  FolderOpen,
  Info,
  Pencil,
  RotateCcw,
  Save,
  Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "@/api/client";
import {
  useBackups,
  useCreateBackup,
  useDeleteBackup,
  useHytaleWorldBackups,
  useRenameBackup,
  useRestoreBackup,
  useRestoreWorldSnapshot,
} from "@/api/hooks/useBackups";
import { useServerStatus } from "@/api/hooks/useServer";
import { useSettings } from "@/api/hooks/useSettings";
import type { Backup, HytaleWorldBackup } from "@/api/types";
import type { ViewName } from "@/components/AppSidebar";
import { SchedulePanel } from "@/components/backup/SchedulePanel";
import { formatSize, SnapshotSizeCell } from "@/components/backup/SnapshotSizeCell";
import { TriggerTag } from "@/components/backup/TriggerTag";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

interface BackupViewProps {
  onNavigate?: (view: ViewName) => void;
}

function isHytaleBackupEnabled(
  settings: { instance_server_settings?: Record<string, { startup_args?: string[] }> } | undefined,
  activeInstance: string,
): boolean {
  const all = settings?.instance_server_settings ?? {};
  const hasExplicitSettings = Boolean(activeInstance && activeInstance in all);
  const args = all[activeInstance]?.startup_args ?? [];
  // Only default to enabled when instance has never been configured
  if (!hasExplicitSettings && args.length === 0) return true;
  const hasBackup = args.includes("--backup");
  const backupDirIdx = args.indexOf("--backup-dir");
  const hasBackupDir =
    backupDirIdx >= 0 && backupDirIdx + 1 < args.length && args[backupDirIdx + 1]?.trim() !== "";
  return hasBackup && hasBackupDir;
}

export function BackupView({ onNavigate }: BackupViewProps) {
  const { data: settings, refetch: refetchSettings } = useSettings();
  const activeInstance = settings?.active_instance ?? "";
  const hytaleBackupEnabled = isHytaleBackupEnabled(settings, activeInstance);

  // Refetch settings on mount so we have latest backup config after returning from Configuration
  useEffect(() => {
    refetchSettings();
  }, [refetchSettings]);
  const { data: backups, isLoading } = useBackups();
  const { data: worldSnapshots, isLoading: worldLoading } = useHytaleWorldBackups();
  const createBackup = useCreateBackup();
  const restoreBackup = useRestoreBackup();
  const restoreWorldSnapshot = useRestoreWorldSnapshot();
  const renameBackup = useRenameBackup();
  const deleteBackup = useDeleteBackup();
  const { data: serverStatus } = useServerStatus();
  const isServerRunning = Boolean(
    activeInstance && serverStatus?.running_instances?.some((r) => r.name === activeInstance),
  );

  const [showExplainer, setShowExplainer] = useState(false);
  const [worldRestoreDialog, setWorldRestoreDialog] = useState<HytaleWorldBackup | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<{
    type: "restore" | "delete";
    backup: Backup;
  } | null>(null);
  const [renameDialog, setRenameDialog] = useState<{ backup: Backup; value: string } | null>(null);

  const handleConfirm = () => {
    if (!confirmDialog) return;
    const { type, backup } = confirmDialog;
    if (type === "restore") {
      if (isServerRunning) return;
      restoreBackup.mutate(backup.folder_name);
    } else {
      deleteBackup.mutate(backup.folder_name);
    }
    setConfirmDialog(null);
  };

  const formatDate = (iso: string | null) => {
    if (!iso) return "Unknown";
    try {
      return new Date(iso).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
    } catch {
      return iso;
    }
  };

  const handleOpenWorldSnapshotsFolder = async () => {
    try {
      const { path } = await api<{ path: string }>("/api/backups/world-snapshots-folder");
      const { openPathInExplorer } = await import("@/lib/openPath");
      await openPathInExplorer(path);
    } catch {
      // ignore
    }
  };

  const worldCount = worldSnapshots?.length ?? 0;
  const serverCount = backups?.length ?? 0;
  const iconBtn = "h-8 w-8 text-muted-foreground hover:text-foreground";
  const th =
    "px-3 py-2 text-left text-[10.5px] font-extrabold uppercase tracking-[0.08em] text-faint";
  const td = "border-t border-border px-3 py-1.5 align-middle";

  const emptyRow = (children: React.ReactNode) => (
    <div className="px-4 py-8 text-center">{children}</div>
  );

  return (
    <div className="flex h-full flex-col">
      <div className="flex-1 overflow-y-auto">
        <div className="page-wrap space-y-4 px-6 py-5">
          {/* Header */}
          <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
            <h2 className="text-[22px] font-extrabold tracking-tight">Backups</h2>
            <span className="mb-0.5 text-sm text-muted-foreground tabular-nums">
              {activeInstance || "No instance"} · {worldCount + serverCount} snapshots
            </span>
            <div className="ml-auto flex items-center gap-2">
              <Button variant="outline" onClick={handleOpenWorldSnapshotsFolder}>
                <FolderOpen />
                Open folder
              </Button>
              <Button
                onClick={() => createBackup.mutate(undefined)}
                disabled={createBackup.isPending}
              >
                <Save />
                {createBackup.isPending ? "Creating..." : "Backup now"}
              </Button>
            </div>
          </div>

          <div>
            <Button
              size="sm"
              variant="ghost"
              className="h-auto gap-1.5 px-0 py-1 text-muted-foreground hover:bg-transparent hover:text-foreground"
              onClick={() => setShowExplainer((v) => !v)}
            >
              {showExplainer ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
              Why are there two types of backups?
            </Button>
          </div>

          {showExplainer && (
            <Card className="border-muted/50 bg-muted/20">
              <CardContent className="flex gap-4 py-4">
                <Info className="h-5 w-5 shrink-0 text-muted-foreground mt-0.5" />
                <div className="min-w-0 space-y-2 text-sm">
                  <p className="font-medium text-foreground">Why are there two types of backups?</p>
                  <p className="text-muted-foreground leading-relaxed">
                    Two types of backups protect your server:
                  </p>
                  <ul className="space-y-1.5 text-muted-foreground">
                    <li className="flex items-start gap-2">
                      <span>
                        <strong className="text-foreground">Server snapshots</strong> — Full
                        instance backups (Server folder, Assets.zip, config). Use &quot;Backup
                        now&quot;, or they are created by the backup schedule and before updates.
                        Stored in <code className="text-xs">instance/backups/</code>.
                      </span>
                    </li>
                    <li className="flex items-start gap-2">
                      <span>
                        <strong className="text-foreground">World snapshots</strong> — Hytale
                        universe backups from <code className="text-xs">--backup</code> and{" "}
                        <code className="text-xs">/backup</code>. Stored in{" "}
                        <code className="text-xs">Server/backups/</code>. Requires{" "}
                        <code className="text-xs">--backup-dir</code> in Configuration. Restore by
                        extracting the .zip and replacing{" "}
                        <code className="text-xs">Server/universe/</code> (stop server first).
                      </span>
                    </li>
                  </ul>
                </div>
              </CardContent>
            </Card>
          )}

          <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
            <div className="overflow-hidden rounded-md border border-border bg-card">
              <Tabs defaultValue="world">
                <TabsList className="h-auto w-full justify-start gap-0.5 rounded-none border-0 border-b border-border bg-transparent px-2.5 pt-2">
                  <TabsTrigger
                    value="world"
                    className="-mb-px rounded-none border-b-2 border-transparent px-3 py-1.5 data-[state=active]:border-foreground data-[state=active]:bg-transparent"
                  >
                    World snapshots
                    <small className="ml-1.5 font-normal text-faint tabular-nums">
                      {worldCount}
                    </small>
                  </TabsTrigger>
                  <TabsTrigger
                    value="server"
                    className="-mb-px rounded-none border-b-2 border-transparent px-3 py-1.5 data-[state=active]:border-foreground data-[state=active]:bg-transparent"
                  >
                    Server snapshots
                    <small className="ml-1.5 font-normal text-faint tabular-nums">
                      {serverCount}
                    </small>
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="world" className="mt-0">
                  {worldLoading ? (
                    emptyRow(<p className="text-xs text-muted-foreground">Loading...</p>)
                  ) : worldSnapshots && worldSnapshots.length > 0 ? (
                    <table className="w-full border-collapse text-[13px]">
                      <thead>
                        <tr>
                          <th className={th}>Created</th>
                          <th className={th}>Trigger</th>
                          <th className={th}>File</th>
                          <th className={`${th} text-right`}>Size</th>
                          <th className={th}>
                            <span className="sr-only">Actions</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {worldSnapshots.map((s) => (
                          <tr key={s.path} className="hover:bg-accent/40">
                            <td className={`${td} font-bold tabular-nums`}>
                              {s.created ? formatDate(s.created) : "—"}
                            </td>
                            <td className={td}>
                              <TriggerTag trigger={s.archived ? "archived" : "world"} />
                            </td>
                            <td className={`${td} font-mono text-[11.5px] text-faint`}>
                              {s.filename}
                            </td>
                            <td className={`${td} text-right tabular-nums`}>
                              {formatSize(s.size_bytes)}
                            </td>
                            <td className={`${td} whitespace-nowrap text-right`}>
                              <Button
                                size="icon"
                                variant="ghost"
                                className={iconBtn}
                                disabled={isServerRunning || restoreWorldSnapshot.isPending}
                                onClick={() => setWorldRestoreDialog(s)}
                                title={
                                  isServerRunning ? "Stop the server before restoring" : "Restore"
                                }
                                aria-label={`Restore ${s.filename}`}
                              >
                                <RotateCcw />
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    emptyRow(
                      <>
                        <p className="text-sm font-medium text-foreground">No world snapshots</p>
                        <p className="mt-1 text-sm text-muted-foreground">
                          {hytaleBackupEnabled ? (
                            <>
                              Snapshots are created automatically (every 30 min by default) or use{" "}
                              <code className="rounded bg-muted px-1 font-mono text-xs">
                                /backup
                              </code>{" "}
                              in the console.
                            </>
                          ) : (
                            <>
                              Enable in{" "}
                              <button
                                type="button"
                                onClick={() => {
                                  onNavigate?.("config");
                                  setTimeout(
                                    () =>
                                      document
                                        .getElementById("backup-settings")
                                        ?.scrollIntoView({ behavior: "smooth", block: "start" }),
                                    400,
                                  );
                                }}
                                className="font-medium text-status-update hover:underline"
                              >
                                Configuration
                              </button>{" "}
                              and set{" "}
                              <code className="rounded bg-muted px-1 font-mono text-xs">
                                --backup-dir
                              </code>
                              .
                            </>
                          )}
                        </p>
                      </>,
                    )
                  )}
                </TabsContent>

                <TabsContent value="server" className="mt-0">
                  {isLoading ? (
                    emptyRow(<p className="text-xs text-muted-foreground">Loading...</p>)
                  ) : !backups || backups.length === 0 ? (
                    emptyRow(
                      <>
                        <p className="text-sm font-medium text-foreground">No server snapshots</p>
                        <p className="mt-1 text-sm text-muted-foreground">
                          Create one to get started using the Backup now button above.
                        </p>
                      </>,
                    )
                  ) : (
                    <table className="w-full border-collapse text-[13px]">
                      <thead>
                        <tr>
                          <th className={th}>Created</th>
                          <th className={th}>Trigger</th>
                          <th className={th}>File</th>
                          <th className={`${th} text-right`}>Size</th>
                          <th className={th}>
                            <span className="sr-only">Actions</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {backups.map((backup) => (
                          <tr key={backup.folder_name} className="hover:bg-accent/40">
                            <td className={`${td} font-bold tabular-nums`}>
                              {formatDate(backup.created)}
                            </td>
                            <td className={td}>
                              <TriggerTag trigger={backup.backup_type} />
                            </td>
                            <td className={td}>
                              <div className="font-semibold">{backup.display_title}</div>
                              <div className="font-mono text-[11.5px] text-faint">
                                {backup.display_detail || backup.folder_name}
                              </div>
                            </td>
                            <SnapshotSizeCell
                              sizeBytes={backup.size_bytes}
                              className={`${td} text-right text-faint`}
                            />
                            <td className={`${td} whitespace-nowrap text-right`}>
                              <Button
                                size="icon"
                                variant="ghost"
                                className={iconBtn}
                                disabled={isServerRunning || restoreBackup.isPending}
                                onClick={() => setConfirmDialog({ type: "restore", backup })}
                                title={
                                  isServerRunning ? "Stop the server before restoring" : "Restore"
                                }
                                aria-label={`Restore ${backup.display_title}`}
                              >
                                <RotateCcw />
                              </Button>
                              <Button
                                size="icon"
                                variant="ghost"
                                className={iconBtn}
                                onClick={() =>
                                  setRenameDialog({ backup, value: backup.display_title })
                                }
                                title="Rename"
                                aria-label={`Rename ${backup.display_title}`}
                              >
                                <Pencil />
                              </Button>
                              <Button
                                size="icon"
                                variant="ghost"
                                className={`${iconBtn} hover:text-status-crashed`}
                                onClick={() => setConfirmDialog({ type: "delete", backup })}
                                title="Delete"
                                aria-label={`Delete ${backup.display_title}`}
                              >
                                <Trash2 />
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </TabsContent>
              </Tabs>
            </div>

            <SchedulePanel instance={activeInstance} />
          </div>

          {/* Rename dialog */}
          <Dialog open={!!renameDialog} onOpenChange={(open) => !open && setRenameDialog(null)}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Rename Backup</DialogTitle>
                <DialogDescription>Enter a new label for this backup.</DialogDescription>
              </DialogHeader>
              <div className="flex flex-col gap-4 py-4">
                <input
                  type="text"
                  value={renameDialog?.value ?? ""}
                  onChange={(e) =>
                    setRenameDialog((p) => (p ? { ...p, value: e.target.value } : null))
                  }
                  className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs"
                  placeholder="Backup label"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      const d = renameDialog;
                      if (d?.value.trim()) {
                        renameBackup.mutate(
                          { folderName: d.backup.folder_name, label: d.value.trim() },
                          { onSuccess: () => setRenameDialog(null) },
                        );
                      }
                    }
                  }}
                />
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setRenameDialog(null)}>
                  Cancel
                </Button>
                <Button
                  onClick={() => {
                    const d = renameDialog;
                    if (d?.value.trim()) {
                      renameBackup.mutate(
                        { folderName: d.backup.folder_name, label: d.value.trim() },
                        { onSuccess: () => setRenameDialog(null) },
                      );
                    }
                  }}
                  disabled={!renameDialog?.value.trim() || renameBackup.isPending}
                >
                  {renameBackup.isPending ? "Saving..." : "Save"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          {/* World restore confirm dialog */}
          <Dialog
            open={!!worldRestoreDialog}
            onOpenChange={(open) => !open && setWorldRestoreDialog(null)}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Restore World Snapshot</DialogTitle>
                <DialogDescription>
                  A backup of your current universe will be created first as{" "}
                  <code className="rounded bg-muted px-1 font-mono text-xs">
                    pre-restore_YYYY-MM-DD_HH-MM.zip
                  </code>{" "}
                  in{" "}
                  <code className="rounded bg-muted px-1 font-mono text-xs">Server/backups/</code>.
                  Then the selected snapshot will replace the universe. The server must be stopped.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setWorldRestoreDialog(null)}>
                  Cancel
                </Button>
                <Button
                  onClick={() => {
                    const s = worldRestoreDialog;
                    if (s) {
                      restoreWorldSnapshot.mutate(s.filename, {
                        onSuccess: () => setWorldRestoreDialog(null),
                      });
                    }
                  }}
                  disabled={restoreWorldSnapshot.isPending || isServerRunning}
                >
                  {restoreWorldSnapshot.isPending ? "Restoring..." : "Restore"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          {/* Confirm dialog */}
          <Dialog open={!!confirmDialog} onOpenChange={(open) => !open && setConfirmDialog(null)}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>
                  {confirmDialog?.type === "restore" ? "Confirm Restore" : "Confirm Delete"}
                </DialogTitle>
                <DialogDescription>
                  {confirmDialog?.type === "restore"
                    ? 'A backup of your current server will be created first (labeled "Pre-restore backup") in instance backups. Then your server files will be replaced with this backup. The server must be stopped.'
                    : "This will permanently delete this backup. This action cannot be undone."}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setConfirmDialog(null)}>
                  Cancel
                </Button>
                <Button
                  variant={confirmDialog?.type === "delete" ? "destructive" : "default"}
                  onClick={handleConfirm}
                  disabled={
                    (confirmDialog?.type === "restore" &&
                      (isServerRunning || restoreBackup.isPending)) ||
                    (confirmDialog?.type === "delete" && deleteBackup.isPending)
                  }
                  title={
                    confirmDialog?.type === "restore" && isServerRunning
                      ? "Stop the server before restoring"
                      : undefined
                  }
                >
                  {confirmDialog?.type === "restore" && restoreBackup.isPending
                    ? "Restoring..."
                    : confirmDialog?.type === "delete" && deleteBackup.isPending
                      ? "Deleting..."
                      : confirmDialog?.type === "restore"
                        ? "Restore"
                        : "Delete"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      </div>
    </div>
  );
}
