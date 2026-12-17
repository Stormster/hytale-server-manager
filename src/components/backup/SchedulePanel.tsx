import { useQueryClient } from "@tanstack/react-query";
import { Archive, CalendarClock, Clock } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  useBackupSchedule,
  useRunScheduledBackup,
  useUpdateBackupSchedule,
} from "@/api/hooks/useBackupSchedule";
import type { BackupScheduleMode, BackupScheduleStatus } from "@/api/types";
import { StatusIndicator } from "@/components/StatusIndicator";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  buildSchedulePatch,
  deferredText,
  formatIn,
  formatLocalWhen,
  formFromSettings,
  INTERVAL_HOURS_RANGE,
  KEEP_DAYS_RANGE,
  KEEP_LAST_RANGE,
  retentionSummary,
  type ScheduleForm,
  validateScheduleForm,
} from "@/lib/backupSchedule";
import { cn } from "@/lib/utils";

const MODES: { value: BackupScheduleMode; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "interval", label: "Every N hours" },
  { value: "daily", label: "Daily at" },
];

function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

function SectionTitle({ icon: Icon, children }: { icon: typeof Clock; children: string }) {
  return (
    <h3 className="mb-2.5 flex items-center gap-2 text-xs font-extrabold uppercase tracking-[0.08em] text-faint">
      <Icon aria-hidden="true" className="h-3.5 w-3.5" />
      {children}
    </h3>
  );
}

function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return (
    <p id={id} className="mt-1 text-xs text-status-crashed">
      {message}
    </p>
  );
}

function NextRun({ status, now }: { status: BackupScheduleStatus; now: number }) {
  let body: string;
  if (!status.enabled) {
    body = "Scheduled backups are off";
  } else if (status.next_run_at) {
    const secs = Math.round((Date.parse(status.next_run_at) - now) / 1000);
    const when = formatLocalWhen(status.next_run_at);
    const inText = formatIn(Number.isNaN(secs) ? status.next_run_in_seconds : secs);
    body = inText ? `${when} · ${inText}` : when;
  } else {
    body = "Not scheduled yet";
  }
  return (
    <div className="mb-3.5 flex items-center gap-2.5 rounded-md border border-input bg-muted px-3 py-2.5">
      <CalendarClock aria-hidden="true" className="h-5 w-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <p className="text-xs text-muted-foreground">Next scheduled backup</p>
        <p className="text-lg font-bold leading-tight tabular-nums">{body}</p>
      </div>
    </div>
  );
}

function StatusLines({ status }: { status: BackupScheduleStatus }) {
  const result = status.last_result;
  const deferred = deferredText(status.deferred_reason);
  const lines: React.ReactNode[] = [];
  if (status.in_progress) {
    lines.push(<StatusIndicator key="run" state="starting" label="Backing up…" />);
  }
  if (deferred) {
    lines.push(<StatusIndicator key="def" state="warning" label={deferred} />);
  }
  if (result) {
    const finished = result.finished_at ? formatLocalWhen(result.finished_at) : "";
    if (result.status === "ok") {
      lines.push(
        <StatusIndicator
          key="res"
          state="running"
          label={finished ? `Last backup OK · ${finished}` : "Last backup OK"}
        />,
      );
    } else {
      const failed = result.status === "failed";
      lines.push(
        <div key="res" className="space-y-0.5">
          <StatusIndicator
            state={failed ? "crashed" : "warning"}
            label={`Last backup ${failed ? "failed" : "skipped"}${finished ? ` · ${finished}` : ""}`}
          />
          {result.message && (
            <p className={cn("text-xs", failed ? "text-status-crashed" : "text-muted-foreground")}>
              {result.message}
            </p>
          )}
        </div>,
      );
    }
  }
  if (status.running_backup_method === "unavailable") {
    lines.push(
      <p key="unavail" className="text-xs text-muted-foreground">
        While the server runs, backups need <code className="font-mono">--backup-dir</code> in
        Configuration.
      </p>,
    );
  }
  if (lines.length === 0) return null;
  return <div className="mb-4 space-y-1.5 text-sm">{lines}</div>;
}

