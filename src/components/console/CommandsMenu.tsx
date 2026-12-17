import { ChevronDown, ChevronRight, List, Plus, Star } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type ConsoleCommand, getMainCommandsList } from "@/lib/consoleCommands";
import { cn } from "@/lib/utils";

/** Favorites are stored under the command text; a command with sub-commands ends in a space. */
export function favoriteKey(item: ConsoleCommand): string {
  return item.subCommands?.length
    ? item.command + (item.command.endsWith(" ") ? "" : " ")
    : item.command;
}

function CommandRow({
  command,
  hint,
  isFavorite,
  onInsert,
  onToggleFavorite,
  showFavorite = true,
  onHover,
}: {
  command: string;
  hint?: string;
  isFavorite: boolean;
  onInsert: () => void;
  onToggleFavorite: () => void;
  showFavorite?: boolean;
  /** Called on mouse enter to clear the sub-command panel (when this row is in the main list). */
  onHover?: () => void;
}) {
  return (
    <div className="flex items-center gap-1" onMouseEnter={() => onHover?.()}>
      {showFavorite ? (
        <button
          type="button"
          className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-status-busy"
          onClick={(e) => {
            e.stopPropagation();
            onToggleFavorite();
          }}
          title={isFavorite ? "Remove from favorites" : "Add to favorites"}
        >
          <Star className={cn("h-3.5 w-3.5", isFavorite && "fill-status-busy text-status-busy")} />
        </button>
      ) : (
        <span className="w-6 shrink-0" aria-hidden />
      )}
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center overflow-hidden px-2 py-1.5 text-left font-mono text-sm hover:bg-accent"
        onClick={onInsert}
      >
        <span className="min-w-0 truncate">
          {command.trim()}
          {hint && <span className="ml-1 text-muted-foreground">{hint}</span>}
        </span>
      </button>
    </div>
  );
}

function MainCommandRow({
  item,
  isFavorite,
  onInsert,
  onToggleFavorite,
  onHover,
}: {
  item: ConsoleCommand;
  isFavorite: boolean;
  onInsert: (cmd: string, hint?: string) => void;
  onToggleFavorite: (cmd: string) => void;
  onHover: (item: ConsoleCommand | null) => void;
}) {
  const displayCmd = favoriteKey(item);
  return (
    <div
      className="group flex items-center gap-1"
      onMouseEnter={() => onHover(item.subCommands?.length ? item : null)}
    >
      <button
        type="button"
        className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-status-busy"
        onClick={(e) => {
          e.stopPropagation();
          onToggleFavorite(displayCmd);
        }}
        title={isFavorite ? "Remove from favorites" : "Add to favorites"}
      >
        <Star className={cn("h-3.5 w-3.5", isFavorite && "fill-status-busy text-status-busy")} />
      </button>
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden px-2 py-1.5 text-left font-mono text-sm hover:bg-accent"
        onClick={() => onInsert(item.command, item.hint)}
      >
        <span className="min-w-0 truncate">
          {item.command.trim()}
          {item.hint && !item.subCommands && (
            <span className="ml-1 text-muted-foreground">{item.hint}</span>
          )}
        </span>
        {item.subCommands?.length ? (
          <ChevronRight
            className="ml-auto h-3 w-3 shrink-0 text-muted-foreground"
            aria-label="Has sub-commands"
          />
        ) : null}
      </button>
    </div>
  );
}

const PANEL =
  "min-w-56 w-max max-w-[min(28rem,85vw)] max-h-72 overflow-y-auto overflow-x-hidden border bg-popover py-1";
const HEADING = "px-2 py-1.5 text-xs uppercase tracking-wider text-muted-foreground";

interface CommandsMenuProps {
  customCommands: ConsoleCommand[];
  isFavorite: (command: string) => boolean;
  onToggleFavorite: (command: string) => void;
  onInsert: (command: string, hint?: string) => void;
  onOpen: () => void;
  onAddCustomCommands?: () => void;
  disabled?: boolean;
}

