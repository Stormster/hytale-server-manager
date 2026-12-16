import { CheckCircle2, Loader2, TriangleAlert } from "lucide-react";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";

interface UpdateProgressProps {
  /** Headline: the current step, or the final message. */
  title: string;
  detail?: string;
  percent: number;
  /** Final state; omit while running. */
  done?: { ok: boolean } | null;
  /** The update runs in the background (no live progress): show an indeterminate bar. */
  indeterminate?: boolean;
}

/** The running-update card (mockup a-4-update-progress): step text, bar and percentage. */
export function UpdateProgress({
  title,
  detail,
  percent,
  done,
  indeterminate,
}: UpdateProgressProps) {
  const Icon = done ? (done.ok ? CheckCircle2 : TriangleAlert) : Loader2;
  return (
    <section
      aria-live="polite"
      className="rounded-lg border border-border bg-card px-4 py-4"
      aria-label="Update progress"
    >
      <div className="flex items-start gap-2.5">
        <Icon
          aria-hidden="true"
          className={cn(
            "mt-0.5 h-4 w-4 shrink-0",
            !done && "text-status-busy motion-safe:animate-spin",
            done?.ok && "text-status-running",
            done && !done.ok && "text-status-crashed",
          )}
        />
        <div className="min-w-0">
          <p className="text-sm font-semibold">{title}</p>
          {detail && !done && <p className="mt-0.5 text-xs text-muted-foreground">{detail}</p>}
        </div>
      </div>
      <div className="mt-3 flex items-center gap-3">
        {indeterminate ? (
          <div className="h-2 flex-1 overflow-hidden rounded-sm bg-muted">
            <div className="h-full w-1/3 bg-status-update motion-safe:animate-pulse" />
          </div>
        ) : (
          <>
            <Progress
              value={percent}
              className={cn(
                "h-2 flex-1 rounded-sm [&>div]:bg-status-update",
                done?.ok && "[&>div]:bg-status-running",
                done && !done.ok && "[&>div]:bg-status-crashed",
              )}
            />
            <span className="w-10 text-right text-xs font-semibold tabular-nums">
              {Math.round(percent)}%
            </span>
          </>
        )}
      </div>
    </section>
  );
}
