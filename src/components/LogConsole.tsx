import { useEffect, useMemo, useRef } from "react";
import { ScrollArea } from "@/components/ui/scroll-area";
import { CONSOLE_MAX_LINES } from "@/lib/consoleBuffer";
import { cn } from "@/lib/utils";

interface LogConsoleProps {
  lines: string[];
  className?: string;
}

export function LogConsole({ lines, className }: LogConsoleProps) {
  const bottomRef = useRef<HTMLDivElement>(null);

  // Show only the newest lines, like the server console; older ones are never rendered.
  const shown = useMemo(
    () => (lines.length > CONSOLE_MAX_LINES ? lines.slice(-CONSOLE_MAX_LINES) : lines),
    [lines],
  );
  const firstIndex = lines.length - shown.length;

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end", behavior: "instant" });
  }, [lines.length]);

  return (
    <ScrollArea className={cn("rounded-lg border bg-background font-mono text-sm", className)}>
      <div className="p-4 min-h-[200px]">
        {shown.length === 0 ? (
          <span className="text-muted-foreground">No output yet...</span>
        ) : (
          shown.map((line, i) => (
            // The index is the line's position in the full log, so keys survive trimming.
            <div
              key={firstIndex + i}
              className="text-foreground/90 leading-relaxed whitespace-pre-wrap"
            >
              {line}
            </div>
          ))
        )}
        <div ref={bottomRef} />
      </div>
    </ScrollArea>
  );
}
