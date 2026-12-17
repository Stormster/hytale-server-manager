import { describe, expect, it } from "vitest";
import type { BackupScheduleList, BackupScheduleSettings } from "@/api/types";
import {
  backupBeforeUpdateNote,
  buildSchedulePatch,
  deferredText,
  formatIn,
  formatLocalWhen,
  formFromSettings,
  retentionSummary,
  validateScheduleForm,
} from "./backupSchedule";

const saved: BackupScheduleSettings = {
  mode: "interval",
  interval_hours: 6,
  daily_time: "03:00",
  keep_last: 10,
  keep_days: 7,
  backup_before_update: true,
};

describe("validateScheduleForm", () => {
  it("accepts the saved settings", () => {
    expect(validateScheduleForm(formFromSettings(saved))).toEqual({});
  });

  it("checks every range at its edges", () => {
    const f = formFromSettings(saved);
    expect(validateScheduleForm({ ...f, intervalHours: "0" }).intervalHours).toBeDefined();
    expect(validateScheduleForm({ ...f, intervalHours: "1" }).intervalHours).toBeUndefined();
    expect(validateScheduleForm({ ...f, intervalHours: "168" }).intervalHours).toBeUndefined();
    expect(validateScheduleForm({ ...f, intervalHours: "169" }).intervalHours).toBeDefined();
    expect(validateScheduleForm({ ...f, keepLast: "0" }).keepLast).toBeDefined();
    expect(validateScheduleForm({ ...f, keepLast: "1000" }).keepLast).toBeUndefined();
    expect(validateScheduleForm({ ...f, keepLast: "1001" }).keepLast).toBeDefined();
    expect(validateScheduleForm({ ...f, keepDays: "0" }).keepDays).toBeUndefined();
    expect(validateScheduleForm({ ...f, keepDays: "3650" }).keepDays).toBeUndefined();
    expect(validateScheduleForm({ ...f, keepDays: "3651" }).keepDays).toBeDefined();
  });

  it("rejects empty, decimal and negative numbers", () => {
    const f = formFromSettings(saved);
    for (const bad of ["", " ", "1.5", "-3", "abc"]) {
      expect(validateScheduleForm({ ...f, keepLast: bad }).keepLast).toBeDefined();
    }
  });

  it("checks the time only in daily mode and the interval only in interval mode", () => {
    const f = formFromSettings(saved);
    expect(validateScheduleForm({ ...f, dailyTime: "25:00" })).toEqual({});
    expect(
      validateScheduleForm({ ...f, mode: "daily", dailyTime: "25:00" }).dailyTime,
    ).toBeDefined();
    expect(validateScheduleForm({ ...f, mode: "daily", dailyTime: "7:5" }).dailyTime).toBeDefined();
    expect(validateScheduleForm({ ...f, mode: "daily", dailyTime: "23:59" })).toEqual({});
    expect(validateScheduleForm({ ...f, mode: "off", intervalHours: "" })).toEqual({});
  });
});

describe("buildSchedulePatch", () => {
  it("is null when nothing changed", () => {
    expect(buildSchedulePatch(formFromSettings(saved), saved)).toBeNull();
  });

  it("sends only changed fields and leaves the rest null", () => {
    const form = { ...formFromSettings(saved), keepLast: "25" };
    expect(buildSchedulePatch(form, saved)).toEqual({
      mode: null,
      interval_hours: null,
      daily_time: null,
      keep_last: 25,
      keep_days: null,
      backup_before_update: null,
    });
  });

  it("converts typed text to numbers and carries a local HH:MM time as typed", () => {
    const form = {
      ...formFromSettings(saved),
      mode: "daily" as const,
      dailyTime: "04:30",
      keepDays: "0",
      backupBeforeUpdate: false,
    };
    expect(buildSchedulePatch(form, saved)).toEqual({
      mode: "daily",
      interval_hours: null,
      daily_time: "04:30",
      keep_last: null,
      keep_days: 0,
      backup_before_update: false,
    });
  });
});

