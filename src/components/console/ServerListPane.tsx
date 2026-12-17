import { useInstances, useSetActiveInstance } from "@/api/hooks/useInstances";
import { useSparklines } from "@/api/hooks/useMetrics";
import { useServerStatus } from "@/api/hooks/useServer";
import { useSettings } from "@/api/hooks/useSettings";
import type { Instance, ServerStatus } from "@/api/types";
import { StatusBadge } from "@/components/StatusBadge";
import { usePendingStartNames } from "@/lib/pendingStart";
import { cn } from "@/lib/utils";

type Variant = "ok" | "warning" | "error" | "info" | "neutral";

function instanceState(
  name: string,
  status: ServerStatus | undefined,
  startPending = false,
): { text: string; variant: Variant } {
  const run = status?.running_instances?.find((r) => r.name === name);
  if (run?.stopping || status?.stopping_elsewhere?.includes(name)) {
    return { text: "Stopping", variant: "warning" };
  }
  if (run) return { text: "Running", variant: "ok" };
  if (status?.update_in_progress === name) return { text: "Updating", variant: "info" };
  if (status?.auto_restart?.[name]?.restart_pending)
    return { text: "Restarting", variant: "warning" };
  const exit = status?.last_exits?.[name];
  if (exit && exit.exit_code !== 0) return { text: "Crashed", variant: "error" };
  if (startPending) return { text: "Starting", variant: "warning" };
  return { text: "Stopped", variant: "neutral" };
}

interface ServerListPaneProps {
  /** Asked before another server becomes active; return false to stay (unsaved config edits). */
  onBeforeInstanceChange?: () => boolean;
}

/** Left pane: every server with its status. Clicking one makes it the active instance. */
export function ServerListPane({ onBeforeInstanceChange }: ServerListPaneProps = {}) {
  const { data: instances } = useInstances();
  const { data: settings } = useSettings();
  const { data: status } = useServerStatus();
  // One request for the players of every instance; the series are not used here.
  const { data: spark } = useSparklines({ points: 1, window: 30 });
  const setActive = useSetActiveInstance();
  const pendingStarts = usePendingStartNames();
  const active = settings?.active_instance ?? "";

  const subline = (inst: Instance): string => {
    const run = status?.running_instances?.find((r) => r.name === inst.name);
    if (run) {
      const players = spark?.instances?.[inst.name]?.latest?.players;
      const parts = [`CPU ${Math.round(run.cpu_percent ?? 0)}%`];
      if (players !== null && players !== undefined) {
        parts.push(`${players} ${players === 1 ? "player" : "players"}`);
      }
      return parts.join(" · ");
    }
    return inst.installed ? `v${inst.version}` : "Not installed";
  };

  return (
    <nav aria-label="Servers" className="flex w-52 shrink-0 flex-col border-r bg-card">
      <h3 className="px-4 pt-3 pb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        Servers
      </h3>
      <ul className="min-h-0 flex-1 overflow-y-auto">
        {(instances ?? []).map((inst) => {
          const state = instanceState(inst.name, status, pendingStarts.has(inst.name));
          const isActive = inst.name === active;
          return (
            <li key={inst.name}>
              <button
                type="button"
                aria-current={isActive ? "true" : undefined}
                onClick={() => {
                  if (isActive) return;
                  if (onBeforeInstanceChange && !onBeforeInstanceChange()) return;
                  setActive.mutate(inst.name);
                }}
                className={cn(
                  "w-full border-l-2 border-b px-4 py-2.5 text-left transition-colors hover:bg-accent/50",
                  isActive ? "border-l-primary bg-accent/60" : "border-l-transparent",
                )}
              >
                <span className="block truncate text-sm font-semibold">{inst.name}</span>
                <span className="mt-1 flex items-center gap-2">
                  <StatusBadge text={state.text} variant={state.variant} />
                </span>
                <span className="mt-1 block truncate text-xs text-muted-foreground">
                  {subline(inst)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
