import { Heart } from "lucide-react";
import { useAppInfo } from "@/api/hooks/useInfo";
import { cn } from "@/lib/utils";

/**
 * Version, credits, issue link and the experimental addon's update status.
 * - "sidebar": the small block at the bottom of the sidebar (main shell, mockup A).
 * - "bar": a strip along the bottom of the window (loading and connection-error screens).
 */
export function AppFooter({
  onNavigateToExperimental,
  variant = "bar",
}: {
  onNavigateToExperimental?: () => void;
  variant?: "bar" | "sidebar";
}) {
  const { data: appInfo } = useAppInfo();
  const repo = appInfo?.github_repo ?? "Stormster/hytale-server-manager";
  const releaseUrl = `https://github.com/${repo}/releases`;
  const issuesUrl = `https://github.com/${repo}/issues`;
  const latestAddon = appInfo?.experimental_addon_latest_version;
  const addonUpdateAvailable = appInfo?.experimental_addon_update_available === true;
  const addonChecked = Boolean(appInfo?.experimental_addon_update_checked_at);
  const showAddonFooterStatus = addonChecked && !!latestAddon && onNavigateToExperimental;
  const sidebar = variant === "sidebar";

  const linkClass = cn(
    "inline-flex items-center gap-1 rounded-sm text-muted-foreground transition-colors hover:text-foreground",
    sidebar ? "text-[11px]" : "px-1 py-1 text-xs",
  );
  const sep = <span className="text-faint">{sidebar ? "·" : "|"}</span>;

  const version = (
    <a
      href={releaseUrl}
      target="_blank"
      rel="noopener noreferrer"
      title="Release notes"
      className={linkClass}
    >
      v{appInfo?.manager_version ?? "..."}
    </a>
  );
  const credits = (
    <a
      href="https://www.patreon.com/c/stormster"
      target="_blank"
      rel="noopener noreferrer"
      title="Get access to experimental features"
      className={linkClass}
    >
      Made with <Heart className="h-3 w-3 fill-status-crashed text-status-crashed" /> by Stormster
    </a>
  );
  const addonStatus = showAddonFooterStatus ? (
    <button
      type="button"
      onClick={onNavigateToExperimental}
      className={cn(
        "inline-flex items-center rounded-sm text-left",
        sidebar ? "text-[11px]" : "px-2 py-1 text-xs",
        addonUpdateAvailable
          ? "font-semibold text-status-busy hover:text-foreground"
          : "text-muted-foreground hover:text-foreground",
      )}
      title="Open Experimental"
    >
      {addonUpdateAvailable
        ? `Experimental addon update: v${latestAddon}`
        : `Experimental addon up to date (v${latestAddon})`}
    </button>
  ) : null;
  const issues = (
    <a href={issuesUrl} target="_blank" rel="noopener noreferrer" className={linkClass}>
      {sidebar ? "Report issues on GitHub" : "Report Issues"}
    </a>
  );

  if (sidebar) {
    return (
      <footer className="space-y-0.5 px-2.5 pt-3 leading-4">
        <div className="flex flex-wrap items-center gap-x-1">
          {version}
          {sep}
          {issues}
        </div>
        <div>{credits}</div>
        {addonStatus && <div>{addonStatus}</div>}
      </footer>
    );
  }

  return (
    <footer className="relative z-10 flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border bg-sidebar/80 px-4 py-3">
      <div className="flex items-center gap-1">
        {version}
        {sep}
        {credits}
        {addonStatus && (
          <>
            {sep}
            {addonStatus}
          </>
        )}
      </div>
      {issues}
    </footer>
  );
}
