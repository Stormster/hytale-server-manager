import { type Ref, useCallback, useImperativeHandle, useRef, useState } from "react";
import { api } from "@/api/client";
import { CommandsMenu } from "@/components/console/CommandsMenu";
import type { ConsoleCommand } from "@/lib/consoleCommands";
import { boostStatusPolling } from "@/lib/statusPolling";

export interface CommandBarHandle {
  /** Put a command in the box and focus it. */
  insert: (command: string, hint?: string) => void;
}

interface CommandBarProps {
  ref?: Ref<CommandBarHandle>;
  running: boolean;
  customCommands: ConsoleCommand[];
  /** Commands sent before, newest first, for the up/down keys. */
  history: readonly string[];
  isFavorite: (command: string) => boolean;
  onToggleFavorite: (command: string) => void;
  onRefreshCustomCommands: () => void;
  onAddCustomCommands?: () => void;
  onSent: (command: string) => void;
}

/**
 * The command box. The text lives here, so typing re-renders only this
 * component, never the log above it.
 */
export function CommandBar({
  ref,
  running,
  customCommands,
  history,
  isFavorite,
  onToggleFavorite,
  onRefreshCustomCommands,
  onAddCustomCommands,
  onSent,
}: CommandBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [command, setCommand] = useState("");
  const [helperText, setHelperText] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const historyIndexRef = useRef(-1);

  const insert = useCallback(
    (cmd: string, hint?: string) => {
      if (!running) return;
      setCommand(cmd);
      setHelperText(hint ?? null);
      historyIndexRef.current = -1;
      requestAnimationFrame(() => {
        const input = inputRef.current;
        if (input) {
          input.focus();
          input.setSelectionRange(cmd.length, cmd.length);
        }
      });
    },
    [running],
  );
  useImperativeHandle(ref, () => ({ insert }), [insert]);

  const send = useCallback(async () => {
    const cmd = command.trim();
    if (!cmd || !running || sending) return;
    setSending(true);
    setCommand("");
    setHelperText(null);
    historyIndexRef.current = -1;
    try {
      await api("/api/server/command", {
        method: "POST",
        body: JSON.stringify({ command: `${cmd}\n` }),
      });
      // A typed stop shuts the server down: watch the status closely until it has.
      if (/^\/?stop(\s|$)/i.test(cmd)) boostStatusPolling();
      onSent(cmd);
    } catch {
      // Ignore - server might not support stdin
    } finally {
      setSending(false);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [command, running, sending, onSent]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void send();
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const next = historyIndexRef.current + (e.key === "ArrowUp" ? 1 : -1);
      if (next < -1 || next >= history.length) return;
      historyIndexRef.current = next;
      setCommand(next === -1 ? "" : history[next]);
      setHelperText(null);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d" && command.trim()) {
      e.preventDefault();
      onToggleFavorite(command.trim());
    }
  };

  return (
    <div className="flex items-center gap-2 border-t p-2">
      <CommandsMenu
        customCommands={customCommands}
        isFavorite={isFavorite}
        onToggleFavorite={onToggleFavorite}
        onInsert={insert}
        onOpen={onRefreshCustomCommands}
        onAddCustomCommands={onAddCustomCommands}
        disabled={sending}
      />
      <div className="relative flex min-w-0 flex-1 items-center">
        <span
          className="pointer-events-none absolute left-3 font-mono text-sm font-bold text-primary"
          aria-hidden
        >
          &gt;
        </span>
        <input
          ref={inputRef}
          type="text"
          value={command}
          onChange={(e) => {
            setCommand(e.target.value);
            setHelperText(null);
            historyIndexRef.current = -1;
          }}
          onKeyDown={handleKeyDown}
          placeholder={
            helperText ? undefined : running ? "Type a command..." : "Server is not running"
          }
          aria-label="Server command"
          className="min-w-0 flex-1 rounded-md border bg-background py-2 pr-3 pl-7 font-mono text-sm placeholder:text-muted-foreground focus:outline-hidden focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          disabled={sending || !running}
        />
        {helperText && (
          <div
            className="pointer-events-none absolute inset-y-0 left-7 flex select-none items-center font-mono text-sm"
            aria-hidden
          >
            <span className="invisible whitespace-pre">{command}</span>
            <span className="text-muted-foreground">{helperText}</span>
          </div>
        )}
      </div>
      <div className="hidden items-center gap-3 text-[11px] text-muted-foreground min-[1600px]:flex">
        <span>
          <kbd className="rounded border px-1">↑</kbd>
          <kbd className="rounded border px-1">↓</kbd> history
        </span>
        <span>
          <kbd className="rounded border px-1">Ctrl</kbd>+
          <kbd className="rounded border px-1">D</kbd> favorite
        </span>
      </div>
      <button
        type="button"
        onClick={() => void send()}
        disabled={!command.trim() || sending || !running}
        className="shrink-0 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
      >
        Send
      </button>
    </div>
  );
}
