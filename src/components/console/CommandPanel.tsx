import { History, Star, X } from "lucide-react";
import type { HistoryItem } from "@/lib/useCommandHistory";

export interface FavoriteCommand {
  command: string;
  hint?: string;
}

interface CommandPanelProps {
  favorites: readonly FavoriteCommand[];
  history: readonly HistoryItem[];
  onInsert: (command: string, hint?: string) => void;
  onToggleFavorite: (command: string) => void;
  onClearHistory: () => void;
  disabled?: boolean;
}

const HEADING =
  "flex items-center gap-1.5 px-3 pt-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground";

function timeOf(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Favorite commands, then recently sent ones. Clicking puts the command in the box. */
export function CommandPanel({
  favorites,
  history,
  onInsert,
  onToggleFavorite,
  onClearHistory,
  disabled,
}: CommandPanelProps) {
  return (
    <div className="pb-3">
      <h3 className={HEADING}>
        <Star className="h-3 w-3" aria-hidden /> Favorites
      </h3>
      {favorites.length === 0 ? (
        <p className="px-3 py-1 text-xs text-muted-foreground">
          Star a command in the Commands menu, or press Ctrl+D in the box.
        </p>
      ) : (
        <ul>
          {favorites.map((f) => (
            <li key={f.command} className="group flex items-center">
              <button
                type="button"
                onClick={() => onToggleFavorite(f.command)}
                className="shrink-0 py-1 pr-1 pl-3 text-status-busy"
                title="Remove from favorites"
                aria-label={`Remove ${f.command.trim()} from favorites`}
              >
                <Star className="h-3.5 w-3.5 fill-current" />
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onInsert(f.command, f.hint)}
                className="min-w-0 flex-1 truncate py-1 pr-3 text-left font-mono text-[13px] hover:bg-accent disabled:opacity-60"
                title={f.command.trim()}
              >
                {f.command.trim()}
              </button>
            </li>
          ))}
        </ul>
      )}
      <h3 className={HEADING}>
        <History className="h-3 w-3" aria-hidden /> History
        {history.length > 0 && (
          <button
            type="button"
            onClick={onClearHistory}
            className="ml-auto rounded p-0.5 normal-case hover:bg-accent hover:text-foreground"
            title="Clear history"
            aria-label="Clear history"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </h3>
      {history.length === 0 ? (
        <p className="px-3 py-1 text-xs text-muted-foreground">Commands you send appear here.</p>
      ) : (
        <ul>
          {history.map((h) => (
            <li key={h.command}>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onInsert(h.command)}
                className="flex w-full items-center gap-2 px-3 py-1 text-left hover:bg-accent disabled:opacity-60"
                title={h.command}
              >
                <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{h.command}</span>
                <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                  {timeOf(h.at)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
