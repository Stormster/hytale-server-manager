/**
 * Pure helpers for the backup schedule form (src/components/backup/SchedulePanel.tsx):
 * validation to the backend's ranges (backend/services/backup_schedule.py), the partial PUT
 * body, and local-time text. Pure, so they are unit-tested.
 */
import type {
  BackupScheduleList,
  BackupScheduleMode,
  BackupScheduleSettings,
  BackupScheduleUpdate,
} from "@/api/types";

export const INTERVAL_HOURS_RANGE = { min: 1, max: 168 } as const;
export const KEEP_LAST_RANGE = { min: 1, max: 1000 } as const;
export const KEEP_DAYS_RANGE = { min: 0, max: 3650 } as const;

/** Form state: numbers are kept as the typed text so a half-typed value is not rewritten. */
export interface ScheduleForm {
  mode: BackupScheduleMode;
  intervalHours: string;
  dailyTime: string;
  keepLast: string;
  keepDays: string;
  backupBeforeUpdate: boolean;
}

export type ScheduleFormErrors = Partial<
  Record<"intervalHours" | "dailyTime" | "keepLast" | "keepDays", string>
>;

export function formFromSettings(s: BackupScheduleSettings): ScheduleForm {
  return {
    mode: s.mode,
    intervalHours: String(s.interval_hours),
    dailyTime: s.daily_time,
    keepLast: String(s.keep_last),
    keepDays: String(s.keep_days),
    backupBeforeUpdate: s.backup_before_update,
  };
}

function wholeNumber(text: string): number | null {
  return /^\d+$/.test(text.trim()) ? Number(text.trim()) : null;
}

function rangeError(
  label: string,
  text: string,
  range: { min: number; max: number },
): string | undefined {
  const n = wholeNumber(text);
  if (n === null || n < range.min || n > range.max) {
    return `${label} must be a whole number from ${range.min} to ${range.max}.`;
  }
  return undefined;
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Errors in the same ranges the backend enforces. The interval and time only matter for their mode. */
export function validateScheduleForm(form: ScheduleForm): ScheduleFormErrors {
  const errors: ScheduleFormErrors = {};
  if (form.mode === "interval") {
    errors.intervalHours = rangeError("Interval", form.intervalHours, INTERVAL_HOURS_RANGE);
  }
  if (form.mode === "daily" && !TIME_RE.test(form.dailyTime)) {
    errors.dailyTime = "Time must be HH:MM, 00:00 to 23:59.";
  }
  errors.keepLast = rangeError("Keep last", form.keepLast, KEEP_LAST_RANGE);
  errors.keepDays = rangeError("Days", form.keepDays, KEEP_DAYS_RANGE);
  for (const key of Object.keys(errors) as (keyof ScheduleFormErrors)[]) {
    if (!errors[key]) delete errors[key];
  }
  return errors;
}

/**
 * The PUT body: every field present, null where the form still equals the saved settings (the
 * backend reads null as "unchanged"). Returns null when nothing changed. Call it only for a
 * form that passed validateScheduleForm.
 */
export function buildSchedulePatch(
  form: ScheduleForm,
  saved: BackupScheduleSettings,
): BackupScheduleUpdate | null {
  const intervalHours = Number(form.intervalHours);
  const keepLast = Number(form.keepLast);
  const keepDays = Number(form.keepDays);
  // A field the chosen mode ignores may hold junk the user never meant to save; the backend
  // validates every field it receives, so leave those unchanged.
  const intervalOk = !rangeError("", form.intervalHours, INTERVAL_HOURS_RANGE);
  const timeOk = TIME_RE.test(form.dailyTime);
  const diff = <T>(next: T, prev: T): T | null => (next === prev ? null : next);
  const patch: BackupScheduleUpdate = {
    mode: diff(form.mode, saved.mode),
    interval_hours: intervalOk ? diff(intervalHours, saved.interval_hours) : null,
    daily_time: timeOk ? diff(form.dailyTime, saved.daily_time) : null,
    keep_last: diff(keepLast, saved.keep_last),
    keep_days: diff(keepDays, saved.keep_days),
    backup_before_update: diff(form.backupBeforeUpdate, saved.backup_before_update),
  };
  return Object.values(patch).every((v) => v === null) ? null : patch;
}

/** An ISO UTC timestamp as local date and time, "Today 14:30" style for today and tomorrow. */
export function formatLocalWhen(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const dayStart = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((dayStart(d) - dayStart(now)) / 86_400_000);
  if (diffDays === 0) return `Today ${time}`;
  if (diffDays === 1) return `Tomorrow ${time}`;
  if (diffDays === -1) return `Yesterday ${time}`;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

/** "in 19 min", "in 2 h 5 min", "now". */
export function formatIn(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return "";
  if (seconds < 45) return "now";
  const min = Math.round(seconds / 60);
  if (min < 60) return `in ${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h < 48) return m ? `in ${h} h ${m} min` : `in ${h} h`;
  return `in ${Math.round(h / 24)} days`;
}

const DEFERRED_TEXT: Record<string, string> = {
  updating: "an update is running",
  starting: "the server is starting",
  stopping: "the server is stopping",
  stopping_elsewhere: "the server is still stopping",
  restarting: "the server is restarting",
  backing_up: "another backup is running",
  restoring: "a backup is being restored",
  deleting: "the instance is being deleted",
  renaming: "the instance is being renamed",
};

/** "waiting: server restarting" style text for the backend's deferred_reason. */
export function deferredText(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return `Waiting: ${DEFERRED_TEXT[reason] ?? reason.replace(/_/g, " ")}`;
}

/** One sentence on what the retention numbers mean, shown under the inputs. */
export function retentionSummary(keepLast: number, keepDays: number): string {
  if (keepDays <= 0) {
    return `Keeps the newest ${keepLast} automatic backups and deletes older ones.`;
  }
  return `Keeps an automatic backup if it is one of the newest ${keepLast} or is less than ${keepDays} days old. Only older ones beyond the newest ${keepLast} are deleted.`;
}

/**
 * "A backup is taken first" text for an update confirmation, from the schedule's
 * backup_before_update flag. Null when no target instance takes one (or the list is unknown).
 * The flag defaults to on in the backend, so an instance missing from the list counts as unknown.
 */
export function backupBeforeUpdateNote(
  names: readonly string[],
  list: BackupScheduleList | undefined,
): string | null {
  // The list comes from a query that can error or return a partial body: trust nothing deeper.
  if (!list?.instances || names.length === 0) return null;
  const withBackup = names.filter(
    (n) => list.instances[n]?.settings?.backup_before_update === true,
  );
  if (withBackup.length === 0) return null;
  if (withBackup.length === names.length) return "A backup is taken first.";
  return `A backup is taken first for ${withBackup.join(", ")}.`;
}
