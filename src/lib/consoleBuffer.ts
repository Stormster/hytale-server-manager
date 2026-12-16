import { type AnsiSegment, parseAnsi } from "./ansiParser";

/** Lines kept in the console buffer (older ones are dropped). */
export const CONSOLE_MAX_LINES = 5000;
/** Incoming lines are flushed to subscribers at most this often. */
export const CONSOLE_FLUSH_MS = 60;

export type LogLevel = "info" | "warn" | "error" | "other";

export interface LinePart {
  text: string;
  color?: string;
  bold?: boolean;
  /** Set when this part is a clickable link. */
  url?: string;
}

/** One console line, parsed once when it enters the buffer. */
export interface LogEntry {
  /** Monotonic sequence number: stable across trimming (never the array index). */
  id: number;
  /** The line as received, escape codes included. */
  raw: string;
  /** The line without escape codes. */
  plain: string;
  /** `plain`, lower-cased for case-insensitive search. */
  lower: string;
  /** Time of day from the line prefix (HH:MM:SS), or null. */
  time: string | null;
  level: LogLevel;
  /** Level word as printed (INFO, WARN, DEBUG, ...), or null when the line has no prefix. */
  levelLabel: string | null;
  /** The message with the prefix removed, split into styled and linked parts. */
  parts: LinePart[];
}

const URL_RE = /(https?:\/\/[^\s<>"{}|\\^`[\]]+)/g;
const TIME_RE = /\b(\d{2}:\d{2}:\d{2})/;
const LEVEL_RE = /\b(TRACE|DEBUG|FINEST|FINER|FINE|CONFIG|INFO|WARNING|WARN|SEVERE|ERROR|FATAL)\b/i;
const FIRST_BRACKET_RE = /^\s*\[([^\]]{1,80})\][ \t]*/;
const SECOND_BRACKET_RE = /^\[([^\]]{1,40})\][ \t]*:?[ \t]*/;
/** Stack-trace style continuation lines that belong to the line above. */
const CONTINUATION_RE = /^\s+(?:at\s|\.\.\.\s*\d+\s+more)|^\s*Caused by:/;

export function levelFromWord(word: string): LogLevel {
  switch (word.toUpperCase()) {
    case "INFO":
      return "info";
    case "WARN":
    case "WARNING":
      return "warn";
    case "ERROR":
    case "SEVERE":
    case "FATAL":
      return "error";
    default:
      return "other";
  }
}

interface Prefix {
  length: number;
  time: string | null;
  word: string;
}

/**
 * Read a log prefix such as `[2026/01/13 14:09:02   INFO] ` or
 * `[14:09:02] [Server thread/INFO]: `. Returns null when the line has none.
 */
function readPrefix(plain: string): Prefix | null {
  const first = FIRST_BRACKET_RE.exec(plain);
  if (!first) return null;
  const time = TIME_RE.exec(first[1])?.[1] ?? null;
  const level = LEVEL_RE.exec(first[1]);
  if (level) return { length: first[0].length, time, word: level[1].toUpperCase() };
  if (!time) return null;
  const second = SECOND_BRACKET_RE.exec(plain.slice(first[0].length));
  const level2 = second ? LEVEL_RE.exec(second[1]) : null;
  if (!second || !level2) return null;
  return { length: first[0].length + second[0].length, time, word: level2[1].toUpperCase() };
}

/** Classify a plain line by its prefix. Lines without a recognised prefix are "other". */
export function classifyLine(plain: string): { level: LogLevel; word: string | null } {
  const prefix = readPrefix(plain);
  return prefix
    ? { level: levelFromWord(prefix.word), word: prefix.word }
    : { level: "other", word: null };
}

function splitUrls(segment: AnsiSegment): LinePart[] {
  const { text, color, bold } = segment;
  const out: LinePart[] = [];
  const re = new RegExp(URL_RE.source, "g");
  let last = 0;
  let m: RegExpExecArray | null = re.exec(text);
  while (m !== null) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), color, bold });
    out.push({ text: m[1], color, bold, url: m[1] });
    last = re.lastIndex;
    m = re.exec(text);
  }
  if (last < text.length) out.push({ text: text.slice(last), color, bold });
  return out;
}

/** Drop the first `count` characters of the concatenated segment text. */
function dropChars(segments: AnsiSegment[], count: number): AnsiSegment[] {
  const out: AnsiSegment[] = [];
  let left = count;
  for (const seg of segments) {
    if (left >= seg.text.length) {
      left -= seg.text.length;
      continue;
    }
    out.push(left > 0 ? { ...seg, text: seg.text.slice(left) } : seg);
    left = 0;
  }
  return out;
}

