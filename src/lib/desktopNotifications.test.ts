import { describe, expect, it } from "vitest";
import {
  EventFilter,
  eventKey,
  noticeFor,
  parseEventTime,
  type ServerEventPayload,
} from "./desktopNotifications";

const START = Date.parse("2026-12-16T10:00:00.000Z");

function ev(at: string, extra: Partial<ServerEventPayload> = {}): ServerEventPayload {
  return { instance: "Survival", at, ...extra };
}

describe("EventFilter", () => {
  it("accepts a new event once (replays after a reconnect are dropped)", () => {
    const f = new EventFilter(START);
    const e = ev("2026-12-16T10:05:00.123456+00:00");
    expect(f.accept("crashed", e)).toBe(true);
    expect(f.accept("crashed", { ...e })).toBe(false);
  });

  it("drops events from before the app started", () => {
    const f = new EventFilter(START);
    expect(f.accept("crashed", ev("2026-12-16T09:59:59.999000+00:00"))).toBe(false);
    expect(f.accept("crashed", ev("2026-12-16T10:00:00.000000+00:00"))).toBe(true);
  });

  it("keeps different events at the same time apart", () => {
    const f = new EventFilter(START);
    const at = "2026-12-16T10:05:00.000001+00:00";
    expect(f.accept("crashed", ev(at))).toBe(true);
    expect(f.accept("gave_up", ev(at))).toBe(true);
    expect(f.accept("crashed", { ...ev(at), instance: "Creative" })).toBe(true);
  });

  it("drops unknown names, missing fields, bad times and non-objects", () => {
    const f = new EventFilter(START);
    const at = "2026-12-16T10:05:00+00:00";
    expect(f.accept("output", ev(at))).toBe(false);
    expect(f.accept("ping", ev(at))).toBe(false);
    expect(f.accept("crashed", { at })).toBe(false);
    expect(f.accept("crashed", { instance: "Survival" })).toBe(false);
    expect(f.accept("crashed", ev("not a date"))).toBe(false);
    expect(f.accept("crashed", null)).toBe(false);
    expect(f.accept("crashed", "text")).toBe(false);
  });

  it("forgets the oldest keys past its limit", () => {
    const f = new EventFilter(START, 2);
    const a = ev("2026-12-16T10:01:00+00:00");
    expect(f.accept("crashed", a)).toBe(true);
    expect(f.accept("crashed", ev("2026-12-16T10:02:00+00:00"))).toBe(true);
    expect(f.accept("crashed", ev("2026-12-16T10:03:00+00:00"))).toBe(true);
    // a was forgotten; a replay of it would notify again (500 by default keeps
    // far more than the backend's 100 kept events).
    expect(f.accept("crashed", a)).toBe(true);
  });

  it("eventKey needs instance and time", () => {
    expect(eventKey("crashed", ev("x"))).toBe("crashed|Survival|x");
    expect(eventKey("crashed", { at: "x" })).toBeNull();
  });
});

describe("parseEventTime", () => {
  it("reads Python isoformat with or without microseconds", () => {
    expect(parseEventTime("2026-12-16T10:05:00.123456+00:00")).toBe(
      Date.parse("2026-12-16T10:05:00.123Z"),
    );
    expect(parseEventTime("2026-12-16T10:05:00+00:00")).toBe(Date.parse("2026-12-16T10:05:00Z"));
    expect(Number.isNaN(parseEventTime("garbage"))).toBe(true);
  });
});

describe("noticeFor", () => {
  it("crash with a restart pending says when", () => {
    expect(
      noticeFor("crashed", ev("t", { restart_pending: true, restart_in_seconds: 10, attempt: 1 })),
    ).toEqual({ title: "Survival crashed", body: "Restarting in 10 s." });
  });

  it("crash with auto-restart off uses the backend's reason", () => {
    expect(
      noticeFor(
        "crashed",
        ev("t", {
          restart_pending: false,
          message: "The server crashed. Automatic restart is off for this server.",
        }),
      ),
    ).toEqual({
      title: "Survival crashed",
      body: "The server crashed. Automatic restart is off for this server.",
    });
    expect(noticeFor("crashed", ev("t", { restart_pending: false }))?.body).toBe(
      "Auto-restart is off.",
    );
  });

  it("a crash loop that ran out of attempts (crashed + gave_up) says it keeps crashing", () => {
    expect(
      noticeFor(
        "crashed",
        ev("t", { gave_up: true, attempt: 5, max_attempts: 5, restart_pending: false }),
      ),
    ).toEqual({
      title: "Survival keeps crashing",
      body: "Auto-restart stopped after 5 attempts. Check the console for the cause.",
    });
  });

  it("gave_up (a restart could not launch) names the attempts and reason", () => {
    expect(
      noticeFor(
        "gave_up",
        ev("t", {
          gave_up: true,
          attempt: 1,
          message: "The restart failed: the server could not be launched.",
        }),
      ),
    ).toEqual({
      title: "Survival keeps crashing",
      body: "Auto-restart stopped after 1 attempt. The restart failed: the server could not be launched.",
    });
  });

  it("restarting and restart_cancelled don't notify", () => {
    expect(noticeFor("restarting", ev("t"))).toBeNull();
    expect(noticeFor("restart_cancelled", ev("t"))).toBeNull();
  });
});
