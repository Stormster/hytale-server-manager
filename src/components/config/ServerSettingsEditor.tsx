import { AlertTriangle, ChevronDown, ChevronRight, Info, Server } from "lucide-react";
import {
  type ForwardedRef,
  forwardRef,
  type ReactNode,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "@/api/client";
import { useSetAutoRestart } from "@/api/hooks/useAutoRestart";
import { useSettings, useUpdateSettings } from "@/api/hooks/useSettings";
import type { InstanceServerSettings } from "@/api/types";
import { FormRow } from "@/components/common/FormRow";
import { SectionHeader } from "@/components/common/SectionHeader";
import { parseSaveWindow, SaveWindowField } from "@/components/config/SaveWindowField";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

type ParsedArgs = {
  allowOp: boolean;
  assetsPath: string;
  authMode: "" | "authenticated" | "offline" | "insecure";
  ownerName: string;
  ownerUuid: string;
  sessionToken: string;
  identityToken: string;
  backup: boolean;
  backupDir: string;
  backupFrequency: string;
  backupMaxCount: string;
  backupArchiveMaxCount: string;
  bare: boolean;
  help: boolean;
  bootCommand: string;
  disableAssetCompare: boolean;
  disableCpbBuild: boolean;
  disableFileWatcher: boolean;
  disableSentry: boolean;
  earlyPlugins: string;
  eventDebug: boolean;
  forceNetworkFlush: string;
  mods: string;
  singleplayer: boolean;
  skipModValidation: boolean;
  transport: string;
  universe: string;
  validateAssets: boolean;
  validatePrefabs: boolean;
  validateWorldGen: boolean;
  worldGen: string;
  customRaw: string;
};

function parseStartupArgs(
  args: string[] | undefined,
  hasExplicitInstanceSettings: boolean,
): ParsedArgs {
  const arr = args ?? [];
  const result: ParsedArgs = {
    allowOp: false,
    assetsPath: "",
    authMode: "",
    ownerName: "",
    ownerUuid: "",
    sessionToken: "",
    identityToken: "",
    backup: false,
    backupDir: "",
    backupFrequency: "30",
    backupMaxCount: "5",
    backupArchiveMaxCount: "5",
    bare: false,
    help: false,
    bootCommand: "",
    disableAssetCompare: false,
    disableCpbBuild: false,
    disableFileWatcher: false,
    disableSentry: false,
    earlyPlugins: "",
    eventDebug: false,
    forceNetworkFlush: "",
    mods: "",
    singleplayer: false,
    skipModValidation: false,
    transport: "",
    universe: "",
    validateAssets: false,
    validatePrefabs: false,
    validateWorldGen: false,
    worldGen: "",
    customRaw: "",
  };

  const extractVal = (name: string): string | null => {
    const i = arr.indexOf(name);
    return i >= 0 && i + 1 < arr.length ? arr[i + 1] : null;
  };
  const hasFlag = (name: string) => arr.includes(name);

  result.allowOp = hasFlag("--allow-op");
  result.assetsPath = extractVal("--assets") ?? "";
  // Default --backup and --backup-dir only when instance has never been configured
  const backupDefault = !hasExplicitInstanceSettings && arr.length === 0;
  const am = extractVal("--auth-mode");
  if (am === "authenticated" || am === "offline" || am === "insecure") result.authMode = am;
  result.ownerName = extractVal("--owner-name") ?? "";
  result.ownerUuid = extractVal("--owner-uuid") ?? "";
  result.sessionToken = extractVal("--session-token") ?? "";
  result.identityToken = extractVal("--identity-token") ?? "";
  result.backup = backupDefault ? true : hasFlag("--backup");
  result.backupDir = (backupDefault ? "backups" : extractVal("--backup-dir")) ?? "";
  result.backupFrequency = extractVal("--backup-frequency") ?? "30";
  result.backupMaxCount = extractVal("--backup-max-count") ?? "5";
  result.backupArchiveMaxCount = extractVal("--backup-archive-max-count") ?? "5";
  result.bare = hasFlag("--bare");
  result.help = hasFlag("--help");
  result.bootCommand = extractVal("--boot-command") ?? "";
  result.disableAssetCompare = hasFlag("--disable-asset-compare");
  result.disableCpbBuild = hasFlag("--disable-cpb-build");
  result.disableFileWatcher = hasFlag("--disable-file-watcher");
  result.disableSentry = hasFlag("--disable-sentry");
  result.earlyPlugins = extractVal("--early-plugins") ?? "";
  result.eventDebug = hasFlag("--event-debug");
  result.forceNetworkFlush = extractVal("--force-network-flush") ?? "";
  result.mods = extractVal("--mods") ?? "";
  result.singleplayer = hasFlag("--singleplayer");
  result.skipModValidation = hasFlag("--skip-mod-validation");
  result.transport = extractVal("-t") ?? extractVal("--transport") ?? "";
  result.universe = extractVal("--universe") ?? "";
  result.validateAssets = hasFlag("--validate-assets");
  result.validatePrefabs = hasFlag("--validate-prefabs");
  result.validateWorldGen = hasFlag("--validate-world-gen");
  result.worldGen = extractVal("--world-gen") ?? "";

  // Collect unrecognized args into customRaw
  const knownWithValue = new Set([
    "--assets",
    "--auth-mode",
    "--owner-name",
    "--owner-uuid",
    "--session-token",
    "--identity-token",
    "--backup-dir",
    "--backup-frequency",
    "--backup-max-count",
    "--backup-archive-max-count",
    "--boot-command",
    "--early-plugins",
    "--force-network-flush",
    "-t",
    "--transport",
    "--mods",
    "--universe",
    "--world-gen",
  ]);
  const rest: string[] = [];
  for (let i = 0; i < arr.length; i++) {
    const a = arr[i];
    if (knownWithValue.has(a)) {
      i++; // skip value
    } else if (
      a === "--allow-op" ||
      a === "--backup" ||
      a === "--bare" ||
      a === "--help" ||
      a === "--disable-asset-compare" ||
      a === "--disable-cpb-build" ||
      a === "--disable-file-watcher" ||
      a === "--disable-sentry" ||
      a === "--event-debug" ||
      a === "--singleplayer" ||
      a === "--skip-mod-validation" ||
      a === "--validate-assets" ||
      a === "--validate-prefabs" ||
      a === "--validate-world-gen"
    ) {
      // known flag, skip
    } else if (a) {
      rest.push(a);
      if (i + 1 < arr.length && !arr[i + 1].startsWith("-")) {
        rest.push(arr[i + 1]);
        i++;
      }
    }
  }
  result.customRaw = rest.join(" ");
  return result;
}

function buildStartupArgs(p: ParsedArgs): string[] {
  const out: string[] = [];
  if (p.allowOp) out.push("--allow-op");
  if (p.assetsPath.trim()) out.push("--assets", p.assetsPath.trim());
  if (p.authMode) out.push("--auth-mode", p.authMode);
  if (p.ownerName.trim()) out.push("--owner-name", p.ownerName.trim());
  if (p.ownerUuid.trim()) out.push("--owner-uuid", p.ownerUuid.trim());
  if (p.sessionToken.trim()) out.push("--session-token", p.sessionToken.trim());
  if (p.identityToken.trim()) out.push("--identity-token", p.identityToken.trim());
  if (p.backup) {
    out.push("--backup");
    out.push("--backup-dir", p.backupDir.trim() || "backups");
    if (p.backupFrequency.trim() && p.backupFrequency !== "30")
      out.push("--backup-frequency", p.backupFrequency.trim());
    if (p.backupMaxCount.trim() && p.backupMaxCount !== "5")
      out.push("--backup-max-count", p.backupMaxCount.trim());
    if (p.backupArchiveMaxCount.trim() && p.backupArchiveMaxCount !== "5")
      out.push("--backup-archive-max-count", p.backupArchiveMaxCount.trim());
  }
  if (p.bare) out.push("--bare");
  if (p.help) out.push("--help");
  if (p.bootCommand.trim()) out.push("--boot-command", p.bootCommand.trim());
  if (p.disableAssetCompare) out.push("--disable-asset-compare");
  if (p.disableCpbBuild) out.push("--disable-cpb-build");
  if (p.disableFileWatcher) out.push("--disable-file-watcher");
  if (p.disableSentry) out.push("--disable-sentry");
  if (p.earlyPlugins.trim()) out.push("--early-plugins", p.earlyPlugins.trim());
  if (p.eventDebug) out.push("--event-debug");
  if (p.forceNetworkFlush.trim()) out.push("--force-network-flush", p.forceNetworkFlush.trim());
  if (p.mods.trim()) out.push("--mods", p.mods.trim());
  if (p.singleplayer) out.push("--singleplayer");
  if (p.skipModValidation) out.push("--skip-mod-validation");
  if (p.transport.trim()) out.push("--transport", p.transport.trim());
  if (p.universe.trim()) out.push("--universe", p.universe.trim());
  if (p.validateAssets) out.push("--validate-assets");
  if (p.validatePrefabs) out.push("--validate-prefabs");
  if (p.validateWorldGen) out.push("--validate-world-gen");
  if (p.worldGen.trim()) out.push("--world-gen", p.worldGen.trim());
  const custom = p.customRaw.trim().split(/\s+/).filter(Boolean);
  out.push(...custom);
  return out;
}

type BooleanArgKey = {
  [K in keyof ParsedArgs]: ParsedArgs[K] extends boolean ? K : never;
}[keyof ParsedArgs];

const ADVANCED_FLAGS: { key: BooleanArgKey; flag: string; tip: string }[] = [
  {
    key: "allowOp",
    flag: "--allow-op",
    tip: "Allow /op self in server console to grant operator status",
  },
  { key: "help", flag: "--help", tip: "Print help and exit (useful for viewing all options)" },
  {
    key: "bare",
    flag: "--bare",
    tip: "Run without loading worlds, binding ports, or creating directories",
  },
  { key: "singleplayer", flag: "--singleplayer", tip: "Singleplayer mode" },
  {
    key: "skipModValidation",
    flag: "--skip-mod-validation",
    tip: "Skip mod validation to allow boot even if one fails",
  },
  {
    key: "disableAssetCompare",
    flag: "--disable-asset-compare",
    tip: "Disable asset comparison",
  },
  {
    key: "disableCpbBuild",
    flag: "--disable-cpb-build",
    tip: "Disable compact prefab buffer building",
  },
  { key: "disableFileWatcher", flag: "--disable-file-watcher", tip: "Disable file watching" },
  { key: "disableSentry", flag: "--disable-sentry", tip: "Disable Sentry error reporting" },
  { key: "eventDebug", flag: "--event-debug", tip: "Enable event debugging" },
  {
    key: "validateAssets",
    flag: "--validate-assets",
    tip: "Exit with error if assets are invalid",
  },
  {
    key: "validatePrefabs",
    flag: "--validate-prefabs",
    tip: "Exit with error if prefabs are invalid",
  },
  {
    key: "validateWorldGen",
    flag: "--validate-world-gen",
    tip: "Exit with error if default world gen is invalid",
  },
];

/** Bordered Slate panel with a SectionHeader and an optional description. */
function Panel({
  id,
  title,
  description,
  className,
  children,
}: {
  id?: string;
  title: string;
  description?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className={cn("space-y-4 rounded-md border border-border p-4", className)}>
      <div className="space-y-1">
        <SectionHeader>{title}</SectionHeader>
        {description && <p className="text-xs text-muted-foreground">{description}</p>}
      </div>
      {children}
    </section>
  );
}

/** Switch with its label (and optional hint) on the left, tied together via htmlFor/id. */
function SwitchRow({
  id,
  label,
  hint,
  mono,
  checked,
  onCheckedChange,
}: {
  id: string;
  label: string;
  hint?: string;
  mono?: boolean;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0 space-y-0.5">
        <Label htmlFor={id} className={cn(mono && "font-mono text-xs")}>
          {label}
        </Label>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
    </div>
  );
}

function ConflictNote({ name }: { name: string }) {
  return (
    <p className="flex items-center gap-1 text-xs text-destructive">
      <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
      In use by {name}
    </p>
  );
}

export interface ServerSettingsEditorRef {
  save: () => void;
  isSaving: boolean;
}

interface ServerSettingsEditorProps {
  noFooter?: boolean;
  onSaveStateChange?: (isSaving: boolean) => void;
}

const ServerSettingsEditorBase = forwardRef(function ServerSettingsEditor(
  { noFooter, onSaveStateChange }: ServerSettingsEditorProps,
  ref: ForwardedRef<ServerSettingsEditorRef | null>,
) {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const setAutoRestart = useSetAutoRestart();
  const activeInstance = settings?.active_instance ?? "";
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saveMsg, setSaveMsg] = useState("");
  const currentGamePort = settings?.instance_ports?.[activeInstance]?.game ?? 5520;
  const currentWebPort =
    settings?.instance_ports?.[activeInstance]?.webserver ?? currentGamePort + 100;
  const [gamePort, setGamePort] = useState(String(currentGamePort));
  const [webserverPort, setWebserverPort] = useState(String(currentWebPort));
  const [portConflict, setPortConflict] = useState<string | null>(null);
  const [webPortConflict, setWebPortConflict] = useState<string | null>(null);
  const portCheckRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const webPortCheckRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const instanceSettings = useMemo((): InstanceServerSettings => {
    const all = settings?.instance_server_settings ?? {};
    return all[activeInstance] ?? {};
  }, [settings?.instance_server_settings, activeInstance]);

  const hasExplicitInstanceSettings = Boolean(
    activeInstance &&
      settings?.instance_server_settings &&
      activeInstance in settings.instance_server_settings,
  );

  const parsed = useMemo(
    () => parseStartupArgs(instanceSettings.startup_args ?? [], hasExplicitInstanceSettings),
    [instanceSettings.startup_args, hasExplicitInstanceSettings],
  );

  const [ramUseCustom, setRamUseCustom] = useState(
    instanceSettings.ram_min_gb != null || instanceSettings.ram_max_gb != null,
  );
  const [ramMin, setRamMin] = useState(String(instanceSettings.ram_min_gb ?? 4));
  const [ramMax, setRamMax] = useState(String(instanceSettings.ram_max_gb ?? 8));
  const [form, setForm] = useState<ParsedArgs>(parsed);
  const [startOnLaunch, setStartOnLaunch] = useState(instanceSettings.start_on_launch === true);
  const [saveWindow, setSaveWindow] = useState(
    instanceSettings.stop_timeout_seconds != null
      ? String(instanceSettings.stop_timeout_seconds)
      : "",
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the fields it reads plus the instance, so an immediate auto-restart toggle (settings refetch) does not wipe unsaved edits
  useEffect(() => {
    const hasRam = instanceSettings.ram_min_gb != null || instanceSettings.ram_max_gb != null;
    setRamUseCustom(hasRam);
    setRamMin(String(instanceSettings.ram_min_gb ?? 4));
    setRamMax(String(instanceSettings.ram_max_gb ?? 8));
    setForm(parsed);
    setStartOnLaunch(instanceSettings.start_on_launch === true);
    setSaveWindow(
      instanceSettings.stop_timeout_seconds != null
        ? String(instanceSettings.stop_timeout_seconds)
        : "",
    );
  }, [
    activeInstance,
    instanceSettings.ram_min_gb,
    instanceSettings.ram_max_gb,
    instanceSettings.start_on_launch,
    instanceSettings.stop_timeout_seconds,
    parsed,
  ]);

  useEffect(() => {
    const gp = settings?.instance_ports?.[activeInstance]?.game ?? 5520;
    const wp = settings?.instance_ports?.[activeInstance]?.webserver ?? gp + 100;
    setGamePort(String(gp));
    setWebserverPort(String(wp));
    setPortConflict(null);
    setWebPortConflict(null);
  }, [activeInstance, settings?.instance_ports]);

  const checkPortInUse = useCallback(
    (portNum: number, setConflict: (v: string | null) => void) => {
      if (portNum < 1 || portNum > 65535) {
        setConflict(null);
        return;
      }
      api<{ in_use: boolean; conflict_with?: string }>(
        `/api/port-check?port=${portNum}&exclude_instance=${encodeURIComponent(activeInstance)}`,
      )
        .then((r) => {
          setConflict(r.in_use && r.conflict_with ? r.conflict_with : null);
        })
        .catch(() => setConflict(null));
    },
    [activeInstance],
  );

  const handleGamePortChange = useCallback(
    (value: string) => {
      setGamePort(value);
      setPortConflict(null);
      if (portCheckRef.current) clearTimeout(portCheckRef.current);
      const num = parseInt(value, 10);
      if (Number.isNaN(num) || num < 1 || num > 65535) return;
      portCheckRef.current = setTimeout(() => checkPortInUse(num, setPortConflict), 400);
    },
    [checkPortInUse],
  );

  const handleWebserverPortChange = useCallback(
    (value: string) => {
      setWebserverPort(value);
      setWebPortConflict(null);
      if (webPortCheckRef.current) clearTimeout(webPortCheckRef.current);
      const num = parseInt(value, 10);
      if (Number.isNaN(num) || num < 1 || num > 65535) return;
      webPortCheckRef.current = setTimeout(() => checkPortInUse(num, setWebPortConflict), 400);
    },
    [checkPortInUse],
  );

  const handleSave = useCallback(() => {
    if (!activeInstance) return;
    const saveWindowParsed = parseSaveWindow(saveWindow);
    if (!saveWindowParsed.ok) {
      setSaveMsg(`Error: ${saveWindowParsed.error}`);
      return;
    }
    const startup_args = buildStartupArgs(form);
    const gp = parseInt(gamePort, 10);
    const wp = parseInt(webserverPort, 10);
    const validGamePort = Number.isInteger(gp) && gp >= 1 && gp <= 65535 ? gp : undefined;
    const validWebPort = Number.isInteger(wp) && wp >= 1 && wp <= 65535 ? wp : undefined;
    updateSettings.mutate(
      {
        instance_name: activeInstance,
        instance_server_settings: {
          ram_min_gb: ramUseCustom ? parseInt(ramMin, 10) || null : null,
          ram_max_gb: ramUseCustom ? parseInt(ramMax, 10) || null : null,
          startup_args,
          start_on_launch: startOnLaunch,
          stop_timeout_seconds: saveWindowParsed.seconds,
        },
        ...(validGamePort !== undefined && { game_port: validGamePort }),
        ...(validWebPort !== undefined && { webserver_port: validWebPort }),
      },
      {
        onSuccess: () => {
          setSaveMsg("Server settings saved");
          setTimeout(() => setSaveMsg(""), 3000);
        },
        onError: (err) => {
          setSaveMsg(`Error: ${(err as Error).message}`);
        },
      },
    );
  }, [
    activeInstance,
    form,
    gamePort,
    webserverPort,
    ramMin,
    ramMax,
    ramUseCustom,
    startOnLaunch,
    saveWindow,
    updateSettings,
  ]);

  useImperativeHandle(ref, () => ({ save: handleSave, isSaving: updateSettings.isPending }), [
    handleSave,
    updateSettings.isPending,
  ]);

  useEffect(() => {
    onSaveStateChange?.(updateSettings.isPending);
  }, [updateSettings.isPending, onSaveStateChange]);

  const effectiveArgs = useMemo(() => {
    type Arg = { text: string; required?: boolean; tooltip?: string };
    const parts: Arg[] = [];
    if (ramUseCustom) {
      const min = parseInt(ramMin, 10) || 4;
      const max = parseInt(ramMax, 10) || 8;
      parts.push({ text: `-Xms${min}G` }, { text: `-Xmx${max}G` });
    }
    parts.push(
      { text: "--assets", required: true, tooltip: "Asset directory (default: ..\\HytaleAssets)" },
      { text: form.assetsPath.trim() || "../Assets.zip", required: true },
    );
    const portNum = parseInt(gamePort, 10);
    const bindPort = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 5520;
    parts.push(
      { text: "--bind", required: true, tooltip: "Port to listen on (default: 0.0.0.0:5520)" },
      { text: `0.0.0.0:${bindPort}`, required: true },
    );
    parts.push({
      text: "--accept-early-plugins",
      required: true,
      tooltip: "Loading early plugins is unsupported and may cause stability issues.",
    });
    const userArgs = buildStartupArgs(form);
    userArgs.forEach((a) => parts.push({ text: a }));
    return parts;
  }, [ramUseCustom, ramMin, ramMax, gamePort, form]);

  const update = (updates: Partial<ParsedArgs>) => setForm((f) => ({ ...f, ...updates }));

  if (!activeInstance) {
    return (
      <p className="text-xs text-muted-foreground py-2">
        Select an instance to configure server settings.
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <SectionHeader
        icon={Server}
        trailing={
          <Tooltip>
            <TooltipTrigger asChild>
              <Info
                className="h-3.5 w-3.5 cursor-help text-muted-foreground"
                aria-label="About server settings"
              />
            </TooltipTrigger>
            <TooltipContent className="max-w-xs">
              These settings apply to the Java process and startup arguments. Changes take effect
              after restarting the server.
            </TooltipContent>
          </Tooltip>
        }
      >
        Server settings
      </SectionHeader>

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Panel title="Startup & memory">
          <SwitchRow
            id="start-on-launch"
            label="Start when the manager opens"
            hint="Once per launch, also when the manager starts with your computer."
            checked={startOnLaunch}
            onCheckedChange={setStartOnLaunch}
          />
          <SwitchRow
            id="auto-restart"
            label="Restart after a crash"
            hint="Brings this server back up on its own. Applies immediately; turning it off also cancels a pending restart."
            checked={instanceSettings.auto_restart !== false}
            onCheckedChange={(enabled) =>
              activeInstance && setAutoRestart.mutate({ instance: activeInstance, enabled })
            }
          />
          <SaveWindowField
            value={saveWindow}
            onChange={setSaveWindow}
            savedSeconds={instanceSettings.stop_timeout_seconds ?? null}
          />
          <SwitchRow
            id="ram-custom"
            label="Custom RAM limits"
            hint={ramUseCustom ? "Custom -Xms / -Xmx." : "Auto (Java default)."}
            checked={ramUseCustom}
            onCheckedChange={setRamUseCustom}
          />
          {ramUseCustom && (
            <div className="grid gap-3 sm:grid-cols-2">
              <FormRow htmlFor="ram-min" label="Min (GB)">
                <Input
                  id="ram-min"
                  type="number"
                  min={1}
                  max={128}
                  value={ramMin}
                  onChange={(e) => setRamMin(e.target.value)}
                  className="h-8"
                  placeholder="4"
                />
              </FormRow>
              <FormRow htmlFor="ram-max" label="Max (GB)">
                <Input
                  id="ram-max"
                  type="number"
                  min={1}
                  max={128}
                  value={ramMax}
                  onChange={(e) => setRamMax(e.target.value)}
                  className="h-8"
                  placeholder="8"
                />
              </FormRow>
            </div>
          )}
        </Panel>

        <Panel title="Network">
          <div className="grid gap-3 sm:grid-cols-2">
            <FormRow
              htmlFor="game-port"
              label="Bind port (--bind)"
              hint="Game server port (default: 5520)"
            >
              <Input
                id="game-port"
                type="number"
                min={1}
                max={65535}
                value={gamePort}
                onChange={(e) => handleGamePortChange(e.target.value)}
                placeholder="5520"
                className="h-8 font-mono text-xs"
              />
              {portConflict && <ConflictNote name={portConflict} />}
            </FormRow>
            <FormRow
              htmlFor="webserver-port"
              label="Nitrado web port"
              hint="Nitrado WebServer BindPort (default: game + 100)"
            >
              <Input
                id="webserver-port"
                type="number"
                min={1}
                max={65535}
                value={webserverPort}
                onChange={(e) => handleWebserverPortChange(e.target.value)}
                placeholder="5620"
                className="h-8 font-mono text-xs"
              />
              {webPortConflict && <ConflictNote name={webPortConflict} />}
            </FormRow>
          </div>
        </Panel>

        <Panel
          title="Startup arguments"
          description="Applied on restart."
          className="lg:col-span-2"
        >
          <div className="rounded-md border border-border bg-muted/30 px-3 py-2 font-mono text-xs">
            <div className="mb-1 text-muted-foreground">Effective arguments:</div>
            <div className="flex flex-wrap gap-x-2 gap-y-0.5">
              {effectiveArgs.map((arg, i) => {
                const tip = arg.tooltip ?? (arg.required ? "Required" : null);
                return tip ? (
                  <Tooltip key={i}>
                    <TooltipTrigger asChild>
                      <span className="cursor-help text-foreground/90">{arg.text}</span>
                    </TooltipTrigger>
                    <TooltipContent className="max-w-xs">{tip}</TooltipContent>
                  </Tooltip>
                ) : (
                  <span key={i} className="text-foreground/90">
                    {arg.text}
                  </span>
                );
              })}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            <FormRow
              htmlFor="assets-path"
              label="--assets"
              hint="Asset path (default: ..\HytaleAssets)"
            >
              <Input
                id="assets-path"
                value={form.assetsPath}
                onChange={(e) => update({ assetsPath: e.target.value })}
                placeholder="../Assets.zip"
                className="h-8 font-mono text-xs"
              />
            </FormRow>
            <FormRow htmlFor="auth-mode" label="--auth-mode" hint="Authentication mode">
              <Select
                value={form.authMode || "default"}
                onValueChange={(v) =>
                  update({ authMode: v === "default" ? "" : (v as ParsedArgs["authMode"]) })
                }
              >
                <SelectTrigger id="auth-mode" className="h-8">
                  <SelectValue placeholder="Default (authenticated)" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">Default (authenticated)</SelectItem>
                  <SelectItem value="authenticated">authenticated</SelectItem>
                  <SelectItem value="offline">offline</SelectItem>
                  <SelectItem value="insecure">insecure</SelectItem>
                </SelectContent>
              </Select>
            </FormRow>
            <FormRow htmlFor="owner-name" label="--owner-name" hint="Server owner display name">
              <Input
                id="owner-name"
                value={form.ownerName}
                onChange={(e) => update({ ownerName: e.target.value })}
                placeholder="Owner name (optional)"
                className="h-8 font-mono text-xs"
              />
            </FormRow>
          </div>
        </Panel>

        <Panel
          id="backup-settings"
          title="Hytale world backups"
          description="Automatic universe/world snapshots. Requires --backup-dir for both scheduled backups and the /backup console command. Defaults: every 30 min, 5 kept, 5 archived."
          className="lg:col-span-2"
        >
          <SwitchRow
            id="backup-enabled"
            label="--backup"
            mono
            checked={form.backup}
            onCheckedChange={(c) => update({ backup: c })}
          />
          {form.backup && (
            <div className="grid gap-3 sm:grid-cols-2">
              <FormRow
                htmlFor="backup-dir"
                label="--backup-dir"
                hint="Required for /backup. Path relative to Server/ folder."
              >
                <Input
                  id="backup-dir"
                  value={form.backupDir}
                  onChange={(e) => update({ backupDir: e.target.value })}
                  placeholder="backups"
                  className="h-8 font-mono text-xs"
                />
              </FormRow>
              <FormRow
                htmlFor="backup-frequency"
                label="--backup-frequency"
                hint="Minutes between backups (default: 30)"
              >
                <Input
                  id="backup-frequency"
                  type="number"
                  min={1}
                  value={form.backupFrequency}
                  onChange={(e) => update({ backupFrequency: e.target.value })}
                  className="h-8"
                />
              </FormRow>
              <FormRow
                htmlFor="backup-max-count"
                label="--backup-max-count"
                hint="Max backups to keep (default: 5)"
              >
                <Input
                  id="backup-max-count"
                  type="number"
                  min={1}
                  value={form.backupMaxCount}
                  onChange={(e) => update({ backupMaxCount: e.target.value })}
                  className="h-8"
                />
              </FormRow>
              <FormRow
                htmlFor="backup-archive-max-count"
                label="--backup-archive-max-count"
                hint="Max archived backups (default: 5)"
              >
                <Input
                  id="backup-archive-max-count"
                  type="number"
                  min={1}
                  value={form.backupArchiveMaxCount}
                  onChange={(e) => update({ backupArchiveMaxCount: e.target.value })}
                  className="h-8"
                />
              </FormRow>
            </div>
          )}
        </Panel>
      </div>

      <button
        type="button"
        onClick={() => setAdvancedOpen(!advancedOpen)}
        aria-expanded={advancedOpen}
        className="flex items-center gap-1.5 rounded-sm py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {advancedOpen ? (
          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
        )}
        Advanced
      </button>

      {advancedOpen && (
        <div className="space-y-4">
          <Panel
            title="Advanced flags"
            description="Rarely used options. Changes apply after restart."
          >
            <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
              {ADVANCED_FLAGS.map((f) => (
                <SwitchRow
                  key={f.key}
                  id={`adv-${f.flag.slice(2)}`}
                  label={f.flag}
                  hint={f.tip}
                  mono
                  checked={form[f.key]}
                  onCheckedChange={(c) => update({ [f.key]: c } as Partial<ParsedArgs>)}
                />
              ))}
            </div>
          </Panel>

          <Panel
            title="Token passthrough (automated auth)"
            description="For headless/automated deployments. Use all three together to skip manual OAuth."
          >
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              <FormRow
                htmlFor="owner-uuid"
                label="--owner-uuid"
                hint="Profile UUID. Must match the profile that created the tokens."
              >
                <Input
                  id="owner-uuid"
                  value={form.ownerUuid}
                  onChange={(e) => update({ ownerUuid: e.target.value })}
                  placeholder="Profile UUID"
                  className="h-8 font-mono text-xs"
                />
              </FormRow>
              <FormRow
                htmlFor="session-token"
                label="--session-token"
                hint="Pre-generated game session token"
              >
                <Input
                  id="session-token"
                  type="password"
                  value={form.sessionToken}
                  onChange={(e) => update({ sessionToken: e.target.value })}
                  placeholder="Session token"
                  className="h-8 font-mono text-xs"
                />
              </FormRow>
              <FormRow
                htmlFor="identity-token"
                label="--identity-token"
                hint="Pre-generated identity token"
              >
                <Input
                  id="identity-token"
                  type="password"
                  value={form.identityToken}
                  onChange={(e) => update({ identityToken: e.target.value })}
                  placeholder="Identity token"
                  className="h-8 font-mono text-xs"
                />
              </FormRow>
            </div>
          </Panel>

          <Panel title="Paths & custom arguments">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              <FormRow
                htmlFor="boot-command"
                label="--boot-command"
                hint="Run command on boot (executed synchronously)"
              >
                <Input
                  id="boot-command"
                  value={form.bootCommand}
                  onChange={(e) => update({ bootCommand: e.target.value })}
                  placeholder="Command"
                  className="h-8 font-mono text-xs"
                />
              </FormRow>
              <FormRow htmlFor="early-plugins" label="--early-plugins">
                <Input
                  id="early-plugins"
                  value={form.earlyPlugins}
                  onChange={(e) => update({ earlyPlugins: e.target.value })}
                  placeholder="Path"
                  className="h-8 font-mono text-xs"
                />
              </FormRow>
              <FormRow htmlFor="mods" label="--mods">
                <Input
                  id="mods"
                  value={form.mods}
                  onChange={(e) => update({ mods: e.target.value })}
                  placeholder="Additional mods directory"
                  className="h-8 font-mono text-xs"
                />
              </FormRow>
              <FormRow htmlFor="universe" label="--universe">
                <Input
                  id="universe"
                  value={form.universe}
                  onChange={(e) => update({ universe: e.target.value })}
                  placeholder="Path"
                  className="h-8 font-mono text-xs"
                />
              </FormRow>
              <FormRow htmlFor="world-gen" label="--world-gen">
                <Input
                  id="world-gen"
                  value={form.worldGen}
                  onChange={(e) => update({ worldGen: e.target.value })}
                  placeholder="World gen directory"
                  className="h-8 font-mono text-xs"
                />
              </FormRow>
              <FormRow
                htmlFor="transport"
                label="-t, --transport"
                hint="Transport type (default: QUIC)"
              >
                <Input
                  id="transport"
                  value={form.transport}
                  onChange={(e) => update({ transport: e.target.value })}
                  placeholder="QUIC"
                  className="h-8 font-mono text-xs"
                />
              </FormRow>
              <FormRow
                htmlFor="force-network-flush"
                label="--force-network-flush"
                hint="Force network flush (default: true)"
              >
                <Input
                  id="force-network-flush"
                  value={form.forceNetworkFlush}
                  onChange={(e) => update({ forceNetworkFlush: e.target.value })}
                  placeholder="true"
                  className="h-8 font-mono text-xs"
                />
              </FormRow>
              <FormRow htmlFor="custom-args" label="Custom arguments" className="xl:col-span-2">
                <Input
                  id="custom-args"
                  value={form.customRaw}
                  onChange={(e) => update({ customRaw: e.target.value })}
                  placeholder="e.g. --some-arg value"
                  className="h-8 font-mono text-xs"
                />
              </FormRow>
            </div>
          </Panel>
        </div>
      )}

      {!noFooter && (
        <div className="flex items-center justify-between gap-3 pt-1">
          <span
            className={cn(
              "text-xs",
              saveMsg.startsWith("Error") ? "text-destructive" : "text-muted-foreground",
            )}
            role="status"
          >
            {saveMsg || "Changes apply after restart"}
          </span>
          <Button
            size="sm"
            variant="outline"
            onClick={handleSave}
            disabled={updateSettings.isPending}
          >
            {updateSettings.isPending ? "Saving..." : "Save server settings"}
          </Button>
        </div>
      )}
    </div>
  );
});

export { ServerSettingsEditorBase as ServerSettingsEditor };