export function SchedulePanel({ instance }: { instance: string }) {
  const { data: status, isLoading, error } = useBackupSchedule(instance);
  if (!instance) return null;
  return (
    <div className="rounded-md border border-border bg-card p-3.5">
      {isLoading || !status?.settings ? (
        <p className="text-sm text-muted-foreground">
          {error
            ? (error as Error).message
            : status
              ? "The schedule is unavailable right now."
              : "Loading schedule…"}
        </p>
      ) : (
        <ScheduleBody key={instance} instance={instance} status={status} />
      )}
    </div>
  );
}

function ScheduleBody({ instance, status }: { instance: string; status: BackupScheduleStatus }) {
  const now = useNow(10_000);
  const qc = useQueryClient();
  // A scheduled run finishing means a new snapshot exists: refresh the lists once.
  const finishedAt = status.last_result?.finished_at ?? null;
  const seenFinished = useRef(finishedAt);
  useEffect(() => {
    if (finishedAt !== seenFinished.current) {
      seenFinished.current = finishedAt;
      qc.invalidateQueries({ queryKey: ["backups"] });
    }
  }, [finishedAt, qc]);
  const update = useUpdateBackupSchedule(instance);
  const runNow = useRunScheduledBackup(instance);
  const saved = status.settings;
  // draft === null means "no edits": the form follows the server, so refetches never clobber edits.
  const [draft, setDraft] = useState<ScheduleForm | null>(null);
  const form: ScheduleForm = {
    ...(draft ?? formFromSettings(saved)),
    backupBeforeUpdate: saved.backup_before_update,
  };
  const errors = validateScheduleForm(form);
  const valid = Object.keys(errors).length === 0;
  const patch = valid ? buildSchedulePatch(form, saved) : null;
  const dirty = patch !== null || !valid;

  const edit = (changes: Partial<ScheduleForm>) => {
    update.reset();
    const next = { ...form, ...changes };
    const back =
      Object.keys(validateScheduleForm(next)).length === 0 && !buildSchedulePatch(next, saved);
    setDraft(back ? null : next);
  };
  const save = () => {
    if (!patch) return;
    const sent = draft;
    // Keep edits typed while the save was in flight.
    update.mutate(patch, { onSuccess: () => setDraft((cur) => (cur === sent ? null : cur)) });
  };
  const toggleBeforeUpdate = (checked: boolean) => {
    const p = buildSchedulePatch(
      { ...formFromSettings(saved), backupBeforeUpdate: checked },
      saved,
    );
    if (p) update.mutate(p);
  };

  const busy = Boolean(status.in_progress) || runNow.isPending;
  const keepLast = Number(form.keepLast);
  const keepDays = Number(form.keepDays);

  return (
    <>
      <NextRun status={status} now={now} />
      <StatusLines status={status} />

      <SectionTitle icon={Clock}>Schedule</SectionTitle>
      <fieldset
        aria-label="Schedule mode"
        className="m-0 mb-3 flex min-w-0 overflow-hidden rounded-md border border-input p-0"
      >
        {MODES.map((m) => (
          <button
            key={m.value}
            type="button"
            aria-pressed={form.mode === m.value}
            onClick={() => edit({ mode: m.value })}
            className={cn(
              "flex-1 border-r border-input px-1 py-1.5 text-xs font-bold last:border-r-0 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
              form.mode === m.value
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {m.label}
          </button>
        ))}
      </fieldset>

      {form.mode === "interval" && (
        <div className="mb-3">
          <Label htmlFor="bk-interval" className="mb-1 block text-xs text-muted-foreground">
            Run automatically every
          </Label>
          <div className="flex items-center gap-2">
            <Input
              id="bk-interval"
              type="number"
              inputMode="numeric"
              min={INTERVAL_HOURS_RANGE.min}
              max={INTERVAL_HOURS_RANGE.max}
              value={form.intervalHours}
              onChange={(e) => edit({ intervalHours: e.target.value })}
              aria-invalid={Boolean(errors.intervalHours)}
              aria-describedby="bk-interval-err"
              className="w-24 tabular-nums"
            />
            <span className="text-xs text-faint">hours</span>
          </div>
          <FieldError id="bk-interval-err" message={errors.intervalHours} />
        </div>
      )}
      {form.mode === "daily" && (
        <div className="mb-3">
          <Label htmlFor="bk-daily" className="mb-1 block text-xs text-muted-foreground">
            Run every day at (local time)
          </Label>
          <Input
            id="bk-daily"
            type="time"
            value={form.dailyTime}
            onChange={(e) => edit({ dailyTime: e.target.value })}
            aria-invalid={Boolean(errors.dailyTime)}
            aria-describedby="bk-daily-err"
            className="w-32 tabular-nums"
          />
          <FieldError id="bk-daily-err" message={errors.dailyTime} />
        </div>
      )}

      <SectionTitle icon={Archive}>Retention</SectionTitle>
      <div className="mb-3">
        <Label htmlFor="bk-keep-last" className="mb-1 block text-xs text-muted-foreground">
          Keep the last
        </Label>
        <div className="flex items-center gap-2">
          <Input
            id="bk-keep-last"
            type="number"
            inputMode="numeric"
            min={KEEP_LAST_RANGE.min}
            max={KEEP_LAST_RANGE.max}
            value={form.keepLast}
            onChange={(e) => edit({ keepLast: e.target.value })}
            aria-invalid={Boolean(errors.keepLast)}
            aria-describedby="bk-keep-last-err"
            className="w-24 tabular-nums"
          />
          <span className="text-xs text-faint">snapshots</span>
        </div>
        <FieldError id="bk-keep-last-err" message={errors.keepLast} />
      </div>
      <div className="mb-3">
        <Label htmlFor="bk-keep-days" className="mb-1 block text-xs text-muted-foreground">
          and delete anything older than
        </Label>
        <div className="flex items-center gap-2">
          <Input
            id="bk-keep-days"
            type="number"
            inputMode="numeric"
            min={KEEP_DAYS_RANGE.min}
            max={KEEP_DAYS_RANGE.max}
            value={form.keepDays}
            onChange={(e) => edit({ keepDays: e.target.value })}
            aria-invalid={Boolean(errors.keepDays)}
            aria-describedby="bk-keep-days-err"
            className="w-24 tabular-nums"
          />
          <span className="text-xs text-faint">days (0 = count only)</span>
        </div>
        <FieldError id="bk-keep-days-err" message={errors.keepDays} />
      </div>
      <div className="rounded-md border border-dashed border-input bg-background px-2.5 py-2 text-xs text-muted-foreground">
        {!errors.keepLast && !errors.keepDays && (
          <p className="mb-1">{retentionSummary(keepLast, keepDays)}</p>
        )}
        <p>
          Retention only deletes automatic server snapshots. Manual and before-update backups are
          never deleted automatically, and neither are Hytale world snapshots.
        </p>
      </div>

      {update.error && (
        <p role="alert" className="mt-3 text-xs text-status-crashed">
          {(update.error as Error).message}
        </p>
      )}
      <div className="mt-3 flex items-center gap-2">
        <Button size="sm" onClick={save} disabled={!valid || !patch || update.isPending}>
          {update.isPending ? "Saving…" : "Save"}
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            update.reset();
            setDraft(null);
          }}
          disabled={!dirty || update.isPending}
        >
          Reset
        </Button>
        {dirty && <span className="text-xs text-status-busy">Unsaved changes</span>}
      </div>

      <div className="mt-3 flex items-center gap-3 border-t border-border py-2.5">
        <div className="min-w-0 flex-1">
          <Label htmlFor="bk-before-update" className="text-sm font-bold">
            Back up before every update
          </Label>
          <p className="mt-0.5 text-xs text-muted-foreground">
            A snapshot is taken before a server is updated
          </p>
        </div>
        <Switch
          id="bk-before-update"
          checked={saved.backup_before_update}
          onCheckedChange={toggleBeforeUpdate}
          disabled={update.isPending}
        />
      </div>

      <Button
        size="sm"
        variant="outline"
        className="w-full"
        onClick={() => runNow.mutate()}
        disabled={busy}
      >
        {busy ? "Backing up…" : "Run scheduled backup now"}
      </Button>
    </>
  );
}
