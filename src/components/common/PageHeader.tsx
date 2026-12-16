import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface PageHeaderProps {
  title: string;
  /** Muted context next to the title (instance name, counts). */
  subtitle?: ReactNode;
  /** Primary actions, right-aligned. */
  actions?: ReactNode;
  className?: string;
}

/** Page title row used by every view: title and context on the left, actions on the right. */
export function PageHeader({ title, subtitle, actions, className }: PageHeaderProps) {
  return (
    <div className={cn("flex flex-wrap items-end gap-x-4 gap-y-2", className)}>
      <h2 className="text-[22px] font-extrabold tracking-tight">{title}</h2>
      {subtitle != null && (
        <span className="mb-0.5 text-sm text-muted-foreground tabular-nums">{subtitle}</span>
      )}
      {actions != null && <div className="ml-auto flex items-center gap-2">{actions}</div>}
    </div>
  );
}