/** Parse one raw line into a LogEntry. Runs once per line, never per render. */
export function parseLogLine(raw: string, id: number, previousLevel?: LogLevel): LogEntry {
  const segments = parseAnsi(raw).filter((s) => s.text);
  const plain = segments.map((s) => s.text).join("");
  const prefix = readPrefix(plain);
  let level: LogLevel = "other";
  let levelLabel: string | null = null;
  let time: string | null = null;
  let body = segments;
  if (prefix) {
    level = levelFromWord(prefix.word);
    levelLabel = prefix.word;
    time = prefix.time;
    body = dropChars(segments, prefix.length);
  } else if (
    (previousLevel === "error" || previousLevel === "warn") &&
    CONTINUATION_RE.test(plain)
  ) {
    level = previousLevel;
  }
  const parts = body.flatMap(splitUrls);
  return {
    id,
    raw,
    plain,
    lower: plain.toLowerCase(),
    time,
    level,
    levelLabel,
    parts: parts.length ? parts : [{ text: plain }],
  };
}

export interface ConsoleSnapshot {
  /** The buffered lines, oldest first. A new array whenever the content changes. */
  entries: readonly LogEntry[];
  /** Id of the newest entry ever added (0 when none): survives trimming and clearing. */
  lastId: number;
  /** Entries per level currently in the buffer. */
  counts: Readonly<Record<LogLevel, number>>;
}

const EMPTY_COUNTS: Readonly<Record<LogLevel, number>> = {
  info: 0,
  warn: 0,
  error: 0,
  other: 0,
};

export interface ConsoleStoreOptions {
  capacity?: number;
  flushMs?: number;
}

/**
 * A bounded line buffer with batched updates, shaped for useSyncExternalStore.
 * `push` only queues; the queue is flushed once per `flushMs`, so a burst of
 * thousands of lines causes one notification and one parse pass, and lines that
 * would be trimmed right away are never parsed.
 */
export class ConsoleStore {
  private readonly capacity: number;
  private readonly flushMs: number;
  private pending: string[] = [];
  private entries: LogEntry[] = [];
  private nextId = 1;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<() => void>();
  private snapshot: ConsoleSnapshot = { entries: [], lastId: 0, counts: EMPTY_COUNTS };

  constructor(options: ConsoleStoreOptions = {}) {
    this.capacity = Math.max(1, options.capacity ?? CONSOLE_MAX_LINES);
    this.flushMs = options.flushMs ?? CONSOLE_FLUSH_MS;
  }

  push(line: string): void {
    if (line.includes("\n")) {
      for (const part of line.split(/\r?\n/)) this.pending.push(part);
    } else {
      this.pending.push(line);
    }
    if (this.pending.length > this.capacity * 2) {
      // Lines cut unparsed still consume ids, so ids keep matching arrival order.
      this.nextId += this.pending.length - this.capacity;
      this.pending = this.pending.slice(-this.capacity);
    }
    if (this.timer === null) this.timer = setTimeout(() => this.flush(), this.flushMs);
  }

  /** Parse and publish everything queued so far. */
  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pending.length === 0) return;
    const queued = this.pending;
    this.pending = [];
    const take = queued.length > this.capacity ? queued.slice(-this.capacity) : queued;
    // Lines cut here still consume ids, so ids keep matching arrival order.
    this.nextId += queued.length - take.length;
    let previous = this.entries[this.entries.length - 1]?.level;
    const added: LogEntry[] = [];
    for (const raw of take) {
      const entry = parseLogLine(raw, this.nextId++, previous);
      previous = entry.level;
      added.push(entry);
    }
    const merged = this.entries.concat(added);
    this.entries =
      merged.length > this.capacity ? merged.slice(merged.length - this.capacity) : merged;
    this.publish();
  }

  /** Empty the view at once. Queued lines are dropped too. */
  clear(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = [];
    this.entries = [];
    this.publish();
  }

  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pending = [];
    this.listeners.clear();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ConsoleSnapshot => this.snapshot;

  private publish(): void {
    const counts = { info: 0, warn: 0, error: 0, other: 0 };
    for (const e of this.entries) counts[e.level]++;
    this.snapshot = { entries: this.entries, lastId: this.nextId - 1, counts };
    for (const l of this.listeners) l();
  }
}
