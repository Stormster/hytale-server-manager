import { useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronUp,
  Code2,
  Download,
  FolderOpen,
  Info,
  Lock,
  Package,
  Palette,
  Upload,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/api/client";
import { useMods, useNitradoUpdateStatus, useToggleMod, useUploadMods } from "@/api/hooks/useMods";
import { useServerStatus } from "@/api/hooks/useServer";
import { useSettings } from "@/api/hooks/useSettings";
import type { Mod } from "@/api/types";
import { EmptyState } from "@/components/common/EmptyState";
import { PageHeader } from "@/components/common/PageHeader";
import { SectionHeader } from "@/components/common/SectionHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { openPathInExplorer } from "@/lib/openPath";
import {
  ACTION_HIGHLIGHT_CLASS,
  ACTION_HIGHLIGHT_MS,
  consumePendingActionHighlight,
} from "@/lib/pendingActionHighlight";
import { cn } from "@/lib/utils";

const REQUIRED_PREFIXES = ["nitrado-webserver", "nitrado-query"];

function hasRequiredMods(mods: { name: string }[]): boolean {
  const lower = (s: string) => s.toLowerCase();
  return REQUIRED_PREFIXES.every((p) => mods.some((m) => lower(m.name).startsWith(p)));
}

const MOD_TYPE_CONFIG: Record<
  "plugin" | "pack" | "plugin_pack",
  { label: string; icon: typeof Code2; className: string; title: string }
> = {
  plugin: {
    label: "Plugin",
    icon: Code2,
    className: "bg-muted text-muted-foreground",
    title: "Plugin only — mechanics, commands, QoL",
  },
  pack: {
    label: "Pack",
    icon: Palette,
    className: "border border-primary/40 bg-primary/10 text-primary",
    title: "Asset Pack only — textures, models, sounds, behavior definitions",
  },
  plugin_pack: {
    label: "Plugin + Pack",
    icon: Palette,
    className: "border border-primary/40 bg-primary/10 text-primary",
    title: "Plugin with bundled Asset Pack — custom blocks, items, models, mechanics",
  },
};

function ModTypeBadge({ mod }: { mod: Mod }) {
  const type = mod.modType || "plugin";
  const config = MOD_TYPE_CONFIG[type];
  const Icon = config.icon;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium",
        config.className,
      )}
      title={config.title}
    >
      <Icon className="h-3 w-3" />
      {config.label}
    </span>
  );
}

function ModCard({
  mod,
  running,
  toggleMod,
  getModFolderPath,
  openPathInExplorer,
}: {
  mod: Mod;
  running: boolean;
  toggleMod: ReturnType<typeof useToggleMod>;
  getModFolderPath: (path: string) => string;
  openPathInExplorer: (path: string) => void;
}) {
  return (
    <Card className={cn(!mod.enabled && "opacity-70")}>
      <CardContent className="flex items-center justify-between gap-4 p-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-semibold" title={mod.name}>
              {mod.displayName ?? mod.name}
            </span>
            <ModTypeBadge mod={mod} />
            {mod.required && (
              <span title="Required – cannot be disabled">
                <Lock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              </span>
            )}
          </div>
          <span className="text-xs text-muted-foreground">
            {mod.enabled ? "Enabled" : "Disabled"}
            {mod.dataFolder != null && mod.dataFolderExists && (
              <>
                {" · "}
                <span title="Config/data folder">mods/{mod.dataFolder}</span>
              </>
            )}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8 shrink-0"
            onClick={() => openPathInExplorer(getModFolderPath(mod.path))}
            title="Open folder"
          >
            <FolderOpen className="h-4 w-4" />
          </Button>
          <Switch
            checked={mod.enabled}
            disabled={mod.required || running || toggleMod.isPending}
            onCheckedChange={(checked) => {
              if (mod.required) return;
              toggleMod.mutate({ path: mod.path, enabled: checked });
            }}
            title={
              mod.required
                ? "Required mod – cannot be disabled"
                : running
                  ? "Stop the server first"
                  : undefined
            }
          />
        </div>
      </CardContent>
    </Card>
  );
}

