import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Eye,
  RefreshCw,
  Shield,
  Zap,
} from "lucide-react";
import React, { useEffect, useState } from "react";
import { toast } from "sonner";
import { api } from "@/api/client";
import { useAppInfo, useLocalIp, usePublicIp } from "@/api/hooks/useInfo";
import { useInstances } from "@/api/hooks/useInstances";
import { EmptyState } from "@/components/common/EmptyState";
import { PageHeader } from "@/components/common/PageHeader";
import { SectionHeader } from "@/components/common/SectionHeader";
import { StatusIndicator } from "@/components/StatusIndicator";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

const GAME_PORT_DEFAULT = 5520;
const NITRADO_OFFSET = 100;

function Copyable({
  text,
  children,
  className,
  tooltipLabel,
}: {
  text: string;
  children: React.ReactNode;
  className?: string;
  tooltipLabel?: string;
}) {
  const [copied, setCopied] = useState(false);
  const doCopy = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation?.();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 800);
      toast.success("Copied");
    } catch {
      toast.error("Failed to copy");
    }
  };
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={doCopy}
          className={cn(
            "cursor-pointer rounded-sm transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            className,
          )}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{copied ? "Copied" : (tooltipLabel ?? "Copy")}</TooltipContent>
    </Tooltip>
  );
}

function isPrivateOrCgnat(ip: string): "private" | "cgnat" | false {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some(isNaN)) return false;
  if (parts[0] === 10) return "private";
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return "private";
  if (parts[0] === 192 && parts[1] === 168) return "private";
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return "cgnat";
  return false;
}

type FirewallStatusLabel = "Allowed" | "Blocked" | "Partially allowed" | "Unknown";

// Linux: firewall rules can't be read without root, so a port is either
// known to be open (true) or unknown (null). Never "blocked".
type FirewallInfo = {
  firewall: "ufw" | "firewalld" | "none" | "windows";
  active: boolean | null;
  ports: Record<string, boolean | null>;
};

function describeFirewall(info: FirewallInfo | null): string {
  if (!info) return "Checking…";
  if (info.firewall === "firewalld")
    return info.active ? "firewalld active" : "firewalld not running";
  if (info.firewall === "ufw")
    return info.active
      ? "ufw active"
      : info.active === false
        ? "ufw inactive"
        : "ufw installed (state unknown)";
  return "No managed firewall found";
}
function Panel({ id, children }: { id?: string; children: React.ReactNode }) {
  return (
    <section id={id} className="rounded-md border border-border bg-card p-4">
      {children}
    </section>
  );
}