describe("buildSchedulePatch with hidden invalid fields", () => {
  it("leaves an unused, invalid interval or time unchanged", () => {
    const form = {
      ...formFromSettings(saved),
      mode: "off" as const,
      intervalHours: "",
      dailyTime: "",
    };
    expect(buildSchedulePatch(form, saved)).toEqual({
      mode: "off",
      interval_hours: null,
      daily_time: null,
      keep_last: null,
      keep_days: null,
      backup_before_update: null,
    });
  });
});

describe("formatLocalWhen", () => {
  const now = new Date(2026, 11, 16, 10, 0, 0);
  it("shows the time in the machine's zone, with a day word near today", () => {
    const today = new Date(2026, 11, 16, 14, 30).toISOString();
    const tomorrow = new Date(2026, 11, 17, 3, 0).toISOString();
    expect(formatLocalWhen(today, now)).toBe("Today 14:30");
    expect(formatLocalWhen(tomorrow, now)).toBe("Tomorrow 03:00");
  });
  it("handles missing and invalid values", () => {
    expect(formatLocalWhen(null, now)).toBe("—");
    expect(formatLocalWhen("nope", now)).toBe("—");
  });
});

describe("formatIn", () => {
  it("formats minutes, hours and days", () => {
    expect(formatIn(10)).toBe("now");
    expect(formatIn(19 * 60)).toBe("in 19 min");
    expect(formatIn(2 * 3600 + 300)).toBe("in 2 h 5 min");
    expect(formatIn(3 * 3600)).toBe("in 3 h");
    expect(formatIn(72 * 3600)).toBe("in 3 days");
    expect(formatIn(null)).toBe("");
  });
});

describe("deferredText and retentionSummary", () => {
  it("names known reasons and falls back to the raw reason", () => {
    expect(deferredText("starting")).toBe("Waiting: the server is starting");
    expect(deferredText("some_new_reason")).toBe("Waiting: some new reason");
    expect(deferredText(null)).toBeNull();
  });
  it("explains the either-rule retention", () => {
    expect(retentionSummary(10, 0)).toContain("newest 10");
    expect(retentionSummary(10, 7)).toContain("less than 7 days old");
  });
});

describe("backupBeforeUpdateNote", () => {
  const list = (flags: Record<string, boolean>): BackupScheduleList => ({
    scheduler_running: true,
    instances: Object.fromEntries(
      Object.entries(flags).map(([name, on]) => [
        name,
        { instance: name, settings: { ...saved, backup_before_update: on } },
      ]),
    ) as BackupScheduleList["instances"],
  });

  it("says a backup is taken first when every target has it on", () => {
    expect(backupBeforeUpdateNote(["A", "B"], list({ A: true, B: true }))).toBe(
      "A backup is taken first.",
    );
  });
  it("names the instances when only some take one", () => {
    expect(backupBeforeUpdateNote(["A", "B"], list({ A: true, B: false }))).toBe(
      "A backup is taken first for A.",
    );
  });
  it("says nothing when off, unknown, or nothing is targeted", () => {
    expect(backupBeforeUpdateNote(["A"], list({ A: false }))).toBeNull();
    expect(backupBeforeUpdateNote(["A"], undefined)).toBeNull();
    expect(backupBeforeUpdateNote(["Z"], list({ A: true }))).toBeNull();
    expect(backupBeforeUpdateNote([], list({ A: true }))).toBeNull();
  });
  it("says nothing when the schedule response is malformed (errored or partial query)", () => {
    const bad = (v: unknown) => v as BackupScheduleList;
    expect(backupBeforeUpdateNote(["A"], bad({}))).toBeNull();
    expect(
      backupBeforeUpdateNote(["A"], bad({ scheduler_running: true, instances: null })),
    ).toBeNull();
    expect(
      backupBeforeUpdateNote(
        ["A"],
        bad({ scheduler_running: true, instances: { A: { enabled: false } } }),
      ),
    ).toBeNull();
  });
});
