import { Archive, CalendarClock, DownloadCloud, type LucideIcon, Save } from "lucide-react";

export type BackupTrigger = "scheduled" | "manual" | "pre-update" | "world" | "archived";

const TRIGGERS: Record<BackupTrigger, { icon: LucideIcon; text: string }> = {
  scheduled: { icon: CalendarClock, text: "Scheduled" },
  manual: { icon: Archive, text: "Manual" },
  "pre-update": { icon: DownloadCloud, text: "Before update" },
  world: { icon: Save, text: "World snapshot" },
  archived: { icon: Archive, text: "Archived" },
};

/** Small outlined tag: icon + text, never colour alone. */
export function TriggerTag({ trigger }: { trigger: BackupTrigger }) {
  const { icon: Icon, text } = TRIGGERS[trigger] ?? TRIGGERS.manual;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-[3px] border border-input px-1.5 text-xs text-muted-foreground">
      <Icon aria-hidden="true" className="h-3 w-3 shrink-0" />
      {text}
    </span>
  );
}
