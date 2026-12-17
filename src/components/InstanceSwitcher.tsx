import { ChevronDown, FolderInput, Plus, Search, Server, Settings2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useInstances, useSetActiveInstance } from "@/api/hooks/useInstances";
import { useServerStatus } from "@/api/hooks/useServer";
import { useSettings } from "@/api/hooks/useSettings";
import type { Instance, ServerStatus } from "@/api/types";
import { type ServerState, StatusGlyph, StatusIndicator } from "@/components/StatusIndicator";
import { Separator } from "@/components/ui/separator";
import { instanceStatusFromServerStatus, statusText, withPendingStart } from "@/lib/instanceStatus";
import { getStartPending, usePendingStartNames } from "@/lib/pendingStart";
import { cn } from "@/lib/utils";

interface InstanceSwitcherProps {
  onAddServer: () => void;
  onImportServer: () => void;
  onManageInstances: () => void;
  onBeforeInstanceChange?: () => boolean;
}

export function InstanceSwitcher({
  onAddServer,
  onImportServer,
  onManageInstances,
  onBeforeInstanceChange,
}: InstanceSwitcherProps) {
  const { data: instances } = useInstances();
  const { data: settings } = useSettings();
  const { data: serverStatus } = useServerStatus();
  usePendingStartNames(); // re-render when a start is requested (read in switcherStatus)
  const setActive = useSetActiveInstance();

  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const popoverRef = useRef<HTMLDivElement>(null);

  const activeInstance = settings?.active_instance || "";
  const activeEntry = (instances ?? []).find((i) => i.name === activeInstance);
  const count = instances?.length ?? 0;
  const hasMultiple = count >= 2;

  // Close on outside click
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    if (open) {
      document.addEventListener("mousedown", handleClick);
      return () => document.removeEventListener("mousedown", handleClick);
    }
  }, [open]);

  const filteredInstances = (instances ?? []).filter((inst) =>
    inst.name.toLowerCase().includes(search.toLowerCase().trim()),
  );

  const handleSelectInstance = (name: string) => {
    if (name === activeInstance) {
      setOpen(false);
      return;
    }
    if (onBeforeInstanceChange && !onBeforeInstanceChange()) return;
    setActive.mutate(name);
    setOpen(false);
  };

  const closeThen = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };

  return (
    <div ref={popoverRef} className="relative">
      <SwitcherTrigger
        instance={activeEntry}
        count={count}
        serverStatus={serverStatus}
        open={open}
        showChevron={hasMultiple}
        onClick={() => setOpen(!open)}
      />

      {open && (
        <InstancePopoverContent
          filteredInstances={filteredInstances}
          activeInstance={activeInstance}
          serverStatus={serverStatus}
          onSelect={handleSelectInstance}
          onAddServer={closeThen(onAddServer)}
          onImportServer={closeThen(onImportServer)}
          onManageInstances={closeThen(onManageInstances)}
          search={search}
          onSearchChange={setSearch}
          // Single instance: only Add / Import / Manage.
          showSearch={hasMultiple}
          showInstanceList={hasMultiple}
        />
      )}
    </div>
  );
}

/** State and text for one instance; an instance with no server files yet reads "Not installed". */
function switcherStatus(
  inst: Instance,
  serverStatus: ServerStatus | undefined,
): { state: ServerState; text: string; countdownSeconds?: number | null } {
  if (!inst.installed) return { state: "warning", text: "Not installed" };
  // Re-rendered through usePendingStartNames in InstanceSwitcher.
  const s = withPendingStart(
    instanceStatusFromServerStatus(serverStatus, inst.name),
    getStartPending(inst.name) !== undefined,
  );
  return { ...s, text: statusText(s.state, s.countdownSeconds) };
}

