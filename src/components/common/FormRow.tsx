import type { ReactNode } from "react";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

interface FormRowProps {
  /** id of the control the label points at. */
  htmlFor: string;
  label: string;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}

/** Label above a control with an optional muted hint below; ties the label to the input. */
export function FormRow({ htmlFor, label, hint, children, className }: FormRowProps) {
  return (
    <div className={cn("space-y-1.5", className)}>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint != null && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}
