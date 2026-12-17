/**
 * Per-instance state for the status language (src/components/StatusIndicator.tsx),
 * read from one `/api/server/status` reading. Pure, so it is unit-tested.
 */
import type { ServerStatus } from "@/api/types";

export type ServerState =
  | "running"
  | "stopped"
  | "starting"
  | "stopping"
  /** A crashed server waiting for its automatic restart (optionally with a countdown). */
  | "restarting"
  | "crashed"
  | "update"
  /** Needs attention but isn't a crash, e.g. "Not installed". */
  | "warning"
  | "info";

export interface InstanceStatus {
  state: ServerState;
  /** Seconds until the crash auto-restart fires, when known. */
  countdownSeconds?: number | null;
}

/** Fields of `auto_restart[name]` read here (backend/services/autorestart.py `_crash_payload`). */
interface AutoRestartDetail {
  restart_pending?: boolean;
  restart_in_seconds?: number | null;
  crashed?: boolean;
}

export function instanceStatusFromServerStatus(
  status: ServerStatus | null | undefined,
  name: string,
): InstanceStatus {
  if (!status || !name) return { state: "stopped" };
  const listed = Array.isArray(status.running_instances)
    ? status.running_instances.find((r) => r?.name === name)
    : undefined;
  if (listed) return { state: listed.stopping === true ? "stopping" : "running" };
  if (status.stopping_elsewhere?.includes(name)) return { state: "stopping" };

  const restart = status.auto_restart?.[name] as AutoRestartDetail | undefined;
  if (restart?.restart_pending === true) {
    const s = restart.restart_in_seconds;
    return {
      state: "restarting",
      countdownSeconds: typeof s === "number" && s >= 0 ? s : null,
    };
  }
  if (restart?.crashed === true) return { state: "crashed" };

  // Start requested but the process isn't listed yet: only attributable when the
  // backend names this instance.
  const nothingListed =
    !Array.isArray(status.running_instances) || status.running_instances.length === 0;
  if (status.running === true && nothingListed && status.running_instance === name) {
    return { state: "starting" };
  }
  return { state: "stopped" };
}

/** "30s", "1m 05s". */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${String(s % 60).padStart(2, "0")}s`;
}

const DEFAULT_LABELS: Record<ServerState, string> = {
  running: "Running",
  stopped: "Stopped",
  starting: "Starting",
  stopping: "Stopping",
  restarting: "Restarting",
  crashed: "Crashed",
  update: "Update available",
  warning: "Needs attention",
  info: "Info",
};

/** The visible text for a state: "Running", "Restarting in 30s"... */
export function statusText(state: ServerState, countdownSeconds?: number | null): string {
  if (state === "restarting" && typeof countdownSeconds === "number") {
    return `Restarting in ${formatCountdown(countdownSeconds)}`;
  }
  return DEFAULT_LABELS[state];
}

/**
 * A start was requested but the status doesn't show it yet (src/lib/pendingStart.ts):
 * a stopped or crashed instance (starting it again) reads as "starting". Anything
 * else the status already knows (running, stopping, a crash restart waiting) wins.
 */
export function withPendingStart(status: InstanceStatus, pending: boolean): InstanceStatus {
  return pending && (status.state === "stopped" || status.state === "crashed")
    ? { state: "starting" }
    : status;
}