/** Active server as a panel (mockup A): status shape, name, "Running · Port 5520 · 4 instances". */
function SwitcherTrigger({
  instance,
  count,
  serverStatus,
  open,
  showChevron,
  onClick,
}: {
  instance: Instance | undefined;
  count: number;
  serverStatus: ServerStatus | undefined;
  open: boolean;
  showChevron: boolean;
  onClick: () => void;
}) {
  const status = instance ? switcherStatus(instance, serverStatus) : null;
  const detail = [
    status?.text ?? null,
    instance?.game_port ? `Port ${instance.game_port}` : null,
    count >= 2 ? `${count} instances` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={open}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-md border border-input bg-card px-2.5 py-2 text-left transition-colors",
        "hover:bg-accent",
        open && "bg-accent",
      )}
    >
      {status ? (
        <StatusGlyph state={status.state} />
      ) : (
        <Server aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
      )}
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 text-sm leading-tight font-extrabold">
          {instance ? instance.name : "No instance"}
        </p>
        {detail && (
          <p className="truncate text-[11.5px] leading-4 text-muted-foreground tabular-nums">
            {detail}
          </p>
        )}
      </div>
      {showChevron && (
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "h-4 w-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
        />
      )}
    </button>
  );
}

function InstancePopoverContent({
  filteredInstances,
  activeInstance,
  serverStatus,
  onSelect,
  onAddServer,
  onImportServer,
  onManageInstances,
  search,
  onSearchChange,
  showSearch = true,
  showInstanceList = true,
}: {
  filteredInstances: Instance[];
  activeInstance: string;
  serverStatus: ServerStatus | undefined;
  onSelect: (name: string) => void;
  onAddServer: () => void;
  onImportServer: () => void;
  onManageInstances: () => void;
  search: string;
  onSearchChange: (v: string) => void;
  showSearch?: boolean;
  showInstanceList?: boolean;
}) {
  const actionClass =
    "flex w-full items-center gap-2 rounded-sm px-2.5 py-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";
  return (
    <div className="absolute top-full right-0 left-0 z-50 mt-1 rounded-md border border-input bg-popover p-0 shadow-lg">
      {/* Search */}
      {showSearch && (
        <div className="border-b border-border p-2">
          <div className="relative">
            <Search
              aria-hidden="true"
              className="absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <input
              type="text"
              placeholder="Search instances…"
              aria-label="Search instances"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              className="w-full rounded-sm border border-input bg-background py-1.5 pr-3 pl-8 text-sm placeholder:text-muted-foreground focus:border-ring focus:outline-hidden"
            />
          </div>
        </div>
      )}

      {/* Instance list */}
      {showInstanceList && (
        <div className="max-h-[220px] overflow-y-auto p-1">
          {filteredInstances.length > 0 ? (
            filteredInstances.map((inst) => {
              const status = switcherStatus(inst, serverStatus);
              const isActive = inst.name === activeInstance;
              return (
                <button
                  type="button"
                  key={inst.name}
                  onClick={() => onSelect(inst.name)}
                  aria-current={isActive ? "true" : undefined}
                  className={cn(
                    "flex w-full items-start gap-2 rounded-sm px-2.5 py-2 text-left text-sm transition-colors",
                    isActive
                      ? "bg-accent text-foreground"
                      : "text-popover-foreground hover:bg-accent/60",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-3 font-semibold">{inst.name}</p>
                    <p className="flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted-foreground">
                      <StatusIndicator
                        state={status.state}
                        label={status.text}
                        className="text-[11px]"
                      />
                      {inst.installed && <span>· v{inst.version}</span>}
                    </p>
                  </div>
                </button>
              );
            })
          ) : (
            <p className="px-3 py-4 text-center text-sm text-muted-foreground">
              No instances match
            </p>
          )}
        </div>
      )}

      {(showSearch || showInstanceList) && <Separator />}

      {/* Bottom actions */}
      <div className="p-1">
        <button type="button" onClick={onAddServer} className={actionClass}>
          <Plus aria-hidden="true" className="h-3.5 w-3.5" />
          Add new
        </button>
        <button type="button" onClick={onImportServer} className={actionClass}>
          <FolderInput aria-hidden="true" className="h-3.5 w-3.5" />
          Import existing
        </button>
        <button type="button" onClick={onManageInstances} className={actionClass}>
          <Settings2 aria-hidden="true" className="h-3.5 w-3.5" />
          Manage instances…
        </button>
      </div>
    </div>
  );
}
