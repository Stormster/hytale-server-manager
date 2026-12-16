import { memo } from "react";
import { useMetricsSeries } from "@/api/hooks/useMetrics";
import { MetricChart } from "@/components/console/MetricChart";

function formatRam(mb: number | null): { value: string; unit: string } {
  if (mb === null) return { value: "—", unit: "MB" };
  return mb >= 1024
    ? { value: (mb / 1024).toFixed(1), unit: "GB" }
    : { value: String(Math.round(mb)), unit: "MB" };
}

/** Tick labels share the unit of the axis: GB once the axis passes 1 GB. */
function ramTick(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1).replace(/\.0$/, "")}G` : `${Math.round(mb)}M`;
}

const EMPTY: readonly (number | null)[] = [];
const fmtCpuTick = (v: number) => `${Math.round(v)}%`;
const fmtCpuLatest = (v: number | null) => ({
  value: v === null ? "—" : String(Math.round(v)),
  unit: "%",
});
const fmtPlayersTick = (v: number) => String(Math.round(v));
const fmtPlayersLatest = (v: number | null) => ({
  value: v === null ? "—" : String(v),
  unit: "online",
});

/** CPU, RAM and player charts of one instance. Polls only while mounted. */
export const MetricsPane = memo(function MetricsPane({ instance }: { instance: string }) {
  const { data } = useMetricsSeries(instance, { points: 120, window: 1800 });
  return (
    <div>
      <MetricChart
        title="CPU · 30 min"
        values={data?.cpu_percent ?? EMPTY}
        gaps={data?.gap}
        zeroBased
        minSpan={10}
        formatTick={fmtCpuTick}
        formatLatest={fmtCpuLatest}
      />
      <MetricChart
        title="RAM · 30 min"
        values={data?.ram_mb ?? EMPTY}
        gaps={data?.gap}
        zeroBased={false}
        minSpan={256}
        formatTick={ramTick}
        formatLatest={formatRam}
      />
      <MetricChart
        title="Players · 30 min"
        values={data?.players ?? EMPTY}
        gaps={data?.gap}
        zeroBased
        minSpan={4}
        formatTick={fmtPlayersTick}
        formatLatest={fmtPlayersLatest}
      />
    </div>
  );
});
