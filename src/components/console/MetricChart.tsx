import { memo, useMemo } from "react";
import { buildPaths, gapIndices, lastValue, niceDomain, type Sample } from "@/lib/chartPath";

const W = 300;
const H = 64;
const PAD = 3;

export interface MetricChartProps {
  title: string;
  values: readonly Sample[];
  gaps?: readonly boolean[];
  /** CPU and players start at 0; RAM hugs its data. */
  zeroBased: boolean;
  /** Smallest y-range shown, so a flat line does not look like a spike. */
  minSpan: number;
  /** Axis tick label, e.g. "60%". */
  formatTick: (value: number) => string;
  /** Latest value as a big number and its unit; "—" when unknown. */
  formatLatest: (value: number | null) => { value: string; unit: string };
  /** Time labels under the plot, oldest first. */
  xLabels?: readonly string[];
}

const DEFAULT_X_LABELS = ["-30m", "-20m", "-10m", "now"];

export const MetricChart = memo(function MetricChart({
  title,
  values,
  gaps,
  zeroBased,
  minSpan,
  formatTick,
  formatLatest,
  xLabels = DEFAULT_X_LABELS,
}: MetricChartProps) {
  const { domain, paths, markers, latest, hasData } = useMemo(() => {
    const domain = niceDomain(values, { zeroBased, minSpan });
    const n = values.length;
    const span = domain.max - domain.min || 1;
    const x = (i: number) => (n <= 1 ? W : (i / (n - 1)) * W);
    const y = (v: number) => H - PAD - ((v - domain.min) / span) * (H - PAD * 2);
    const paths = buildPaths(values, gaps, { x, y }, H);
    return {
      domain,
      paths,
      markers: gapIndices(gaps).map(x),
      latest: lastValue(values),
      hasData: paths.lines.length > 0,
    };
  }, [values, gaps, zeroBased, minSpan]);

  const shown = formatLatest(latest);
  const mid = (domain.min + domain.max) / 2;

  return (
    <section
      className="border-b px-3 py-2.5"
      aria-label={`${title}: ${hasData ? `${shown.value} ${shown.unit}` : "no data"}`}
    >
      <div className="mb-1.5 flex items-baseline justify-between">
        <h3 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          {title}
        </h3>
        <span className="tabular-nums">
          <span className="text-lg font-bold leading-none">{shown.value}</span>
          <span className="ml-1 text-xs text-muted-foreground">{shown.unit}</span>
        </span>
      </div>
      <div className="flex gap-1.5">
        <div className="flex h-16 w-9 shrink-0 flex-col justify-between text-right text-[10px] tabular-nums text-muted-foreground">
          <span>{formatTick(domain.max)}</span>
          <span>{formatTick(mid)}</span>
          <span>{formatTick(domain.min)}</span>
        </div>
        <div className="relative h-16 min-w-0 flex-1 text-emerald-400">
          <svg
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            className="h-full w-full overflow-visible"
            role="img"
            aria-label={`${title} over the last 30 minutes`}
          >
            <line
              x1="0"
              y1={H / 2}
              x2={W}
              y2={H / 2}
              className="stroke-border"
              strokeWidth="1"
              vectorEffect="non-scaling-stroke"
            />
            <line
              x1="0"
              y1={H - 0.5}
              x2={W}
              y2={H - 0.5}
              className="stroke-border"
              strokeWidth="1"
              vectorEffect="non-scaling-stroke"
            />
            {markers.map((mx) => (
              <line
                key={mx}
                x1={mx}
                y1="0"
                x2={mx}
                y2={H}
                className="stroke-muted-foreground"
                strokeOpacity="0.6"
                strokeDasharray="3 3"
                strokeWidth="1"
                vectorEffect="non-scaling-stroke"
              />
            ))}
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
          </svg>
          {!hasData && (
            <span className="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">
              No data yet
            </span>
          )}
        </div>
      </div>
      <div className="mt-1 flex justify-between pl-[2.625rem] text-[10px] text-muted-foreground">
        {xLabels.map((l) => (
          <span key={l}>{l}</span>
        ))}
      </div>
    </section>
  );
});
