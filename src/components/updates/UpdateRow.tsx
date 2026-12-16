import { CheckCircle2, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { StatusIndicator } from "@/components/StatusIndicator";
import { cn } from "@/lib/utils";

export type UpdateKind = "available" | "current" | "error";

/** Status text for an update row: always an icon shape plus words, never colour alone. */
export function UpdateStatus({ kind, text }: { kind: UpdateKind; text: string }) {
  if (kind === "available") return <StatusIndicator state="update" label={text} />;
  if (kind === "error") return <StatusIndicator state="crashed" label={text} />;
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
      <CheckCircle2 aria-hidden="true" className="h-3 w-3 shrink-0 text-status-running" />
      {text}
    </span>
  );
}

interface UpdateRowProps {
  icon: LucideIcon;
  title: string;
  /** Usually an <UpdateStatus>. */
  status: ReactNode;
  children?: ReactNode;
  className?: string;
}

/** One line of the "everything in one place" list: icon, name, status, then optional detail. */
export function UpdateRow({ icon: Icon, title, status, children, className }: UpdateRowProps) {
  return (
    <li className={cn("px-4 py-3", className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 items-center gap-2.5 text-sm font-semibold">
          <Icon aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{title}</span>
        </div>
        {status}
      </div>
      {children && <div className="mt-2 space-y-2 pl-[1.625rem]">{children}</div>}
    </li>
  );
}
