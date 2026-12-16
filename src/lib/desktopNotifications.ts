/**
 * Desktop notifications from GET /api/server/events (backend/services/autorestart.py).
 * Pure parts, so the filtering and wording are testable without the app.
 *
 * The stream is subscribed with a last_event_id that never matches a backend
 * boot id, so every connect (also a reconnect, or after the backend restarted)
 * replays the events the backend kept. EventFilter then drops what must not
 * notify: events from before the app started, and ones already seen.
 */

/** Named SSE events of /api/server/events. */
export const SERVER_EVENT_NAMES = [
  "crashed",
  "restarting",
  "gave_up",
  "restart_cancelled",
] as const;
export type ServerEventName = (typeof SERVER_EVENT_NAMES)[number];

/** Replay everything the backend kept (an id from no backend process; see subscribe() there). */
export const SERVER_EVENTS_PATH = "/api/server/events?last_event_id=replay-0";

/** Payload fields used here (the instance's auto-restart state plus `at`). */
export interface ServerEventPayload {
  instance?: string;
  /** ISO time the backend published the event. */
  at?: string;
  restart_pending?: boolean;
  restart_in_seconds?: number | null;
  attempt?: number;
  max_attempts?: number;
  gave_up?: boolean;
  message?: string | null;
}

export interface DesktopNotice {
  title: string;
  body: string;
}

function isServerEvent(name: string): name is ServerEventName {
  return (SERVER_EVENT_NAMES as readonly string[]).includes(name);
}

/** Identity of one published event (the SSE id isn't passed to handlers; `at` has microseconds). */
export function eventKey(name: string, payload: ServerEventPayload): string | null {
  if (!payload.instance || !payload.at) return null;
  return `${name}|${payload.instance}|${payload.at}`;
}

/**
 * Epoch ms of the backend's `at` (Python isoformat, often with microseconds).
 * The fraction is cut to milliseconds first: not every engine's Date.parse
 * takes six digits (WebKitGTK on Linux is the one that matters here).
 */
export function parseEventTime(at: string): number {
  return Date.parse(at.replace(/(\.\d{3})\d+/, "$1"));
}

/** Drops events older than the app's start, unknown ones, and repeats. */
export class EventFilter {
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];

  constructor(
    private readonly sinceMs: number,
    private readonly maxRemembered = 500,
  ) {}

  accept(name: string, payload: unknown): payload is ServerEventPayload {
    if (!isServerEvent(name) || payload === null || typeof payload !== "object") return false;
    const p = payload as ServerEventPayload;
    const key = eventKey(name, p);
    if (key === null) return false;
    const at = parseEventTime(p.at as string);
    if (Number.isNaN(at) || at < this.sinceMs) return false;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    this.order.push(key);
    if (this.order.length > this.maxRemembered) {
      const old = this.order.shift();
      if (old !== undefined) this.seen.delete(old);
    }
    return true;
  }
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/**
 * The notification for an event, or null for events that don't notify
 * (`restarting`, `restart_cancelled`: the user either expects them or caused them).
 *
 * A crash loop that runs out of attempts arrives as `crashed` with gave_up set;
 * `gave_up` itself means a restart could not even be launched.
 */
export function noticeFor(name: string, p: ServerEventPayload): DesktopNotice | null {
  const server = p.instance || "A server";
  if (name === "crashed") {
    if (p.gave_up) {
      const tries = p.max_attempts ?? p.attempt ?? 0;
      return {
        title: `${server} keeps crashing`,
        body: `Auto-restart stopped after ${plural(tries, "attempt")}. Check the console for the cause.`,
      };
    }
    if (p.restart_pending) {
      const secs = p.restart_in_seconds;
      return {
        title: `${server} crashed`,
        body:
          typeof secs === "number" ? `Restarting in ${secs} s.` : "It will be restarted shortly.",
      };
    }
    // Not restarted: auto-restart off, a hold (stopped, restore...) or an exit
    // code a restart can't fix. The backend's message says which.
    return { title: `${server} crashed`, body: p.message || "Auto-restart is off." };
  }
  if (name === "gave_up") {
    const tries = p.attempt ?? 0;
    return {
      title: `${server} keeps crashing`,
      body: `Auto-restart stopped after ${plural(tries, "attempt")}. ${p.message ?? ""}`.trim(),
    };
  }
  return null;
}
