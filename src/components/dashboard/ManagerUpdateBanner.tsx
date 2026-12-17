import { ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { useAppInfo, useManagerUpdate } from "@/api/hooks/useInfo";
import type { ViewName } from "@/components/AppSidebar";
import { useAppUpdate } from "@/components/AppUpdateProvider";
import { Button } from "@/components/ui/button";
import { releasePageUrl } from "@/lib/appUpdater";

const BANNER =
  "flex flex-col gap-2 rounded-lg border bg-accent/50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between";
const LINK =
  "inline-flex items-center gap-1.5 text-sm font-medium text-status-update hover:underline";

/**
 * Dashboard "manager update" banner. Desktop: the in-app updater drives it. When only the
 * backend's GitHub check knows about a newer version (AppUpdateProvider is already asking
 * the updater), a "Check for updates" button stands in; the browser build links to GitHub.
 */
export function ManagerUpdateBanner({ onNavigate }: { onNavigate: (view: ViewName) => void }) {
  const { data: appInfo } = useAppInfo();
  const { data: managerUpdate } = useManagerUpdate();
  const appUpdate = useAppUpdate();

  if (appUpdate.update) {
    return (
      <div className={BANNER}>
        <p className="text-sm">
          Manager v{appUpdate.update.version} is available (current: v
          {appInfo?.manager_version ?? appUpdate.update.current_version})
        </p>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => onNavigate("updates")}
            className="text-sm font-medium text-status-update hover:underline"
          >
            What&apos;s new
          </button>
          <Button
            size="sm"
            onClick={appUpdate.startUpdate}
            disabled={appUpdate.updating || appUpdate.checking}
          >
            {appUpdate.updating ? "Updating…" : "Update now"}
          </Button>
        </div>
      </div>
    );
  }
  if (!managerUpdate?.update_available) return null;

  const releaseUrl = managerUpdate.download_url;
  const releaseLink = (href: string) => (
    <a href={href} target="_blank" rel="noreferrer" className={LINK}>
      View release <ExternalLink className="h-3 w-3 shrink-0" />
    </a>
  );
  // Desktop: offer the link only once a check has finished without finding the update.
  const checkedWithoutLuck = !appUpdate.checking && appUpdate.lastChecked && !appUpdate.checkError;

  return (
    <div className={BANNER}>
      <div className="space-y-1">
        <p className="text-sm">
          Manager v{managerUpdate.latest_version} is available (current: v{appInfo?.manager_version}
          )
        </p>
        {appUpdate.supported && !appUpdate.checking && appUpdate.checkError && (
          <p className="text-xs text-destructive">
            Could not check for updates: {appUpdate.checkError}.{" "}
            <a
              href={releasePageUrl()}
              target="_blank"
              rel="noopener noreferrer"
              className="text-status-update hover:underline"
            >
              Open the releases page
            </a>
          </p>
        )}
      </div>
      {appUpdate.supported ? (
        <div className="flex items-center gap-3">
          {checkedWithoutLuck && releaseLink(releaseUrl || releasePageUrl())}
          <Button
            size="sm"
            onClick={() => void appUpdate.checkNow()}
            disabled={appUpdate.checking || appUpdate.updating}
          >
            {appUpdate.checking ? (
              <Loader2 className="mr-1 h-3 w-3 animate-spin" />
            ) : (
              <RefreshCw className="mr-1 h-3 w-3" />
            )}
            Check for updates
          </Button>
        </div>
      ) : (
        releaseUrl && releaseLink(releaseUrl)
      )}
    </div>
  );
}