export function ModsView() {
  const { data: settings } = useSettings();
  const { data: modsData, isLoading, refetch } = useMods();
  const { data: nitradoUpdate } = useNitradoUpdateStatus();
  const { data: serverStatus } = useServerStatus();
  const queryClient = useQueryClient();
  const toggleMod = useToggleMod();
  const uploadMods = useUploadMods();
  const [installing, setInstalling] = useState(false);
  const [showExplainer, setShowExplainer] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const installRequiredButtonRef = useRef<HTMLButtonElement | null>(null);
  const flashTimeoutRef = useRef<number | null>(null);
  const [highlightInstallRequired, setHighlightInstallRequired] = useState(false);
  const [pendingHighlight] = useState(() => consumePendingActionHighlight());

  const activeInstance = settings?.active_instance;
  const rootDir = (settings?.root_dir || "").replace(/[/\\]+$/, "");
  const sep = rootDir.includes("\\") ? "\\" : "/";
  const modsPath =
    activeInstance && rootDir ? [rootDir, activeInstance, "Server", "mods"].join(sep) : "";
  const running = serverStatus?.running ?? false;

  const handleOpenFolder = () => openPathInExplorer(modsPath);

  const getModFolderPath = (modPath: string) => {
    if (!activeInstance || !rootDir) return "";
    const dirPart = modPath.includes("/") ? modPath.replace(/\/[^/]*$/, "") : "mods";
    const parts = dirPart.split("/");
    return [rootDir, activeInstance, "Server", ...parts].join(sep);
  };
  const mods = modsData?.mods ?? [];
  const regularMods = mods.filter((m) => !m.required);
  const requiredMods = mods.filter((m) => m.required);
  const missingRequired = !hasRequiredMods(mods);
  const nitradoUpdateAvailable = nitradoUpdate?.update_available ?? false;

  const jarFiles = (files: FileList | null): File[] => {
    if (!files) return [];
    return Array.from(files).filter((f) => f.name.toLowerCase().endsWith(".jar"));
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  };

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer?.types?.includes("Files")) setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (!activeInstance || running || uploadMods.isPending) return;
    const files = jarFiles(e.dataTransfer.files);
    if (files.length === 0) {
      toast.error("No .jar files in drop");
      return;
    }
    uploadMods.mutate(files);
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = jarFiles(e.target.files);
    e.target.value = "";
    if (files.length > 0) uploadMods.mutate(files);
  };

  const handleInstallRequired = async () => {
    if (running) return;
    setInstalling(true);
    try {
      await api<{ ok: boolean }>("/api/mods/install-required", {
        method: "POST",
        body: "{}",
      });
      refetch();
      queryClient.invalidateQueries({ queryKey: ["mods", "nitrado-update-status"] });
      queryClient.invalidateQueries({ queryKey: ["mods", "nitrado-update-status-all"] });
    } catch {
      // Error shown via mutation
    } finally {
      setInstalling(false);
    }
  };

  const canDrop = activeInstance && !running && !uploadMods.isPending;

  useEffect(() => {
    if (pendingHighlight !== "mods-update-plugins") return;
    if (!(activeInstance && (missingRequired || nitradoUpdateAvailable))) return;
    installRequiredButtonRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "center",
    });
    if (flashTimeoutRef.current != null) {
      window.clearTimeout(flashTimeoutRef.current);
    }
    setHighlightInstallRequired(true);
    flashTimeoutRef.current = window.setTimeout(() => {
      setHighlightInstallRequired(false);
      flashTimeoutRef.current = null;
    }, ACTION_HIGHLIGHT_MS);
  }, [activeInstance, missingRequired, nitradoUpdateAvailable, pendingHighlight]);

  useEffect(() => {
    return () => {
      if (flashTimeoutRef.current != null) {
        window.clearTimeout(flashTimeoutRef.current);
      }
    };
  }, []);

  const modList = (
    <div className="space-y-4">
      {regularMods.length > 0 && (
        <div className="space-y-2">
          {regularMods.map((mod) => (
            <ModCard
              key={mod.path}
              mod={mod}
              running={running}
              toggleMod={toggleMod}
              getModFolderPath={getModFolderPath}
              openPathInExplorer={openPathInExplorer}
            />
          ))}
        </div>
      )}
      {requiredMods.length > 0 && (
        <div className="space-y-2">
          <SectionHeader icon={Lock}>Required</SectionHeader>
          {requiredMods.map((mod) => (
            <ModCard
              key={mod.path}
              mod={mod}
              running={running}
              toggleMod={toggleMod}
              getModFolderPath={getModFolderPath}
              openPathInExplorer={openPathInExplorer}
            />
          ))}
        </div>
      )}
    </div>
  );

  const dropZone = activeInstance && (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept=".jar"
        multiple
        className="hidden"
        onChange={handleFileSelect}
      />
      <Card
        role="button"
        tabIndex={canDrop ? 0 : undefined}
        className={cn(
          "border-dashed transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
          canDrop
            ? isDragging
              ? "border-primary bg-accent"
              : "cursor-pointer border-muted-foreground/50 hover:bg-accent"
            : "border-border opacity-70",
        )}
        onClick={() => canDrop && fileInputRef.current?.click()}
        onKeyDown={(e) =>
          canDrop && (e.key === "Enter" || e.key === " ") && fileInputRef.current?.click()
        }
      >
        <CardContent className="flex flex-col items-center gap-2 p-5 text-center">
          <Upload
            className={cn(
              "h-7 w-7 shrink-0",
              isDragging && canDrop
                ? "text-primary"
                : canDrop
                  ? "text-foreground/90"
                  : "text-muted-foreground",
            )}
            aria-hidden="true"
          />
          <span
            className={cn(
              "text-sm",
              canDrop
                ? isDragging
                  ? "font-semibold text-foreground"
                  : "text-foreground"
                : "text-muted-foreground",
            )}
          >
            {canDrop ? (
              isDragging ? (
                "Drop to add mods"
              ) : (
                <>
                  Drag & drop <span className="font-semibold">.jar</span> files here
                </>
              )
            ) : (
              "Stop the server to add mods"
            )}
          </span>
          {canDrop && (
            <span
              className={cn(
                "text-xs font-medium underline underline-offset-2",
                isDragging ? "text-muted-foreground" : "text-foreground",
              )}
            >
              {isDragging ? "Release to add" : "or click to select files"}
            </span>
          )}
        </CardContent>
      </Card>
    </>
  );

  const explainer = showExplainer && (
    <Card>
      <CardContent className="flex gap-3 p-4">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 space-y-2 text-sm">
          <p className="font-medium text-foreground">What are Mods?</p>
          <p className="leading-relaxed text-muted-foreground">
            <strong>Mods</strong> is the umbrella term for two types of game modifications:
          </p>
          <ul className="space-y-1.5 text-muted-foreground">
            <li className="flex items-start gap-2">
              <Code2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                <strong className="text-foreground">Plugins</strong> — Java .jar files that add
                mechanics, commands, QoL, etc.
              </span>
            </li>
            <li className="flex items-start gap-2">
              <Palette className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                <strong className="text-foreground">Asset Packs</strong> — Textures, models, sounds,
                behavior definitions (new blocks, mobs, cosmetics)
              </span>
            </li>
          </ul>
          <p className="leading-relaxed text-muted-foreground">
            A mod can be Plugin only, Pack only, or both (Plugin + Pack). This folder contains .jar
            files; each is auto-detected from its manifest.
          </p>
        </div>
      </CardContent>
    </Card>
  );

  return (
    <div
      className="relative flex h-full flex-col"
      onDragOver={handleDragOver}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="flex-1 overflow-y-auto">
        <div className="page-wrap space-y-4 px-6 py-5">
          <PageHeader
            title="Mods"
            subtitle={
              running
                ? "Stop the server to enable or disable mods."
                : "Toggle mods on or off. Disabled mods are moved to a subfolder and not loaded."
            }
            actions={
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  className="gap-1.5 text-muted-foreground hover:text-foreground"
                  onClick={() => setShowExplainer((v) => !v)}
                  aria-expanded={showExplainer}
                >
                  {showExplainer ? (
                    <ChevronUp className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" />
                  )}
                  What are Mods?
                </Button>
                {activeInstance && modsPath && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="gap-2"
                    onClick={handleOpenFolder}
                    title="Open mods folder"
                  >
                    <FolderOpen className="h-4 w-4" />
                    View Mods Folder
                  </Button>
                )}
                {activeInstance && (missingRequired || nitradoUpdateAvailable) && (
                  <Button
                    ref={installRequiredButtonRef}
                    size="sm"
                    onClick={handleInstallRequired}
                    disabled={running || installing}
                    className={`gap-2 ${highlightInstallRequired ? ACTION_HIGHLIGHT_CLASS : ""}`}
                    title={
                      running
                        ? "Stop the server first"
                        : missingRequired
                          ? "Install WebServer + Query plugins"
                          : "Update to latest from GitHub (configs preserved)"
                    }
                  >
                    <Download className="h-4 w-4" />
                    {installing
                      ? missingRequired
                        ? "Downloading..."
                        : "Updating..."
                      : missingRequired
                        ? "Download required mods"
                        : "Update Nitrado plugins"}
                  </Button>
                )}
              </>
            }
          />

          {!activeInstance ? (
            <>
              <p className="text-sm text-muted-foreground">No instance selected.</p>
              {explainer}
            </>
          ) : (
            <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
              <div className="min-w-0">
                {isLoading ? (
                  <p className="text-sm text-muted-foreground">Loading mods...</p>
                ) : mods.length === 0 ? (
                  <Card className={cn(canDrop && "border-dashed")}>
                    <EmptyState icon={Package} title="No mods found">
                      Drag & drop .jar files here, or find mods at{" "}
                      <a
                        href="https://www.curseforge.com/hytale"
                        target="_blank"
                        rel="noreferrer"
                        className="text-primary hover:underline"
                      >
                        CurseForge
                      </a>
                      .
                    </EmptyState>
                  </Card>
                ) : (
                  modList
                )}
              </div>
              <div className="space-y-4 self-start">
                {dropZone}
                {explainer}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