/** The "Commands" dropdown above the command box: built-in and addon commands with sub-commands. */
export function CommandsMenu({
  customCommands,
  isFavorite,
  onToggleFavorite,
  onInsert,
  onOpen,
  onAddCustomCommands,
  disabled,
}: CommandsMenuProps) {
  const [open, setOpen] = useState(false);
  const [hoveredWithSubs, setHoveredWithSubs] = useState<ConsoleCommand | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
        setHoveredWithSubs(null);
      }
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const builtIn = getMainCommandsList([]);
  const favBuiltIn = builtIn.filter((c) => isFavorite(favoriteKey(c)));
  const restBuiltIn = builtIn.filter((c) => !isFavorite(favoriteKey(c)));
  const favCustom = customCommands.filter((c) => isFavorite(favoriteKey(c)));
  const restCustom = customCommands
    .filter((c) => !isFavorite(favoriteKey(c)))
    .sort((a, b) => a.command.localeCompare(b.command));
  const favorites = [...favBuiltIn, ...favCustom].sort((a, b) =>
    favoriteKey(a).localeCompare(favoriteKey(b)),
  );

  const insert = (cmd: string, hint?: string) => {
    onInsert(cmd, hint);
    setOpen(false);
    setHoveredWithSubs(null);
  };

  const row = (item: ConsoleCommand, favored: boolean) =>
    item.subCommands?.length ? (
      <MainCommandRow
        key={item.command}
        item={item}
        isFavorite={favored}
        onInsert={insert}
        onToggleFavorite={onToggleFavorite}
        onHover={setHoveredWithSubs}
      />
    ) : (
      <CommandRow
        key={item.command}
        command={item.command}
        hint={item.hint}
        isFavorite={favored}
        onInsert={() => insert(item.command, item.hint)}
        onToggleFavorite={() => onToggleFavorite(item.command)}
        onHover={() => setHoveredWithSubs(null)}
      />
    );

  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center">
      <button
        type="button"
        onClick={() => {
          if (!open) onOpen();
          setOpen(!open);
        }}
        className={cn(
          "flex items-center gap-1.5 rounded-md border bg-background px-3 py-2 font-mono text-sm hover:bg-accent focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-50",
          open && "bg-accent",
        )}
        disabled={disabled}
        title="View commands"
      >
        <List className="h-3.5 w-3.5" />
        Commands
        <ChevronDown className={cn("h-3 w-3 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div
          className="absolute bottom-full left-0 z-50 mb-1 flex"
          onMouseLeave={() => setHoveredWithSubs(null)}
        >
          <div
            className={cn(
              PANEL,
              "shadow-lg",
              hoveredWithSubs?.subCommands?.length ? "rounded-l-md border-r-0" : "rounded-md",
            )}
          >
            <div className={HEADING}>Click to insert</div>
            {favorites.length > 0 && (
              <>
                {favorites.map((item) => row(item, true))}
                <div className="my-1 border-t" aria-hidden />
              </>
            )}
            {restBuiltIn.map((item) => row(item, false))}
            <div className="my-1 border-t" aria-hidden />
            <div className={HEADING}>CUSTOM COMMANDS</div>
            {restCustom.map((item) => row(item, false))}
            {onAddCustomCommands && (
              <button
                type="button"
                onClick={() => {
                  onAddCustomCommands();
                  setOpen(false);
                }}
                className="mx-2 mt-0.5 mb-1 flex w-[calc(100%-0.5rem)] items-center justify-center gap-1.5 rounded-md border border-dashed py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                title="Open Experimental → Custom console commands to add or edit"
              >
                <Plus className="h-3.5 w-3.5" />
                Add New
              </button>
            )}
          </div>
          {hoveredWithSubs?.subCommands && hoveredWithSubs.subCommands.length > 0 && (
            <div key={hoveredWithSubs.command} className={cn(PANEL, "rounded-r-md shadow-lg")}>
              <div className={HEADING}>Sub-commands</div>
              {hoveredWithSubs.subCommands.map((sub) => (
                <CommandRow
                  key={sub.command}
                  command={sub.command}
                  hint={sub.hint}
                  isFavorite={false}
                  onInsert={() => insert(sub.command, sub.hint)}
                  onToggleFavorite={() => {}}
                  showFavorite={false}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
