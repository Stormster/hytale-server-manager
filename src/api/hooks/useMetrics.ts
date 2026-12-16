import { useQuery } from "@tanstack/react-query";
import { api } from "../client";
import type { InstanceMetricsSeries, SparklinesResponse } from "../metricsTypes";

export type {
  InstanceMetricsSeries,
  MetricsLatest,
  MetricsSeries,
  SparklineSeries,
  SparklinesResponse,
} from "../metricsTypes";

/** The backend samples every 5 s, so polling faster only repeats the same answer. */
export const METRICS_REFETCH_MS = 5000;
/** The backend keeps 30 minutes of history. */
export const METRICS_HISTORY_SECONDS = 1800;

export interface MetricsQueryOptions {
  /** Time buckets to return (the backend caps this at the samples in the window). */
  points?: number;
  /** Seconds of history, 5 to 1800. */
  window?: number;
  enabled?: boolean;
}

/**
 * History of one instance for charts. Polls every 5 s while the component
 * using it is mounted and the window is visible (react-query pauses
 * background polling), and stops when it unmounts.
 */
export function useMetricsSeries(instance: string | undefined, options: MetricsQueryOptions = {}) {
  const { points = 120, window = METRICS_HISTORY_SECONDS, enabled = true } = options;
  return useQuery<InstanceMetricsSeries>({
    queryKey: ["metrics", "series", instance, points, window],
    queryFn: () =>
      api<InstanceMetricsSeries>(
        `/api/metrics/series/${encodeURIComponent(instance ?? "")}?points=${points}&window=${window}`,
      ),
    enabled: enabled && !!instance,
    refetchInterval: METRICS_REFETCH_MS,
  });
}

/**
 * Every running instance's history, downsampled to the same buckets, plus each
 * one's latest values: one request for a whole dashboard of cards.
 */
export function useSparklines(options: MetricsQueryOptions = {}) {
  const { points = 60, window = METRICS_HISTORY_SECONDS, enabled = true } = options;
  return useQuery<SparklinesResponse>({
    queryKey: ["metrics", "sparklines", points, window],
    queryFn: () =>
      api<SparklinesResponse>(`/api/metrics/sparklines?points=${points}&window=${window}`),
    enabled,
    refetchInterval: METRICS_REFETCH_MS,
  });
}
