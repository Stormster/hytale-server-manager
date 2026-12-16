/**
 * What the backend's `/api/server/status` says the game servers are doing.
 *
 * Pure (type-only imports) so scripts/tests/server-activity.test.mjs can run it
 * under plain Node.
 *
 * - `running_instances` lists servers whose process is up. A server that is
 *   stopping (saving its world) stays listed with `stopping: true` until its
 *   process exits, so it still counts as running for every busy check.
 * - `running` is also true while a server is starting: start requested, a
 *   staged update being copied in, or a restart after exit code 8. None of
 *   those are in the list yet.
 * - `update_in_progress` names the instance a game server update is running
 *   for. It can be "" (no active instance), so only null means "no update".
 * - `auto_restart[name].restart_pending` is true while a crashed server waits
 *   to be restarted. It isn't running, but it is about to start, so it counts
 *   as starting: a quit or app update must stop it (Stop All cancels it)
 *   rather than leave it to come back after the check.
 */
import type { RunningInstanceInfo, ServerStatus } from "@/api/types";

/** Backend default graceful stop window (DEFAULT_STOP_TIMEOUT_SECONDS in backend/services/server.py). */
export const DEFAULT_STOP_TIMEOUT_SECONDS = 90;
/** Backend kill phase after the graceful window (KILL_GRACE_SECONDS in backend/services/server.py). */
export const KILL_GRACE_SECONDS = 15;
/** Extra frontend allowance on top of the backend's bound (polling, slow status replies). */
export const STOP_WAIT_SLACK_SECONDS = 15;

export interface ServerActivity {
  /** Servers with a live process (including ones that are stopping). */
  running: number;
  /** Of `running`, how many are stopping (saving their world). */
  stopping: number;
  /** `running` is set but no process is listed yet: a server is starting. */
  starting: boolean;
  /** Instance a game server update is running for ("" if unnamed), or null. */
  updating: string | null;
}

export const IDLE: ServerActivity = Object.freeze({
  running: 0,
  stopping: 0,
  starting: false,
  updating: null,
});

/** A listed server that is shutting down. */
export interface StoppingServer {
  name: string;
  elapsedSeconds: number;
  timeoutSeconds: number;
}

function stopTimeoutOf(entry: { stop_timeout_seconds?: number | null }): number {
  const t = entry.stop_timeout_seconds;
  return typeof t === "number" && t > 0 ? t : DEFAULT_STOP_TIMEOUT_SECONDS;
}

/** A crashed server is waiting for its automatic restart. */
export function hasPendingRestart(status: ServerStatus | null | undefined): boolean {
  const map = status?.auto_restart;
  if (!map || typeof map !== "object") return false;
  return Object.values(map).some((s) => s?.restart_pending === true);
}

export function activityFromStatus(status: ServerStatus | null | undefined): ServerActivity {
  if (!status) return IDLE;
  const list = status.running_instances;
  const listed = Array.isArray(list) ? list.length : status.running ? 1 : 0;
  const stopping = Array.isArray(list) ? list.filter((r) => r?.stopping === true).length : 0;
  const updating = status.update_in_progress;
  return {
    running: listed,
    stopping,
    starting: listed === 0 && (status.running === true || hasPendingRestart(status)),
    updating: typeof updating === "string" ? updating : null,
  };
}

/** Anything a shutdown or an app update would interrupt. */
export function isBusy(a: ServerActivity): boolean {
  return a.running > 0 || a.starting || a.updating !== null;
}

/** Combine two readings (e.g. the live query and other cached copies), keeping the busiest. */
export function mergeActivity(a: ServerActivity, b: ServerActivity): ServerActivity {
  const running = Math.max(a.running, b.running);
  return {
    running,
    stopping: Math.min(running, Math.max(a.stopping, b.stopping)),
    starting: running === 0 && (a.starting || b.starting),
    updating: a.updating ?? b.updating,
  };
}

/** Servers to wait for: listed ones, or one while a server is starting. */
export function countRunningFromStatus(status: ServerStatus | null | undefined): number {
  const a = activityFromStatus(status);
  return Math.max(a.running, a.starting ? 1 : 0);
}

