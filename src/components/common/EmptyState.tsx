import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface EmptyStateProps {
  icon?: LucideIcon;
  title: string;
  children?: ReactNode;
  /** Optional action (a button) under the text. */
  action?: ReactNode;
  className?: string;
}

/** Empty panel body: optional icon, a title, one or two lines of help, an optional action. */
export function EmptyState({ icon: Icon, title, children, action, className }: EmptyStateProps) {
  return (
    <div className={cn("flex flex-col items-center px-4 py-8 text-center", className)}>
      {Icon && <Icon className="mb-2 h-6 w-6 text-faint" aria-hidden="true" />}
      <p className="text-sm font-medium text-foreground">{title}</p>
      {children != null && <div className="mt-1 text-sm text-muted-foreground">{children}</div>}
      {action != null && <div className="mt-3">{action}</div>}
    </div>
  );
}
