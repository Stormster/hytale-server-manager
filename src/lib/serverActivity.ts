/**
 * What the backend's `/api/server/status` says the game servers are doing.
 *
 * Pure (type-only imports) so scripts/tests/server-activity.test.mjs can run it
 * under plain Node.
 *
 * - `running_instances` lists servers whose process is up.
 * - `running` is also true while a server is starting: start requested, a
 *   staged update being copied in, or a restart after exit code 8. None of
 *   those are in the list yet.
 * - `update_in_progress` names the instance a game server update is running
 *   for. It can be "" (no active instance), so only null means "no update".
 */
import type { ServerStatus } from "@/api/types";

export interface ServerActivity {
  /** Servers with a live process. */
  running: number;
  /** `running` is set but no process is listed yet: a server is starting. */
  starting: boolean;
  /** Instance a game server update is running for ("" if unnamed), or null. */
  updating: string | null;
}

export const IDLE: ServerActivity = Object.freeze({ running: 0, starting: false, updating: null });

export function activityFromStatus(status: ServerStatus | null | undefined): ServerActivity {
  if (!status) return IDLE;
  const list = status.running_instances;
  const listed = Array.isArray(list) ? list.length : status.running ? 1 : 0;
  const updating = status.update_in_progress;
  return {
    running: listed,
    starting: listed === 0 && status.running === true,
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
  if (a.running > 0) parts.push(`${a.running} ${a.running === 1 ? "server is" : "servers are"} running`);
  else if (a.starting) parts.push("a server is starting");
  if (a.updating !== null) {
    parts.push(a.updating ? `a game server update is in progress (${a.updating})` : "a game server update is in progress");
  }
  const text = parts.join(" and ");
  return text ? text[0].toUpperCase() + text.slice(1) : "";
}