/** One sentence for dialogs and errors, e.g. "2 servers are running". Empty when idle. */
export function describeActivity(a: ServerActivity): string {
  const parts: string[] = [];
  if (a.running > 0 && a.stopping >= a.running) {
    parts.push(
      `${a.running} ${a.running === 1 ? "server is" : "servers are"} stopping (saving the world)`,
    );
  } else if (a.running > 0) {
    const stopping = a.stopping > 0 ? `, ${a.stopping} stopping` : "";
    parts.push(`${a.running} ${a.running === 1 ? "server is" : "servers are"} running${stopping}`);
  } else if (a.starting) parts.push("a server is starting");
  if (a.updating !== null) {
    parts.push(
      a.updating
        ? `a game server update is in progress (${a.updating})`
        : "a game server update is in progress",
    );
  }
  const text = parts.join(" and ");
  return text ? text[0].toUpperCase() + text.slice(1) : "";
}

/** Listed servers that are stopping, with how long they have been at it. */
export function stoppingServersFromStatus(
  status: ServerStatus | null | undefined,
): StoppingServer[] {
  const list = status?.running_instances;
  if (!Array.isArray(list)) return [];
  return list
    .filter((r) => r?.stopping === true)
    .map((r) => ({
      name: r.name,
      elapsedSeconds: typeof r.stop_elapsed_seconds === "number" ? r.stop_elapsed_seconds : 0,
      timeoutSeconds: stopTimeoutOf(r),
    }));
}

/**
 * How long (ms from now) the backend may still take to stop every listed
 * server: the rest of each one's graceful window (a full window if its stop
 * hasn't begun), plus the kill phase and some slack. A wait for "all stopped"
 * shorter than this would give up while the backend is still allowed to be
 * saving, and closing then would kill a save in progress.
 */
export function remainingStopBudgetMs(status: ServerStatus | null | undefined): number {
  const list = Array.isArray(status?.running_instances) ? status.running_instances : [];
  if (list.length === 0 && status?.running !== true && !hasPendingRestart(status)) return 0;
  // A server that is still starting isn't listed yet: allow it a default window.
  let longest = list.length === 0 ? DEFAULT_STOP_TIMEOUT_SECONDS : 0;
  for (const r of list) longest = Math.max(longest, remainingGraceSeconds(r));
  return (longest + KILL_GRACE_SECONDS + STOP_WAIT_SLACK_SECONDS) * 1000;
}

function remainingGraceSeconds(r: RunningInstanceInfo): number {
  const elapsed =
    r?.stopping === true && typeof r.stop_elapsed_seconds === "number" ? r.stop_elapsed_seconds : 0;
  return Math.max(0, stopTimeoutOf(r) - elapsed);
}

/**
 * Deadline for a "wait until every server has stopped" that began at
 * `startedAt` (ms). Feed it each status reading; it returns the time (ms)
 * after which waiting longer can't help, because the backend has had every
 * listed server's whole graceful window plus its kill phase.
 *
 * Each server's allowance is fixed when it is first seen (a server that
 * shows up later, e.g. one that was starting, gets its own), so a process
 * that never dies can't push the deadline out forever.
 */
export function createStopDeadline(
  startedAt: number,
): (status: ServerStatus | null | undefined, now: number) => number {
  let base: number | null = null;
  const ends = new Map<string, number>();
  const extra = (KILL_GRACE_SECONDS + STOP_WAIT_SLACK_SECONDS) * 1000;
  return (status, now) => {
    if (base === null) base = startedAt + remainingStopBudgetMs(status);
    const list = Array.isArray(status?.running_instances) ? status.running_instances : [];
    for (const r of list) {
      if (r && typeof r.name === "string" && !ends.has(r.name)) {
        ends.set(r.name, now + remainingGraceSeconds(r) * 1000 + extra);
      }
    }
    return Math.max(base, ...ends.values());
  };
}

/**
 * How a wait for every server to stop ended (src/lib/appLifecycle.ts).
 * - `stopped`: nothing is running or starting.
 * - `timed_out`: servers are still up after the backend's whole graceful
 *   window plus its kill phase. Nothing was force-stopped by the frontend.
 * - `unreachable`: the backend stopped answering. `sawServers`: it had
 *   reported running servers earlier in this wait.
 * - `aborted`: the caller's signal fired.
 */
export type StopOutcome =
  | { kind: "stopped" }
  | { kind: "timed_out"; remaining: string[] }
  | { kind: "unreachable"; sawServers: boolean }
  | { kind: "aborted" };

/**
 * Whether closing or restarting the app is safe after this outcome. Exiting
 * kills whatever is still running (on Windows the sidecar's Job Object takes
 * the game servers with it), so only when they are confirmed stopped, or when
 * the backend was never reachable in this wait (nothing known to be running,
 * as before).
 */
export function canExitAfter(outcome: StopOutcome): boolean {
  return outcome.kind === "stopped" || (outcome.kind === "unreachable" && !outcome.sawServers);
}
