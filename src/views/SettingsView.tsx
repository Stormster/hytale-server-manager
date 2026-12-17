import { useQueryClient } from "@tanstack/react-query";
import { Download, Folder, FolderOpen, Info, KeyRound, Pencil, Server, Wrench } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, subscribeSSE } from "@/api/client";
import { useAuthStatus, useInvalidateAuth } from "@/api/hooks/useAuth";
import { useAppInfo, useManagerUpdate } from "@/api/hooks/useInfo";
import { useInstances, useRenameInstance } from "@/api/hooks/useInstances";
import { useServerStatus } from "@/api/hooks/useServer";
import { useRootCheck, useSettings, useUpdateSettings } from "@/api/hooks/useSettings";
import type { AppInfo } from "@/api/types";
import { AuthFlowDisplay } from "@/components/AuthFlowDisplay";
import { BackgroundStartupSettings } from "@/components/BackgroundStartupSettings";
import { CloudSyncWarning } from "@/components/CloudSyncWarning";
import { FormRow } from "@/components/common/FormRow";
import { PageHeader } from "@/components/common/PageHeader";
import { SectionHeader } from "@/components/common/SectionHeader";
import { InfoRow, splitTrailingDetail } from "@/components/InfoRow";
import { StatusIndicator } from "@/components/StatusIndicator";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { buildSignInUrl, parseAuthOutput } from "@/lib/authOutput";
import { openExternalUrl } from "@/lib/openUrl";
import { pickFolder } from "@/lib/pickFolder";

