import { memo, useMemo } from "react";
import { buildPaths, lastValue, niceDomain, type Sample } from "@/lib/chartPath";
import { cn } from "@/lib/utils";

const W = 96;
const H = 26;
const PAD = 2;

export interface SparklineProps {
  values: readonly Sample[];
  gaps?: readonly boolean[];
  /** Accessible name, e.g. "CPU history". */
  label: string;
  /** CPU and players start at 0; RAM hugs its data. */
  zeroBased: boolean;
  minSpan: number;
  /** Colour via currentColor, e.g. "text-status-running". */
  className?: string;
}

/** A tiny line chart. Nulls and restart gaps break the line; no data draws nothing. */
export const Sparkline = memo(function Sparkline({
  values,
  gaps,
  label,
  zeroBased,
  minSpan,
  className,
}: SparklineProps) {
  const { paths, last, y } = useMemo(() => {
    const domain = niceDomain(values, { zeroBased, minSpan });
    const n = values.length;
    const span = domain.max - domain.min || 1;
    const x = (i: number) => (n <= 1 ? W : (i / (n - 1)) * W);
    const y = (v: number) => H - PAD - ((v - domain.min) / span) * (H - PAD * 2);
    return { paths: buildPaths(values, gaps, { x, y }, H), last: lastValue(values), y };
  }, [values, gaps, zeroBased, minSpan]);

  const hasData = paths.lines.length > 0;
  return (
    <svg
      role="img"
      aria-label={hasData ? label : `${label}: no data`}
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      className={cn("block h-[26px] w-full overflow-visible", className)}
    >
      {paths.areas.map((d) => (
        <path key={d} d={d} fill="currentColor" fillOpacity="0.14" />
      ))}
      {paths.lines.map((d) => (
        <path
          key={d}
          d={d}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {hasData && last !== null && values[values.length - 1] != null && (
        <path
          d={`M${W} ${y(last)}h0`}
          fill="none"
          stroke="currentColor"
          strokeWidth="4"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  );
});
