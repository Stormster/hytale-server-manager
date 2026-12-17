interface InfoRowProps {
  label: string;
  value: string;
  /** Secondary text under the value (a path, say): smaller, muted, wraps anywhere, selectable. */
  detail?: string;
}

/** Split "Java 25.0.2 (C:\path\java.exe)" into the headline and the parenthesised path. */
export function splitTrailingDetail(text: string): { value: string; detail?: string } {
  const match = /^(.+?) \((.+)\)$/.exec(text);
  if (!match) return { value: text };
  return { value: match[1], detail: match[2] };
}

export function InfoRow({ label, value, detail }: InfoRowProps) {
  return (
    <div className="flex items-start justify-between gap-4 py-1">
      <span className="shrink-0 text-sm text-muted-foreground">{label}</span>
      <div className="min-w-0 text-right">
        <div className="break-words text-sm font-semibold text-foreground tabular-nums">
          {value}
        </div>
        {detail && (
          <div
            title={detail}
            className="mt-0.5 select-text break-all text-xs font-normal text-muted-foreground"
          >
            {detail}
          </div>
        )}
      </div>
    </div>
  );
}
