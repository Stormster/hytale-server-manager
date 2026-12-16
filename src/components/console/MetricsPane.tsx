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

const noValue = { value: "—" };

/** CPU, RAM and player charts of one instance. Polls only while mounted. */
export const MetricsPane = memo(function MetricsPane({ instance }: { instance: string }) {
  const { data } = useMetricsSeries(instance, { points: 120, window: 1800 });
  return (
    <div>
      <MetricChart
        title="CPU · 30 min"
        values={data?.cpu_percent ?? []}
        gaps={data?.gap}
        zeroBased
        minSpan={10}
        formatTick={(v) => `${Math.round(v)}%`}
        formatLatest={(v) =>
          v === null ? { ...noValue, unit: "%" } : { value: String(Math.round(v)), unit: "%" }
        }
      />
      <MetricChart
        title="RAM · 30 min"
        values={data?.ram_mb ?? []}
        gaps={data?.gap}
        zeroBased={false}
        minSpan={256}
        formatTick={ramTick}
        formatLatest={(v) => formatRam(v)}
      />
      <MetricChart
        title="Players · 30 min"
        values={data?.players ?? []}
        gaps={data?.gap}
        zeroBased
        minSpan={4}
        formatTick={(v) => String(Math.round(v))}
        formatLatest={(v) => ({ value: v === null ? "—" : String(v), unit: "online" })}
      />
    </div>
  );
});
