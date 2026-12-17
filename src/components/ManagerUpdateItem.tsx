import { AppWindow, Loader2, RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { useAppInfo, useManagerUpdate } from "@/api/hooks/useInfo";
import { useAppUpdate } from "@/components/AppUpdateProvider";
import { Button } from "@/components/ui/button";
import { ReleaseNotes } from "@/components/updates/ReleaseNotes";
import { UpdateRow, UpdateStatus } from "@/components/updates/UpdateRow";
import { needsSystemPassword, releasePageUrl } from "@/lib/appUpdater";

/**
 * The "Hytale Server Manager (this app)" row of the Updates view.
 *
 * In the desktop app the in-app updater (latest.json) drives it: "Update now"
 * downloads, stops servers safely, installs and relaunches. The backend's GitHub
 * release check stays as the fallback: it is what a browser/headless build shows, and
 * what the desktop app shows if the updater can't see a release the API reports.
 */
export function ManagerUpdateItem() {
  const { data: managerUpdate } = useManagerUpdate();
  const { data: appInfo } = useAppInfo();
  const app = useAppUpdate();
  const current = appInfo?.manager_version ?? app.update?.current_version ?? "…";
  const repo = appInfo?.github_repo ?? "Stormster/hytale-server-manager";
  const fallbackAvailable = !app.update && managerUpdate?.update_available;

  let status: ReactNode;
  if (app.update) {
    status = <UpdateStatus kind="available" text={`v${current} → v${app.update.version}`} />;
  } else if (fallbackAvailable) {
    status = (
      <UpdateStatus kind="available" text={`v${current} → v${managerUpdate?.latest_version}`} />
    );
  } else if (managerUpdate?.check_failed && !app.lastChecked) {
    status = <UpdateStatus kind="error" text="Could not check for updates" />;
  } else {
    status = <UpdateStatus kind="current" text={`Up to date (v${current})`} />;
  }

  return (
    <UpdateRow icon={AppWindow} title="Hytale Server Manager (this app)" status={status}>
      {app.update && (
        <div className="space-y-2">
          {app.update.notes?.trim() && <ReleaseNotes notes={app.update.notes} />}
          {needsSystemPassword(app.update) && (
            <p className="text-xs text-muted-foreground">
              Installing asks for your system password, because the manager was installed as a
              system package.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            If any servers are running, they are stopped safely before the update installs. The
            manager then restarts on the new version.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={app.startUpdate} disabled={app.updating || app.checking}>
              {app.updating ? "Updating…" : "Update now"}
            </Button>
            <Button size="sm" variant="outline" asChild>
              <a
                href={releasePageUrl(app.update.version)}
                target="_blank"
                rel="noopener noreferrer"
              >
                Release notes
              </a>
            </Button>
          </div>
        </div>
      )}

      {fallbackAvailable && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {app.supported ? (
            <>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void app.checkNow()}
                disabled={app.checking || app.updating}
              >
                {app.checking ? (
                  <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                ) : (
                  <RefreshCw className="mr-1 h-3 w-3" />
                )}
                Check for updates
              </Button>
              {/* The check finished and the updater still sees nothing: last resort. */}
              {!app.checking && app.lastChecked && !app.checkError && (
                <a
                  href={releasePageUrl()}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs text-status-update hover:underline"
                >
                  Open the releases page
                </a>
              )}
            </>
          ) : (
            <Button size="sm" variant="outline" asChild>
              <a
                href={`https://github.com/${repo}/releases/latest`}
                target="_blank"
                rel="noopener noreferrer"
              >
                Download manager update
              </a>
            </Button>
          )}
        </div>
      )}

      {!app.supported && managerUpdate?.check_failed && (
        <p className="text-xs text-muted-foreground">
          {managerUpdate.error ?? "GitHub release check failed. Try again later."}
        </p>
      )}

      {app.supported && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {!fallbackAvailable && (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2"
              onClick={() => void app.checkNow()}
              disabled={app.checking || app.updating}
            >
              {app.checking ? (
                <Loader2 className="mr-1 h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="mr-1 h-3 w-3" />
              )}
              Check for updates
            </Button>
          )}
          {app.lastChecked && !app.checkError && (
            <span>Last checked {app.lastChecked.toLocaleTimeString()}</span>
          )}
          {app.checkError && (
            <span className="inline-flex items-center gap-1 text-destructive">
              Could not check for updates: {app.checkError}.{" "}
              <a
                href={releasePageUrl()}
                target="_blank"
                rel="noopener noreferrer"
                className="text-status-update hover:underline"
              >
                Open the releases page
              </a>
            </span>
          )}
        </div>
      )}
    </UpdateRow>
  );
}
