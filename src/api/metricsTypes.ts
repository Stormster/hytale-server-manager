/** Shapes of /api/metrics (backend/api/metrics.py, backend/services/metrics.py). */

/** History of one instance as columns. Null means no data; gap marks a restart. */
export interface MetricsSeries {
  /** Epoch seconds. With `points` set, each bucket is stamped with its end. */
  t: number[];
  cpu_percent: (number | null)[];
  ram_mb: (number | null)[];
  players: (number | null)[];
  /** True where the server restarted: draw a break. */
  gap: boolean[];
}

export interface InstanceMetricsSeries extends MetricsSeries {
  instance: string;
  running: boolean;
  interval_seconds: number;
  window_seconds: number;
  points: number;
}

export interface MetricsLatest {
  ram_mb: number | null;
  cpu_percent: number | null;
  players: number | null;
}

export interface SparklineSeries extends InstanceMetricsSeries {
  /** The newest sample, or null when it is stale (server just stopped). */
  latest: MetricsLatest | null;
}

export interface SparklinesResponse {
  interval_seconds: number;
  window_seconds: number;
  points: number;
  /** Every instance with history, keyed by name. */
  instances: Record<string, SparklineSeries>;
}
