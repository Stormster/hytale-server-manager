import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center rounded-sm border px-2 py-0.5 text-xs font-semibold transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring focus:ring-offset-2",
  {
    variants: {
      variant: {
        default: "border-primary bg-primary text-primary-foreground",
        // Bordered tag (mockup A ".tag"), e.g. "Release", "Scheduled".
        secondary: "border-input bg-transparent text-muted-foreground",
        destructive: "border-status-crashed/40 bg-status-crashed/10 text-status-crashed",
        outline: "border-input text-foreground",
        success: "border-status-running/35 bg-status-running/10 text-status-running",
        warning: "border-status-busy/35 bg-status-busy/10 text-status-busy",
        info: "border-status-update/35 bg-status-update/10 text-status-update",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return <div className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
