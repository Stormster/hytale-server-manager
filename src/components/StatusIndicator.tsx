import {
  Circle,
  CircleAlert,
  CircleArrowUp,
  Info,
  LoaderCircle,
  type LucideIcon,
  Square,
  TriangleAlert,
} from "lucide-react";
import type * as React from "react";
import { type ServerState, statusText } from "@/lib/instanceStatus";
import { cn } from "@/lib/utils";

export type { ServerState } from "@/lib/instanceStatus";

interface GlyphSpec {
  icon: LucideIcon;
  color: string;
  className?: string;
  strokeWidth?: number;
}

/**
 * The status language: colour + shape (+ text, see StatusIndicator), never colour alone.
 * running: green filled circle; stopped: grey hollow square; starting/stopping/restarting: amber
 * spinner; crashed: red triangle; update: sky up-arrow.
 */
const GLYPHS: Record<ServerState, GlyphSpec> = {
  running: { icon: Circle, color: "text-status-running", className: "scale-75 fill-current" },
  stopped: { icon: Square, color: "text-status-stopped", strokeWidth: 3 },
  starting: {
    icon: LoaderCircle,
    color: "text-status-busy",
    className: "motion-safe:animate-spin",
    strokeWidth: 3,
  },
  stopping: {
    icon: LoaderCircle,
    color: "text-status-busy",
    className: "motion-safe:animate-spin",
    strokeWidth: 3,
  },
  restarting: {
    icon: LoaderCircle,
    color: "text-status-busy",
    className: "motion-safe:animate-spin",
    strokeWidth: 3,
  },
  // Filled triangle; the "!" strokes are drawn in the page colour so it reads as a cut-out.
  crashed: {
    icon: TriangleAlert,
    color: "text-status-crashed",
    className: "fill-current [&>path:not(:first-child)]:stroke-background",
    strokeWidth: 2.5,
  },
  update: { icon: CircleArrowUp, color: "text-status-update", strokeWidth: 2.5 },
  warning: { icon: CircleAlert, color: "text-status-busy", strokeWidth: 2.5 },
  info: { icon: Info, color: "text-status-update", strokeWidth: 2.5 },
};

const SIZES = {
  sm: { icon: "h-3 w-3", text: "text-xs", gap: "gap-1.5" },
  md: { icon: "h-3.5 w-3.5", text: "text-sm", gap: "gap-1.5" },
} as const;

/** The shape alone, for places that show the text elsewhere. Always decorative (aria-hidden). */
export function StatusGlyph({
  state,
  size = "sm",
  className,
}: {
  state: ServerState;
  size?: keyof typeof SIZES;
  className?: string;
}) {
  const g = GLYPHS[state];
  const Icon = g.icon;
  return (
    <Icon
      aria-hidden="true"
      focusable="false"
      strokeWidth={g.strokeWidth ?? 2}
      data-status-glyph={state}
      className={cn("shrink-0", SIZES[size].icon, g.color, g.className, className)}
    />
  );
}

export interface StatusIndicatorProps
  extends Omit<React.HTMLAttributes<HTMLSpanElement>, "children"> {
  state: ServerState;
  /** Visible text. Defaults to the state's label ("Running", "Restarting in 30s"). */
  label?: string;
  /** For "restarting": seconds until the restart, shown as "Restarting in 30s". */
  countdownSeconds?: number | null;
  size?: keyof typeof SIZES;
}

/** Shape + colour + text for a server state. The text is always rendered. */
export function StatusIndicator({
  state,
  label,
  countdownSeconds,
  size = "sm",
  className,
  ...rest
}: StatusIndicatorProps) {
  const text = label ?? statusText(state, countdownSeconds);
  return (
    <span
      data-status={state}
      className={cn(
        "inline-flex items-center font-bold whitespace-nowrap",
        SIZES[size].gap,
        SIZES[size].text,
        GLYPHS[state].color,
        className,
      )}
      {...rest}
    >
      <StatusGlyph state={state} size={size} />
      <span>{text}</span>
    </span>
  );
}
