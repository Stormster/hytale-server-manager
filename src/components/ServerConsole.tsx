import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchAddonCustomCommands } from "@/components/Addon";
import { CommandBar, type CommandBarHandle } from "@/components/console/CommandBar";
import { CommandPanel, type FavoriteCommand } from "@/components/console/CommandPanel";
import { LogView } from "@/components/console/LogView";
import { MetricsPane } from "@/components/console/MetricsPane";
import type { ConsoleStore } from "@/lib/consoleBuffer";
import { type ConsoleCommand, getAllCommandsFlat } from "@/lib/consoleCommands";
import { useCommandHistory } from "@/lib/useCommandHistory";
import { useConsoleFavorites } from "@/lib/useConsoleFavorites";
import { cn } from "@/lib/utils";

interface ServerConsoleProps {
  store: ConsoleStore;
  /** Instance whose charts are shown. */
  instance: string;
  running: boolean;
  /** A start is pending (shown in the empty log). */
  starting?: boolean;
  /** Show the right pane (charts, favorites, history). Hidden on narrow windows. */
  showSidePane: boolean;
  className?: string;
  /** Add New under CUSTOM COMMANDS: navigate to Experimental → Custom console commands section. */
  onAddCustomCommands?: () => void;
}

/** Centre and right panes of the console: the log with its command box, and the side pane. */
export function ServerConsole({
  store,
  instance,
  running,
  starting,
  showSidePane,
  className,
  onAddCustomCommands,
}: ServerConsoleProps) {
  const barRef = useRef<CommandBarHandle>(null);
  const [customCommands, setCustomCommands] = useState<ConsoleCommand[]>([]);
  const { favorites, toggleFavorite, isFavorite } = useConsoleFavorites();
  const { history, add: addHistory, clear: clearHistory } = useCommandHistory();

  const refreshCustomCommands = useCallback(async () => {
    setCustomCommands(await fetchAddonCustomCommands());
  }, []);

  useEffect(() => {
    void refreshCustomCommands();
  }, [refreshCustomCommands]);

  useEffect(() => {
    const onChanged = () => void refreshCustomCommands();
    window.addEventListener("hsm-addon-custom-commands-changed", onChanged);
    return () => window.removeEventListener("hsm-addon-custom-commands-changed", onChanged);
  }, [refreshCustomCommands]);

  // Favorites that still exist (a removed custom command drops out), A to Z.
  const favoriteCommands = useMemo<FavoriteCommand[]>(
    () =>
      getAllCommandsFlat(customCommands)
        .filter((c) => favorites.has(c.command))
        .sort((a, b) => a.command.localeCompare(b.command)),
    [customCommands, favorites],
  );

  const historyCommands = useMemo(() => history.map((h) => h.command), [history]);
  const insert = useCallback((cmd: string, hint?: string) => barRef.current?.insert(cmd, hint), []);

  return (
    <div className={cn("flex min-h-0 min-w-0 flex-1", className)}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <LogView store={store} starting={starting} />
        <CommandBar
          ref={barRef}
          running={running}
          customCommands={customCommands}
          history={historyCommands}
          isFavorite={isFavorite}
          onToggleFavorite={toggleFavorite}
          onRefreshCustomCommands={refreshCustomCommands}
          onAddCustomCommands={onAddCustomCommands}
          onSent={addHistory}
        />
      </div>
      {showSidePane && (
        <aside
          aria-label="Metrics and commands"
          className="flex w-72 shrink-0 flex-col overflow-y-auto border-l bg-card"
        >
          {instance && <MetricsPane instance={instance} />}
          <CommandPanel
            favorites={favoriteCommands}
            history={history}
            onInsert={insert}
            onToggleFavorite={toggleFavorite}
            onClearHistory={clearHistory}
            disabled={!running}
          />
        </aside>
      )}
    </div>
  );
}