function Notice({ tone, children }: { tone: "warning" | "success"; children: React.ReactNode }) {
  const warning = tone === "warning";
  return (
    <div
      className={cn(
        "flex gap-2 rounded-sm border p-3 text-sm",
        warning
          ? "border-status-busy/35 bg-status-busy/10"
          : "border-status-running/35 bg-status-running/10",
      )}
    >
      {warning ? (
        <AlertTriangle className="h-4 w-4 shrink-0 text-status-busy" aria-hidden="true" />
      ) : (
        <Check className="h-4 w-4 shrink-0 text-status-running" aria-hidden="true" />
      )}
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export function PortForwardingView() {
  const { data: instances, isLoading } = useInstances();
  const { data: appInfo } = useAppInfo();
  const isWindows = appInfo?.platform === "win32";
  // macOS is neither: its firewall is per-app and the Linux commands don't apply.
  const isLinux = appInfo?.platform?.startsWith("linux") ?? false;
  const [firewallStatus, setFirewallStatus] = useState<Record<string, boolean>>({});
  const [linuxFirewall, setLinuxFirewall] = useState<FirewallInfo | null>(null);
  const [firewallChecking, setFirewallChecking] = useState(false);
  const [upnpRunning, setUpnpRunning] = useState(false);
  const [upnpResult, setUpnpResult] = useState<{
    results: Record<string, boolean>;
    discovery_ok: boolean;
  } | null>(null);
  const [showPublicIp, setShowPublicIp] = useState(false);
  const [, setUpnpStatus] = useState<{ available: boolean } | null>(null);
  const [routerExpanded, setRouterExpanded] = useState(false);
  const [addRulesRunning, setAddRulesRunning] = useState(false);
  const [addRulesResult, setAddRulesResult] = useState<{
    ok: boolean;
    added: number;
    message: string;
  } | null>(null);
  const [expandedInstance, setExpandedInstance] = useState<string | null>(null);

  const { data: localIpData } = useLocalIp();
  const { data: publicIpData } = usePublicIp(true);

  const instancesWithPorts = (instances ?? []).map((inst) => ({
    name: inst.name,
    gamePort: inst.game_port ?? GAME_PORT_DEFAULT,
    webserverPort: inst.webserver_port ?? (inst.game_port ?? GAME_PORT_DEFAULT) + NITRADO_OFFSET,
  }));

  const localIp = localIpData?.ip ?? "";
  const publicIp = publicIpData?.ok ? (publicIpData.ip ?? "") : "";
  const publicIpError = publicIpData && !publicIpData.ok;
  const publicIpWarning: "private" | "cgnat" | "unreachable" | null = publicIp
    ? isPrivateOrCgnat(publicIp) || null
    : publicIpError
      ? "unreachable"
      : null;

  const checkFirewall = async () => {
    if (instancesWithPorts.length === 0) return;
    const portsParam = instancesWithPorts
      .flatMap((i) => [`${i.gamePort}:UDP`, `${i.webserverPort}:TCP`])
      .join(",");
    setFirewallChecking(true);
    try {
      if (isWindows) {
        const status = await api<Record<string, boolean>>(
          `/api/firewall-status?ports=${encodeURIComponent(portsParam)}`,
        );
        setFirewallStatus(status);
      } else if (isLinux) {
        const info = await api<FirewallInfo>(
          `/api/firewall-info?ports=${encodeURIComponent(portsParam)}`,
        );
        setLinuxFirewall(info);
        setFirewallStatus(
          Object.fromEntries(Object.entries(info.ports).map(([k, v]) => [k, v === true])),
        );
      }
    } catch {
      setFirewallStatus({});
    } finally {
      setFirewallChecking(false);
    }
  };

  const portsKey =
    instances
      ?.map(
        (i) =>
          `${i.name}-${i.game_port ?? GAME_PORT_DEFAULT}-${i.webserver_port ?? (i.game_port ?? GAME_PORT_DEFAULT) + NITRADO_OFFSET}`,
      )
      .join("|") ?? "";
  useEffect(() => {
    if (appInfo && instancesWithPorts.length > 0) checkFirewall();
  }, [portsKey, appInfo?.platform]);

  useEffect(() => {
    if (instancesWithPorts.length > 0) {
      api<{ available: boolean }>("/api/upnp/status")
        .then(setUpnpStatus)
        .catch(() => setUpnpStatus({ available: false }));
    } else {
      setUpnpStatus(null);
    }
  }, [portsKey]);

  const isAllowed = (port: number, protocol: string) =>
    firewallStatus[`${port}:${protocol}`] === true;

  const getFirewallStatusLabel = (): FirewallStatusLabel => {
    if (instancesWithPorts.length === 0) return "Unknown";
    const hasData = Object.keys(firewallStatus).length > 0;
    if (!hasData) return "Unknown";
    const all = instancesWithPorts.every(
      (i) => isAllowed(i.gamePort, "UDP") && isAllowed(i.webserverPort, "TCP"),
    );
    const any = instancesWithPorts.some(
      (i) => isAllowed(i.gamePort, "UDP") || isAllowed(i.webserverPort, "TCP"),
    );
    if (all) return "Allowed";
    if (!any) return "Blocked";
    return "Partially allowed";
  };

  const tryUpnp = async () => {
    if (instancesWithPorts.length === 0) return;
    const ports = instancesWithPorts.flatMap((i) => [
      { port: i.gamePort, protocol: "UDP" as const },
      { port: i.webserverPort, protocol: "TCP" as const },
    ]);
    setUpnpRunning(true);
    setUpnpResult(null);
    try {
      const res = await api<{ results: Record<string, boolean>; discovery_ok: boolean }>(
        "/api/upnp/forward",
        {
          method: "POST",
          body: JSON.stringify({ ports }),
        },
      );
      setUpnpResult(res);
      if (res.discovery_ok) setUpnpStatus({ available: true });
    } catch {
      setUpnpResult({ results: {}, discovery_ok: false });
    } finally {
      setUpnpRunning(false);
    }
  };

  const addFirewallRules = async () => {
    if (instancesWithPorts.length === 0) return;
    setAddRulesRunning(true);
    setAddRulesResult(null);
    try {
      const rules = instancesWithPorts.flatMap((inst) => [
        { name: `Hytale - ${inst.name} (Game)`, port: inst.gamePort, protocol: "UDP" },
        { name: `Hytale - ${inst.name} (Web)`, port: inst.webserverPort, protocol: "TCP" },
      ]);
      const res = await api<{ ok: boolean; added: number; message: string }>(
        "/api/firewall/add-rules",
        {
          method: "POST",
          body: JSON.stringify({ rules }),
        },
      );
      setAddRulesResult(res);
      if (res.added > 0) checkFirewall();
    } catch {
      setAddRulesResult({ ok: false, added: 0, message: "Request failed" });
    } finally {
      setAddRulesRunning(false);
    }
  };

  const firstGamePort = instancesWithPorts[0]?.gamePort ?? GAME_PORT_DEFAULT;
  const firstWebPort = instancesWithPorts[0]?.webserverPort ?? firstGamePort + NITRADO_OFFSET;

  const firewallLabel = getFirewallStatusLabel();
  const publicIpWarningText =
    publicIpWarning === "cgnat"
      ? "Your ISP may be using CGNAT. Port forwarding will not work unless you get a public IPv4 or use a tunnel."
      : publicIpWarning === "unreachable"
        ? "Could not fetch public IP. Port forwarding may still work – try connecting from outside your network."
        : "Public IP is private – you may be behind NAT. Router forwarding required.";

  const addRulesButton = (
    <Button
      variant="default"
      onClick={addFirewallRules}
      disabled={addRulesRunning || instancesWithPorts.length === 0}
    >
      {addRulesRunning ? "Adding…" : "Add rules automatically"}
    </Button>
  );
  const upnpButton = (
    <Button
      variant={isWindows ? "outline" : "default"}
      size={isWindows ? "sm" : "default"}
      onClick={tryUpnp}
      disabled={upnpRunning || instancesWithPorts.length === 0}
    >
      {upnpRunning ? "Trying…" : "Try UPnP"}
    </Button>
  );
  const navLink =
    "rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <div className="flex h-full flex-col">
      <div className="flex-1 overflow-y-auto">
        <div className="page-wrap space-y-4 px-6 py-5">
          <PageHeader title="Port Forwarding" actions={isWindows ? addRulesButton : upnpButton} />
          <p className="text-sm text-muted-foreground">
            {isWindows
              ? "Allow players to connect by forwarding ports on your router and opening them in Windows Firewall."
              : "Allow players to connect by forwarding ports on your router and opening them in your system firewall (e.g. ufw on Linux)."}
          </p>
          <nav className="flex items-center gap-2 text-sm" aria-label="Progress">
            <a href="#share-info" className={cn(navLink, "font-medium text-foreground")}>
              Share info
            </a>
            <span className="text-faint" aria-hidden="true">
              ›
            </span>
            <a
              href="#firewall"
              className={cn(navLink, "text-muted-foreground hover:text-foreground")}
            >
              Firewall
            </a>
            <span className="text-faint" aria-hidden="true">
              ›
            </span>
            <a
              href="#router"
              className={cn(navLink, "text-muted-foreground hover:text-foreground")}
            >
              Router
            </a>
            <span className="text-faint" aria-hidden="true">
              ›
            </span>
            <a
              href="#verify"
              className={cn(navLink, "text-muted-foreground hover:text-foreground")}
            >
              Verify
            </a>
          </nav>

          <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            {/* Left column: status and checks */}
            <div className="min-w-0 space-y-4">
              <Panel id="share-info">
                <SectionHeader>Your IP addresses</SectionHeader>
                <div className="mt-3 space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm text-muted-foreground">Local IP</span>
                    {localIp ? (
                      <Copyable text={localIp} className="flex items-center gap-1.5">
                        <code className="rounded-sm bg-muted px-2 py-1 font-mono text-sm">
                          {localIp}
                        </code>
                        <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                      </Copyable>
                    ) : (
                      <span className="text-sm text-muted-foreground">Detecting…</span>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm text-muted-foreground">Public IP</span>
                    {showPublicIp ? (
                      <div className="flex items-center gap-2">
                        {publicIp ? (
                          <div className="flex items-center gap-1.5">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 w-7 p-0"
                              onClick={() => setShowPublicIp(false)}
                              title="Hide public IP"
                            >
                              <Eye className="h-3.5 w-3.5 text-muted-foreground" />
                            </Button>
                            <Copyable text={publicIp} className="flex items-center gap-1.5">
                              <code className="rounded-sm bg-muted px-2 py-1 font-mono text-sm">
                                {publicIp}
                              </code>
                              <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                            </Copyable>
                          </div>
                        ) : publicIpError ? (
                          <StatusIndicator state="warning" label="Failed" size="md" />
                        ) : (
                          <span className="text-sm text-muted-foreground">Loading…</span>
                        )}
                      </div>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1"
                        onClick={() => setShowPublicIp(true)}
                      >
                        <Eye className="h-3.5 w-3.5" />
                        Reveal
                      </Button>
                    )}
                  </div>
                  {localIp && (
                    <div className="space-y-2 border-t border-border pt-3">
                      <SectionHeader>Connection strings</SectionHeader>
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs text-muted-foreground">LAN</span>
                          <Copyable
                            text={`${localIp}:${firstGamePort}`}
                            className="flex items-center gap-1"
                          >
                            <code className="rounded-sm bg-muted px-2 py-0.5 font-mono text-xs">
                              {localIp}:{firstGamePort}
                            </code>
                            <Copy className="h-3 w-3 text-muted-foreground" />
                          </Copyable>
                        </div>
                        {publicIp ? (
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs text-muted-foreground">WAN</span>
                            {showPublicIp ? (
                              <div className="flex items-center gap-1.5">
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-6 w-6 shrink-0 p-0"
                                  onClick={() => setShowPublicIp(false)}
                                  title="Hide public IP"
                                >
                                  <Eye className="h-3 w-3 text-muted-foreground" />
                                </Button>
                                <Copyable
                                  text={`${publicIp}:${firstGamePort}`}
                                  className="flex items-center gap-1"
                                >
                                  <code className="rounded-sm bg-muted px-2 py-0.5 font-mono text-xs">
                                    {publicIp}:{firstGamePort}
                                  </code>
                                  <Copy className="h-3 w-3 text-muted-foreground" />
                                </Copyable>
                              </div>
                            ) : (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-6 gap-1 text-xs"
                                onClick={() => setShowPublicIp(true)}
                              >
                                <Eye className="h-3 w-3" />
                                Reveal
                              </Button>
                            )}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  )}
                  {publicIpWarning && <Notice tone="warning">{publicIpWarningText}</Notice>}
                </div>
              </Panel>

              {/* Firewall – Windows (automatic) or Linux (manual ufw/iptables) */}
              <Panel id="firewall">
                <SectionHeader
                  icon={Shield}
                  trailing={
                    isLinux ? (
                      <div className="flex items-center gap-3">
                        <StatusIndicator
                          state={linuxFirewall?.active ? "running" : "stopped"}
                          label={describeFirewall(linuxFirewall)}
                        />
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={checkFirewall}
                          disabled={firewallChecking || instancesWithPorts.length === 0}
                        >
                          <RefreshCw
                            className={cn(
                              "mr-1.5 h-3.5 w-3.5",
                              firewallChecking && "motion-safe:animate-spin",
                            )}
                          />
                          Detect
                        </Button>
                      </div>
                    ) : isWindows ? (
                      <div className="flex items-center gap-3">
                        <StatusIndicator
                          state={
                            firewallLabel === "Allowed"
                              ? "running"
                              : firewallLabel === "Blocked"
                                ? "crashed"
                                : firewallLabel === "Partially allowed"
                                  ? "warning"
                                  : "stopped"
                          }
                          label={firewallLabel}
                        />
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={checkFirewall}
                          disabled={firewallChecking || instancesWithPorts.length === 0}
                        >
                          <RefreshCw
                            className={cn(
                              "mr-1.5 h-3.5 w-3.5",
                              firewallChecking && "motion-safe:animate-spin",
                            )}
                          />
                          Check
                        </Button>
                      </div>
                    ) : undefined
                  }
                >
                  {isWindows ? "Windows Firewall & ports per instance" : "Firewall (Linux)"}
                </SectionHeader>
                {isWindows && addRulesResult && (
                  <div className="mt-2">
                    <StatusIndicator
                      state={addRulesResult.ok ? "running" : "warning"}
                      label={addRulesResult.message}
                      size="md"
                      className="whitespace-normal font-medium"
                    />
                  </div>
                )}
                <div className="mt-3 space-y-4">
                  <p className="text-sm text-muted-foreground">
                    {isWindows ? (
                      <>
                        If the automatic process fails, you can Run PowerShell or Terminal{" "}
                        <span className="font-medium text-status-busy">as Administrator</span>.
                        <br />
                        Paste each command from the dropdowns below to allow the ports.
                      </>
                    ) : !isLinux ? (
                      <>
                        This app doesn&apos;t manage the macOS firewall. If it is on, allow incoming
                        connections for Java in System Settings, Network, Firewall.
                      </>
                    ) : (
                      <>
                        This app can&apos;t read or change your Linux firewall without root, so it
                        only shows commands. Run the set for your firewall in a terminal{" "}
                        <span className="font-medium text-status-busy">with sudo</span>
                        {linuxFirewall && linuxFirewall.firewall !== "none"
                          ? ` (detected: ${describeFirewall(linuxFirewall)})`
                          : " (no firewall manager detected; if your distro uses plain nftables or iptables, use the last set)"}
                        . If no firewall is active, nothing needs to be opened.
                      </>
                    )}
                  </p>

                  <div>
                    {isLoading ? (
                      <p className="text-sm text-muted-foreground">Loading…</p>
                    ) : instancesWithPorts.length === 0 ? (
                      <EmptyState title="No instances">Add a server first.</EmptyState>
                    ) : (
                      <div className="scrollbar-hide overflow-x-auto">
                        <table className="w-full table-fixed text-sm">
                          <thead>
                            <tr className="border-b border-border text-left text-[11px] font-extrabold uppercase tracking-[0.08em] text-muted-foreground">
                              <th className="w-8 py-2"></th>
                              <th className="py-2 pr-4">Instance</th>
                              <th className="py-2 pr-4">Game UDP</th>
                              <th className="py-2 pr-4">Web TCP</th>
                              <th className="py-2 pr-4">Firewall</th>
                            </tr>
                          </thead>
                          <tbody>
                            {instancesWithPorts.map((inst) => {
                              const expanded = expandedInstance === inst.name;
                              const gameAllowed = isAllowed(inst.gamePort, "UDP");
                              const webAllowed = isAllowed(inst.webserverPort, "TCP");
                              const hasFirewallData = Object.keys(firewallStatus).length > 0;
                              // Off Windows a port we can't see is "Unknown", never "Blocked".
                              const notAllowed: FirewallStatusLabel = isWindows
                                ? "Blocked"
                                : "Unknown";
                              const gameLabel: FirewallStatusLabel = hasFirewallData
                                ? gameAllowed
                                  ? "Allowed"
                                  : notAllowed
                                : "Unknown";
                              const webLabel: FirewallStatusLabel = hasFirewallData
                                ? webAllowed
                                  ? "Allowed"
                                  : notAllowed
                                : "Unknown";
                              const instFirewallDisplay =
                                gameLabel === webLabel ? gameLabel : `${gameLabel} / ${webLabel}`;
                              const windowsRules = [
                                `netsh advfirewall firewall add rule name="Hytale - ${inst.name} (Game)" dir=in action=allow protocol=UDP localport=${inst.gamePort}`,
                                `netsh advfirewall firewall add rule name="Hytale - ${inst.name} (Web)" dir=in action=allow protocol=TCP localport=${inst.webserverPort}`,
                              ];
                              const linuxGroups: {
                                id: string;
                                title: string;
                                note?: string;
                                rules: string[];
                              }[] = [
                                {
                                  id: "ufw",
                                  title: "ufw (Ubuntu, Debian, Mint)",
                                  rules: [
                                    `sudo ufw allow ${inst.gamePort}/udp comment "Hytale - ${inst.name} (Game)"`,
                                    `sudo ufw allow ${inst.webserverPort}/tcp comment "Hytale - ${inst.name} (Web)"`,
                                  ],
                                },
                                {
                                  id: "firewalld",
                                  title: "firewalld (Fedora, RHEL, openSUSE)",
                                  rules: [
                                    `sudo firewall-cmd --permanent --add-port=${inst.gamePort}/udp`,
                                    `sudo firewall-cmd --permanent --add-port=${inst.webserverPort}/tcp`,
                                    "sudo firewall-cmd --reload",
                                  ],
                                },
                                {
                                  id: "none",
                                  title: "nftables / iptables (no firewall manager)",
                                  note: "These rules are lost on reboot unless you save them with your distro's tool (for example netfilter-persistent or nft list ruleset). The nft line assumes an existing inet filter input chain.",
                                  rules: [
                                    `sudo iptables -A INPUT -p udp --dport ${inst.gamePort} -j ACCEPT`,
                                    `sudo iptables -A INPUT -p tcp --dport ${inst.webserverPort} -j ACCEPT`,
                                    `sudo nft add rule inet filter input udp dport ${inst.gamePort} accept`,
                                    `sudo nft add rule inet filter input tcp dport ${inst.webserverPort} accept`,
                                  ],
                                },
                              ];
                              // Detected firewall first; with none detected, ufw leads.
                              const detectedId = linuxFirewall?.firewall ?? "ufw";
                              const orderedGroups = [...linuxGroups].sort(
                                (a, b) => Number(b.id === detectedId) - Number(a.id === detectedId),
                              );
                              const allRules = isWindows
                                ? windowsRules.join("\n")
                                : orderedGroups[0].rules.join("\n");
                              const rulePairs = [
                                [windowsRules[0], gameAllowed],
                                [windowsRules[1], webAllowed],
                              ] as [string, boolean][];

                              return (
                                <React.Fragment key={inst.name}>
                                  <tr
                                    className="cursor-pointer border-b border-border hover:bg-muted/30"
                                    onClick={() => setExpandedInstance(expanded ? null : inst.name)}
                                  >
                                    <td className="py-2">
                                      {expanded ? (
                                        <ChevronDown className="h-4 w-4 text-muted-foreground" />
                                      ) : (
                                        <ChevronRight className="h-4 w-4 text-muted-foreground" />
                                      )}
                                    </td>
                                    <td className="py-2 pr-4 font-medium">{inst.name}</td>
                                    <td className="py-2 pr-4 font-mono tabular-nums">
                                      {inst.gamePort}
                                    </td>
                                    <td className="py-2 pr-4 font-mono tabular-nums">
                                      {inst.webserverPort}
                                    </td>
                                    {
                                      <td className="py-2 pr-4">
                                        <StatusIndicator
                                          state={
                                            gameLabel === "Allowed" && webLabel === "Allowed"
                                              ? "running"
                                              : gameLabel === "Blocked" && webLabel === "Blocked"
                                                ? "crashed"
                                                : gameLabel === "Blocked" || webLabel === "Blocked"
                                                  ? "warning"
                                                  : "stopped"
                                          }
                                          label={instFirewallDisplay}
                                          className="whitespace-normal font-semibold"
                                        />
                                      </td>
                                    }
                                  </tr>
                                  {expanded && (
                                    <tr>
                                      <td colSpan={5} className="bg-muted/20 px-4 py-4 align-top">
                                        <div className="min-w-0 overflow-hidden text-sm">
                                          <p className="mb-2 font-medium">
                                            Firewall rules for {inst.name}
                                          </p>
                                          {isLinux &&
                                            orderedGroups.map((group, gi) => (
                                              <div key={group.id} className="mb-3 space-y-2">
                                                <p className="text-xs font-medium text-muted-foreground">
                                                  {group.title}
                                                  {gi === 0 && linuxFirewall?.firewall === group.id
                                                    ? " – detected"
                                                    : ""}
                                                </p>
                                                {group.rules.map((cmd) => (
                                                  <Copyable
                                                    key={cmd}
                                                    text={cmd}
                                                    className="w-full min-w-0 max-w-full"
                                                  >
                                                    <div className="scrollbar-hide flex w-full min-w-0 items-center overflow-hidden rounded-sm border border-border bg-muted">
                                                      <span className="shrink-0 p-2 hover:bg-muted">
                                                        <Copy className="h-3.5 w-3.5" />
                                                      </span>
                                                      <pre className="scrollbar-hide min-w-0 flex-1 select-text overflow-x-auto whitespace-nowrap px-3 py-2 font-mono text-xs">
                                                        {cmd}
                                                      </pre>
                                                    </div>
                                                  </Copyable>
                                                ))}
                                                {group.note && (
                                                  <p className="text-xs text-muted-foreground">
                                                    {group.note}
                                                  </p>
                                                )}
                                              </div>
                                            ))}
                                          <div className="space-y-2">
                                            {isWindows &&
                                              rulePairs.map(([cmd, allowed], idx) => (
                                                <div
                                                  key={idx}
                                                  className="flex min-w-0 items-center gap-2"
                                                >
                                                  <Copyable
                                                    text={cmd}
                                                    tooltipLabel={
                                                      isWindows && allowed ? "Allowed" : undefined
                                                    }
                                                    className="w-full min-w-0 max-w-full"
                                                  >
                                                    <div
                                                      className={cn(
                                                        "scrollbar-hide flex w-full min-w-0 items-center overflow-hidden rounded-sm border transition-colors",
                                                        isWindows && allowed
                                                          ? "border-status-running/40 bg-status-running/10"
                                                          : "border-border bg-muted",
                                                      )}
                                                    >
                                                      <span
                                                        className={cn(
                                                          "shrink-0 p-2 transition-colors",
                                                          isWindows && allowed
                                                            ? "text-status-running"
                                                            : "hover:bg-muted",
                                                        )}
                                                      >
                                                        {isWindows && allowed ? (
                                                          <Check className="h-3.5 w-3.5" />
                                                        ) : (
                                                          <Copy className="h-3.5 w-3.5" />
                                                        )}
                                                      </span>
                                                      <pre className="scrollbar-hide min-w-0 flex-1 select-text overflow-x-auto whitespace-nowrap px-3 py-2 font-mono text-xs">
                                                        {cmd}
                                                      </pre>
                                                    </div>
                                                  </Copyable>
                                                </div>
                                              ))}
                                          </div>
                                          {(isWindows || isLinux) && (
                                            <Copyable text={allRules}>
                                              <Button
                                                variant="ghost"
                                                size="sm"
                                                className="mt-2 gap-2"
                                              >
                                                <Copy className="h-3.5 w-3.5" />
                                                {isWindows
                                                  ? "Copy all rules"
                                                  : `Copy ${orderedGroups[0].id === "none" ? "nftables / iptables" : orderedGroups[0].id} rules`}
                                              </Button>
                                            </Copyable>
                                          )}
                                        </div>
                                      </td>
                                    </tr>
                                  )}
                                </React.Fragment>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </div>
              </Panel>
            </div>

            {/* Right column: instructions */}
            <div className="min-w-0 space-y-4">
              <Panel>
                <SectionHeader>What to forward</SectionHeader>
                <table className="mt-3 w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-left text-[11px] font-extrabold uppercase tracking-[0.08em] text-muted-foreground">
                      <th className="pb-2 pr-4">Purpose</th>
                      <th className="pb-2 pr-4">Protocol</th>
                      <th className="pb-2 pr-4">Ext. port</th>
                      <th className="pb-2">Int. port</th>
                    </tr>
                  </thead>
                  <tbody className="text-foreground">
                    <tr className="border-b border-border">
                      <td className="py-2.5 pr-4">
                        <div className="flex flex-nowrap items-center gap-2">
                          <span>Game traffic</span>
                          <Badge
                            variant="secondary"
                            className="shrink-0 whitespace-nowrap text-[10px]"
                          >
                            Recommended
                          </Badge>
                        </div>
                      </td>
                      <td className="py-2.5 pr-4">UDP</td>
                      <td className="py-2.5 pr-4 font-mono tabular-nums">{firstGamePort}</td>
                      <td className="py-2.5 font-mono tabular-nums">{firstGamePort}</td>
                    </tr>
                    <tr className="border-b border-border">
                      <td className="py-2.5 pr-4">
                        <div className="flex flex-nowrap items-center gap-2">
                          <span>Web admin</span>
                          <Badge
                            variant="outline"
                            className="shrink-0 whitespace-nowrap text-[10px]"
                          >
                            Optional
                          </Badge>
                        </div>
                      </td>
                      <td className="py-2.5 pr-4">TCP</td>
                      <td className="py-2.5 pr-4 font-mono tabular-nums">{firstWebPort}</td>
                      <td className="py-2.5 font-mono tabular-nums">{firstWebPort}</td>
                    </tr>
                  </tbody>
                </table>
              </Panel>

              {/* UPnP – Router */}
              <Panel id="router">
                <SectionHeader icon={Zap} trailing={isWindows ? upnpButton : undefined}>
                  Try UPnP (automatic)
                </SectionHeader>
                <p className="mt-3 text-sm text-muted-foreground">
                  Ask your router to forward ports automatically via UPnP. Works only if UPnP is
                  enabled on your router.
                </p>
                <p className="mt-1 text-sm text-muted-foreground">
                  Results vary by router — if UPnP fails or players still cannot connect, use the
                  manual forwarding steps below.
                </p>
                {upnpResult && (
                  <div className="mt-3">
                    {upnpResult.discovery_ok ? (
                      <Notice tone="success">
                        Success – router port forwarding added. Allow these ports in your firewall
                        (step above).
                      </Notice>
                    ) : (
                      <Notice tone="warning">
                        Failed – enable UPnP on your router or use manual forwarding.
                        <p className="mt-1 text-xs text-muted-foreground">
                          No UPnP device found or router rejected the request. Only works if UPnP is
                          enabled on the router.
                        </p>
                      </Notice>
                    )}
                  </div>
                )}
              </Panel>

              {/* Verify external access */}
              <Panel id="verify">
                <SectionHeader>Verify external access</SectionHeader>
                <div className="mt-3 space-y-4">
                  <p className="text-sm text-muted-foreground">
                    Most port checker sites only test TCP. Your game port is UDP, so the only
                    reliable test is a real connection attempt from outside your network.
                  </p>

                  <div>
                    <p className="mb-1 font-medium text-foreground">UDP & TCP port checker</p>
                    <p className="mb-2 text-sm text-muted-foreground">
                      Test from multiple locations worldwide. Open or filtered = good; Connection
                      refused or timeout = port not reachable.
                    </p>
                    <p className="mb-2 text-xs text-status-busy">
                      Sharing your IP with external sites (or people you don't know) has privacy and
                      security risks.
                    </p>
                    {publicIp ? (
                      <div className="space-y-3">
                        <div className="space-y-2">
                          {(instancesWithPorts.length > 0
                            ? instancesWithPorts
                            : [
                                {
                                  name: "Game",
                                  gamePort: firstGamePort,
                                  webserverPort: firstWebPort,
                                },
                              ]
                          ).map((inst) => (
                            <div key={inst.name} className="flex flex-wrap items-center gap-2">
                              <span className="w-24 shrink-0 text-sm font-medium">{inst.name}</span>
                              <a
                                href={`https://check-host.net/check-udp?host=${encodeURIComponent(`${publicIp}:${inst.gamePort}`)}`}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex"
                              >
                                <Button variant="outline" size="sm" className="h-8 gap-1.5">
                                  <ExternalLink className="h-3 w-3" />
                                  UDP {inst.gamePort}
                                </Button>
                              </a>
                              <a
                                href={`https://check-host.net/check-tcp?host=${encodeURIComponent(`${publicIp}:${inst.webserverPort}`)}`}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex"
                              >
                                <Button variant="ghost" size="sm" className="h-8 gap-1.5">
                                  <ExternalLink className="h-3 w-3" />
                                  TCP {inst.webserverPort}
                                </Button>
                              </a>
                            </div>
                          ))}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          This program is not affiliated with check-host.net. Links open an external
                          third-party site.
                        </p>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm italic text-muted-foreground">
                          {publicIpError ? "Could not fetch public IP." : "Loading your public IP…"}
                        </p>
                        {publicIpError && (
                          <Button variant="ghost" size="sm" onClick={() => setShowPublicIp(true)}>
                            Retry
                          </Button>
                        )}
                      </div>
                    )}
                  </div>

                  <div>
                    <p className="mb-2 font-medium text-foreground">Best test: ask a friend</p>
                    <ol className="list-inside list-decimal space-y-1 text-sm text-muted-foreground">
                      <li>Start your server</li>
                      <li className="flex flex-wrap items-center gap-2 gap-y-1">
                        <span>Copy and send your public address:</span>
                        {showPublicIp ? (
                          publicIp ? (
                            <span className="inline-flex items-center gap-1.5">
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 w-7 shrink-0 p-0"
                                onClick={() => setShowPublicIp(false)}
                                title="Hide public IP"
                              >
                                <Eye className="h-3.5 w-3.5 text-muted-foreground" />
                              </Button>
                              <Copyable
                                text={`${publicIp}:${firstGamePort}`}
                                className="inline-flex items-center gap-1.5"
                              >
                                <code className="rounded-sm bg-muted px-2 py-1 font-mono text-sm">
                                  {publicIp}:{firstGamePort}
                                </code>
                                <Copy className="h-3.5 w-3.5" />
                              </Copyable>
                            </span>
                          ) : publicIpError ? (
                            <StatusIndicator state="warning" label="Failed" />
                          ) : (
                            <span className="italic">Loading…</span>
                          )
                        ) : (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="-ml-2 h-7 gap-1"
                            onClick={() => setShowPublicIp(true)}
                          >
                            <Eye className="h-3.5 w-3.5" />
                            Reveal
                          </Button>
                        )}
                      </li>
                      <li>Have a friend connect from a different network</li>
                      <li>If it works, you're done</li>
                    </ol>
                  </div>

                  {publicIpWarning && <Notice tone="warning">{publicIpWarningText}</Notice>}
                </div>
              </Panel>

              {/* Manual router – accordion */}
              <details
                className="group rounded-md border border-border bg-card"
                open={routerExpanded}
                onToggle={(e) => setRouterExpanded((e.target as HTMLDetailsElement).open)}
              >
                <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md px-4 py-3 text-sm font-medium hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <ChevronRight className="h-4 w-4 transition-transform group-open:rotate-90" />
                  Manual router setup
                </summary>
                <div className="px-4 pb-4 pt-1">
                  <ol className="list-inside list-decimal space-y-2 text-sm text-muted-foreground">
                    <li>
                      Find your local IP (see above) or run{" "}
                      <code className="rounded-sm bg-muted px-1 font-mono">
                        {isWindows ? "ipconfig" : "ip addr"}
                      </code>
                    </li>
                    <li>Open your router (e.g. 192.168.1.1)</li>
                    <li>Add UDP rule: game port → local IP</li>
                    <li>Add TCP rule: web port → local IP (optional)</li>
                    <li>Port shows open only when server is running</li>
                  </ol>
                </div>
              </details>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
