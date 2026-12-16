import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface SectionHeaderProps {
  icon?: LucideIcon;
  children: ReactNode;
  /** Right-aligned content (a button, a count). */
  trailing?: ReactNode;
  className?: string;
}

/** Small uppercase label that heads a panel section (matches the Backups side panel). */
export function SectionHeader({ icon: Icon, children, trailing, className }: SectionHeaderProps) {
  return (
    <div className={cn("flex items-center gap-2", className)}>
      {Icon && <Icon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />}
      <h3 className="text-[11px] font-extrabold uppercase tracking-[0.08em] text-muted-foreground">
        {children}
      </h3>
      {trailing != null && <div className="ml-auto">{trailing}</div>}
    </div>
  );
}
