/**
 * How often the UI polls `/api/server/status` (src/api/hooks/useServer.ts).
 *
 * Pure, so it can be unit-tested without React. Busy checks for quitting or
 * updating the app don't depend on this cadence: they fetch a fresh status
 * themselves when the cache says idle (src/lib/appLifecycle.ts).
 *
 * - 1 s while something is changing state: a server starting, stopping, waiting
 *   for its crash auto-restart, a game server update running, or an old backend
 *   still stopping a server. Also for a short window after the user starts or
 *   stops a server, because the payload can't show a second server starting
 *   while another one is already running.
 * - 3 s while a server runs (live CPU, RAM, players and uptime).
 * - 5 s when nothing runs.
 * While the window is hidden, TanStack Query skips interval ticks
 * (refetchIntervalInBackground is off) and refetches once it is visible again.
 */
import type { ServerStatus } from "@/api/types";
import { activityFromStatus, hasPendingRestart } from "@/lib/serverActivity";

export const STATUS_POLL_TRANSITION_MS = 1000;
export const STATUS_POLL_RUNNING_MS = 3000;
export const STATUS_POLL_IDLE_MS = 5000;
/** How long polling stays fast after the user starts or stops a server. */
export const STATUS_POLL_BOOST_MS = 15_000;

let boostUntil = 0;

/** Poll fast for a while: call when a start, stop or restart was just requested. */
export function boostStatusPolling(now: number = Date.now()): void {
  boostUntil = Math.max(boostUntil, now + STATUS_POLL_BOOST_MS);
}

/** Test hook: forget any boost. */
export function resetStatusPollingBoost(): void {
  boostUntil = 0;
}

/** Something in this reading is changing state and should be watched closely. */
export function isStatusTransitioning(status: ServerStatus | null | undefined): boolean {
  if (!status) return false;
  const activity = activityFromStatus(status);
  if (activity.stopping > 0 || activity.starting || activity.updating !== null) return true;
  // activityFromStatus only reports a pending restart as "starting" when nothing else is
  // listed; a crashed server waiting to restart next to a running one counts too.
  if (hasPendingRestart(status)) return true;
  return Array.isArray(status.stopping_elsewhere) && status.stopping_elsewhere.length > 0;
}

/** Interval (ms) for the next status poll, given the latest reading. */
export function statusPollInterval(
  status: ServerStatus | null | undefined,
  now: number = Date.now(),
): number {
  if (now < boostUntil) return STATUS_POLL_TRANSITION_MS;
  if (isStatusTransitioning(status)) return STATUS_POLL_TRANSITION_MS;
  if (activityFromStatus(status).running > 0) return STATUS_POLL_RUNNING_MS;
  return STATUS_POLL_IDLE_MS;
}
