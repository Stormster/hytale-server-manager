/** Pure geometry for the console's small SVG charts. */

export type Sample = number | null;

/**
 * Indices of continuous runs. A null value breaks the line, and so does a
 * restart gap (the run starts again at the gap index), so nothing is ever
 * drawn across missing data or a restart.
 */
export function splitSegments(values: readonly Sample[], gaps?: readonly boolean[]): number[][] {
  const segments: number[][] = [];
  let current: number[] = [];
  const close = () => {
    if (current.length) segments.push(current);
    current = [];
  };
  for (let i = 0; i < values.length; i++) {
    if (gaps?.[i]) close();
    if (values[i] === null || values[i] === undefined) {
      close();
      continue;
    }
    current.push(i);
  }
  close();
  return segments;
}

export interface Scale {
  x: (index: number) => number;
  y: (value: number) => number;
}

export interface ChartPaths {
  /** One `M ... L ...` path per continuous run. */
  lines: string[];
  /** Closed fill paths, for runs of two or more points. */
  areas: string[];
}

const f = (n: number) => String(Math.round(n * 100) / 100);

export function buildPaths(
  values: readonly Sample[],
  gaps: readonly boolean[] | undefined,
  scale: Scale,
  baseY: number,
): ChartPaths {
  const lines: string[] = [];
  const areas: string[] = [];
  for (const seg of splitSegments(values, gaps)) {
    const pts = seg.map((i) => [scale.x(i), scale.y(values[i] as number)] as const);
    if (pts.length === 1) {
      // A lone sample: a zero-length line renders as a dot with round caps.
      lines.push(`M${f(pts[0][0])} ${f(pts[0][1])}h0`);
      continue;
    }
    const d = pts.map(([x, y], n) => `${n === 0 ? "M" : "L"}${f(x)} ${f(y)}`).join("");
    lines.push(d);
    const first = pts[0];
    const last = pts[pts.length - 1];
    areas.push(`M${f(first[0])} ${f(baseY)}${d.replace(/^M/, "L")}L${f(last[0])} ${f(baseY)}Z`);
  }
  return { lines, areas };
}

/** Indices where the server restarted, for vertical markers. */
export function gapIndices(gaps: readonly boolean[] | undefined): number[] {
  const out: number[] = [];
  gaps?.forEach((g, i) => {
    if (g) out.push(i);
  });
  return out;
}

/** The newest non-null value, or null when there is none. */
export function lastValue(values: readonly Sample[]): number | null {
  for (let i = values.length - 1; i >= 0; i--) {
    const v = values[i];
    if (v !== null && v !== undefined) return v;
  }
  return null;
}

function niceStep(raw: number): number {
  const pow = 10 ** Math.floor(Math.log10(raw));
  const frac = raw / pow;
  const nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return nice * pow;
}

export interface Domain {
  min: number;
  max: number;
}

/**
 * A rounded y-range covering the data. `zeroBased` pins the floor at 0 (CPU,
 * players); otherwise the range hugs the data (RAM). `minSpan` keeps a flat
 * line from filling the whole height with noise.
 */
export function niceDomain(
  values: readonly Sample[],
  options: { zeroBased: boolean; minSpan: number },
): Domain {
  const present = values.filter((v): v is number => v !== null && v !== undefined);
  if (present.length === 0) return { min: 0, max: options.minSpan };
  let lo = options.zeroBased ? 0 : Math.min(...present);
  let hi = Math.max(...present);
  if (hi - lo < options.minSpan) {
    if (options.zeroBased) hi = lo + options.minSpan;
    else {
      const mid = (hi + lo) / 2;
      lo = mid - options.minSpan / 2;
      hi = mid + options.minSpan / 2;
    }
  }
  const step = niceStep((hi - lo) / 3);
  let min = Math.floor(lo / step) * step;
  if (!options.zeroBased && min < 0) min = 0;
  let max = Math.ceil(hi / step) * step;
  if (max <= min) max = min + step;
  return { min, max };
}