export function SettingsView() {
  const { data: authStatus } = useAuthStatus();
  const { data: appInfo } = useAppInfo();
  const { data: managerUpdate } = useManagerUpdate();
  const { data: settings } = useSettings();
  const { data: instances } = useInstances();
  const { data: serverStatus } = useServerStatus();
  const queryClient = useQueryClient();
  const updateSettings = useUpdateSettings();
  const renameInstance = useRenameInstance();
  const invalidateAuth = useInvalidateAuth();

  const [authRunning, setAuthRunning] = useState(false);
  const [authLines, setAuthLines] = useState<string[]>([]);
  const authLinesRef = useRef<string[]>([]);
  const autoOpenedRef = useRef(false);
  const [rootDir, setRootDir] = useState("");
  const { data: rootCheck } = useRootCheck(rootDir);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [fixingPerms, setFixingPerms] = useState(false);
  const [fixingPort, setFixingPort] = useState(false);
  const [fetchingDownloader, setFetchingDownloader] = useState(false);
  const running = serverStatus?.running ?? false;

  const activeInstance = settings?.active_instance || "";
  const instance = instances?.find((i) => i.name === activeInstance);
  const rootDirPath = settings?.root_dir || "";
  const pathSep = rootDirPath.includes("\\") ? "\\" : "/";
  const instancePath =
    rootDirPath && activeInstance
      ? [rootDirPath.replace(/[/\\]+$/, ""), activeInstance].join(pathSep)
      : "";

  const currentRoot = settings?.root_dir || "";

  // Initialize rootDir from settings when it loads
  useEffect(() => {
    if (rootDir === "" && currentRoot) {
      setRootDir(currentRoot);
    }
  }, [settings?.root_dir]);

  const handleRefreshAuth = useCallback(() => {
    setAuthRunning(true);
    setAuthLines([]);
    authLinesRef.current = [];
    autoOpenedRef.current = false;

    subscribeSSE(
      "/api/auth/refresh",
      {
        onEvent(event, data) {
          const d = data as Record<string, unknown>;
          if (event === "output") {
            const line = d.line as string;
            authLinesRef.current = [...authLinesRef.current, line];
            setAuthLines(authLinesRef.current);
            if (!autoOpenedRef.current) {
              const { authUrl } = parseAuthOutput(authLinesRef.current);
              if (authUrl) {
                autoOpenedRef.current = true;
                void openExternalUrl(buildSignInUrl(authUrl));
              }
            }
          } else if (event === "done") {
            const code = d.code as number;
            if (code === 0) {
              setAuthLines((prev) => [...prev, "Auth refreshed successfully."]);
            } else {
              setAuthLines((prev) => [...prev, "Auth may have failed. Please try again."]);
            }
            setAuthRunning(false);
            invalidateAuth();
          }
        },
        onError() {
          setAuthLines((prev) => [...prev, "Connection error."]);
          setAuthRunning(false);
        },
      },
      { method: "POST" },
    );
  }, [invalidateAuth]);

  const handleBrowseRoot = async () => {
    const selected = await pickFolder();
    if (selected) setRootDir(selected);
  };

  const handleSaveRoot = () => {
    if (rootDir.trim()) {
      updateSettings.mutate({ root_dir: rootDir.trim() });
    }
  };

  const handleOpenInstanceFolder = async () => {
    if (!instancePath) return;
    const { openPathInExplorer } = await import("@/lib/openPath");
    await openPathInExplorer(instancePath);
  };

  const handleRenameClick = () => {
    setRenameValue(activeInstance);
    setRenameOpen(true);
  };

  const handleEnsureQueryPermissions = async () => {
    setFixingPerms(true);
    try {
      await api<{ ok: boolean }>("/api/mods/ensure-query-permissions", {
        method: "POST",
        body: "{}",
      });
    } finally {
      setFixingPerms(false);
    }
  };

  const handleEnsureWebserverPort = async () => {
    setFixingPort(true);
    try {
      await api<{ ok: boolean }>("/api/mods/ensure-webserver-port", {
        method: "POST",
        body: "{}",
      });
      queryClient.invalidateQueries({ queryKey: ["mods"] });
    } finally {
      setFixingPort(false);
    }
  };

  const handleRenameSubmit = () => {
    if (!activeInstance || !renameValue.trim()) return;
    renameInstance.mutate(
      { name: activeInstance, newName: renameValue.trim() },
      {
        onSuccess: () => {
          setRenameOpen(false);
          setRenameValue("");
        },
      },
    );
  };

  const [checkingJava, setCheckingJava] = useState(false);
  const handleRecheckJava = useCallback(async () => {
    setCheckingJava(true);
    try {
      const fresh = await api<AppInfo>("/api/info?refresh_java=true");
      queryClient.setQueryData(["info"], fresh);
    } catch {
      toast.error("Could not re-check Java");
    } finally {
      setCheckingJava(false);
    }
  }, [queryClient]);

  const handleFetchDownloader = useCallback(() => {
    if (fetchingDownloader) return;
    setFetchingDownloader(true);
    subscribeSSE(
      "/api/info/fetch-downloader",
      {
        onEvent(event, data) {
          const d = data as Record<string, unknown>;
          if (event === "done") {
            const ok = d.ok as boolean;
            const msg = d.message as string;
            setFetchingDownloader(false);
            queryClient.invalidateQueries({ queryKey: ["info"] });
            if (ok) {
              toast.success("Downloader installed successfully");
            } else {
              toast.error(msg || "Download failed");
            }
          }
        },
        onError() {
          setFetchingDownloader(false);
          toast.error("Connection error");
        },
      },
      { method: "POST" },
    );
  }, [fetchingDownloader, queryClient]);

  const PANEL = "space-y-4 rounded-lg border border-border bg-card px-4 py-4";

  return (
    <div className="flex h-full flex-col">
      <div className="flex-1 overflow-y-auto">
        <div className="page-wrap space-y-5 px-6 py-6">
          <PageHeader title="Settings" />

          <div className="grid items-start gap-5 xl:grid-cols-2">
            <div className="space-y-5">
              {/* Current instance */}
              {activeInstance && activeInstance !== "None" && (
                <section aria-labelledby="settings-instance-heading" className={PANEL}>
                  <SectionHeader
                    icon={Server}
                    trailing={
                      <Button variant="outline" size="sm" onClick={handleRenameClick}>
                        <Pencil className="mr-1.5 h-3.5 w-3.5" />
                        Rename
                      </Button>
                    }
                  >
                    <span id="settings-instance-heading">Active instance</span>
                  </SectionHeader>
                  <p className="text-lg font-bold">{activeInstance}</p>
                  <FormRow htmlFor="settings-instance-location" label="Location">
                    <div className="flex gap-2">
                      <div className="relative min-w-0 flex-1">
                        <Folder
                          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <Input
                          id="settings-instance-location"
                          readOnly
                          value={instancePath || "\u2014"}
                          className="truncate pl-9"
                        />
                      </div>
                      <Button
                        variant="outline"
                        size="icon"
                        onClick={handleOpenInstanceFolder}
                        title="Open folder"
                        aria-label="Open folder"
                        className="shrink-0"
                      >
                        <FolderOpen className="h-4 w-4" />
                      </Button>
                    </div>
                  </FormRow>

                  {instance && (
                    <dl className="grid grid-cols-2 gap-4 rounded-md border border-border bg-background px-4 py-3">
                      <div>
                        <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                          Version
                        </dt>
                        <dd className="mt-0.5 text-sm font-medium tabular-nums">
                          {instance.installed ? `v${instance.version}` : "Not installed"}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                          Channel
                        </dt>
                        <dd className="mt-0.5 text-sm font-medium capitalize">
                          {instance.patchline}
                        </dd>
                      </div>
                    </dl>
                  )}
                </section>
              )}

              {/* Root directory */}
              <section aria-labelledby="settings-root-heading" className={PANEL}>
                <SectionHeader icon={Folder}>
                  <span id="settings-root-heading">Servers root folder</span>
                </SectionHeader>
                <FormRow
                  htmlFor="settings-root"
                  label="Path"
                  hint="The directory where all server instances are stored."
                >
                  <div className="flex gap-2">
                    <Input
                      id="settings-root"
                      type="text"
                      value={rootDir}
                      onChange={(e) => setRootDir(e.target.value)}
                      className="flex-1"
                    />
                    <Button
                      variant="outline"
                      size="icon"
                      onClick={handleBrowseRoot}
                      title="Browse"
                      aria-label="Browse for folder"
                    >
                      <FolderOpen className="h-4 w-4" />
                    </Button>
                  </div>
                </FormRow>
                <CloudSyncWarning provider={rootCheck?.cloud_sync} />
                <Button
                  size="sm"
                  onClick={handleSaveRoot}
                  disabled={rootDir.trim() === currentRoot || updateSettings.isPending}
                >
                  {updateSettings.isPending ? "Saving..." : "Save"}
                </Button>
              </section>

              {/* Nitrado plugins troubleshooting */}
              {activeInstance && (
                <section aria-labelledby="settings-nitrado-heading" className={PANEL}>
                  <SectionHeader icon={Wrench}>
                    <span id="settings-nitrado-heading">Nitrado plugins</span>
                  </SectionHeader>
                  <p className="text-sm text-muted-foreground">
                    Fix common issues with Nitrado WebServer and Query plugins.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={handleEnsureWebserverPort}
                      disabled={running || fixingPort}
                      className="gap-2"
                      title="Assign a unique WebServer port. Use when switching instances to avoid port conflicts."
                    >
                      <Wrench className="h-4 w-4" />
                      {fixingPort ? "Updating..." : "Fix port conflict"}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={handleEnsureQueryPermissions}
                      disabled={fixingPerms}
                      className="gap-2"
                      title="Add nitrado.query.web.read.basic to ANONYMOUS. Restart the server for changes to apply."
                    >
                      {fixingPerms ? "Updating..." : "Fix player count"}
                    </Button>
                  </div>
                </section>
              )}
            </div>

            <div className="space-y-5">
              {/* Auth */}
              <section aria-labelledby="settings-auth-heading" className={PANEL}>
                <SectionHeader icon={KeyRound}>
                  <span id="settings-auth-heading">Authentication</span>
                </SectionHeader>
                <p className="text-sm text-muted-foreground">
                  Delete stored credentials and re-authenticate with your Hytale account.
                </p>
                <StatusIndicator
                  state={authStatus?.has_credentials ? "running" : "warning"}
                  label={
                    authStatus?.has_credentials
                      ? "Credentials found"
                      : "No credentials \u2013 auth required"
                  }
                  size="md"
                />
                <div>
                  <Button onClick={handleRefreshAuth} disabled={authRunning}>
                    {authRunning ? "Authenticating..." : "Refresh Auth"}
                  </Button>
                </div>
                {authLines.length > 0 && (
                  <AuthFlowDisplay lines={authLines} className="space-y-3" />
                )}
              </section>

              <BackgroundStartupSettings />

              {/* About */}
              <section aria-labelledby="settings-about-heading" className={PANEL}>
                <SectionHeader icon={Info}>
                  <span id="settings-about-heading">About</span>
                </SectionHeader>
                <div className="space-y-1">
                  <InfoRow
                    label="Manager version"
                    value={`v${appInfo?.manager_version ?? "..."}`}
                  />
                  <InfoRow
                    label="Latest version"
                    value={
                      managerUpdate
                        ? managerUpdate.check_failed
                          ? `Could not check (${managerUpdate.error ?? "network error"})`
                          : managerUpdate.update_available
                            ? `v${managerUpdate.latest_version} (update available!)`
                            : `v${managerUpdate.latest_version} (up to date)`
                        : "checking..."
                    }
                  />
                  <InfoRow
                    label="Java"
                    {...splitTrailingDetail(appInfo ? appInfo.java_version : "...")}
                  />
                  {appInfo && !appInfo.java_ok && (
                    <div className="pt-2">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={handleRecheckJava}
                        disabled={checkingJava}
                      >
                        {checkingJava ? "Checking..." : "Re-check Java"}
                      </Button>
                    </div>
                  )}
                  <InfoRow
                    label="Downloader"
                    value={appInfo ? (appInfo.has_downloader ? "Found" : "Not found") : "..."}
                  />
                  {appInfo && !appInfo.has_downloader && (
                    <div className="pt-2">
                      <Button
                        size="sm"
                        onClick={handleFetchDownloader}
                        disabled={fetchingDownloader}
                        className="gap-1.5"
                      >
                        <Download className="h-3.5 w-3.5" />
                        {fetchingDownloader ? "Downloading..." : "Download Hytale downloader"}
                      </Button>
                    </div>
                  )}
                </div>

                <div>
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    onClick={async () => {
                      try {
                        const data = await api<Record<string, unknown>>("/api/debug/diagnostics");
                        const blob = new Blob([JSON.stringify(data, null, 2)], {
                          type: "application/json",
                        });
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement("a");
                        a.href = url;
                        a.download = `hsm-diagnostics-${Date.now()}.json`;
                        a.click();
                        URL.revokeObjectURL(url);
                        toast.success("Diagnostics exported");
                      } catch (e) {
                        toast.error((e as Error).message);
                      }
                    }}
                  >
                    Export diagnostic logs
                  </Button>
                </div>

                <Separator />

                <p className="text-xs text-muted-foreground">
                  <a
                    href="https://github.com/Stormster/hytale-server-manager/issues"
                    target="_blank"
                    rel="noreferrer"
                    className="text-foreground hover:underline"
                  >
                    Report issues on GitHub
                  </a>
                </p>
              </section>
            </div>
          </div>

          {/* Rename instance dialog */}
          <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Rename Instance</DialogTitle>
              </DialogHeader>
              <div className="space-y-4">
                <FormRow htmlFor="instance-rename-input" label="Name">
                  <Input
                    id="instance-rename-input"
                    type="text"
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    placeholder="My Survival Server"
                  />
                </FormRow>
                {renameInstance.isError && (
                  <p className="text-sm text-destructive">
                    {(renameInstance.error as Error).message}
                  </p>
                )}
                <DialogFooter>
                  <Button variant="outline" onClick={() => setRenameOpen(false)}>
                    Cancel
                  </Button>
                  <Button
                    onClick={handleRenameSubmit}
                    disabled={!renameValue.trim() || renameInstance.isPending}
                  >
                    {renameInstance.isPending ? "Renaming…" : "Rename"}
                  </Button>
                </DialogFooter>
              </div>
            </DialogContent>
          </Dialog>
        </div>
      </div>
    </div>
  );
}
