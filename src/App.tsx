import { Loader2 } from "lucide-react";
import { useState } from "react";
import { clearBackendUrlCache } from "@/api/client";
import { useAggregatedPendingUpdates } from "@/api/hooks/useAggregatedUpdates";
import { useAuthStatus } from "@/api/hooks/useAuth";
import { useAppInfo } from "@/api/hooks/useInfo";
import { useSettings } from "@/api/hooks/useSettings";
import { AddServerDialog } from "@/components/AddServerDialog";
import { AppBackdrop } from "@/components/AppBackdrop";
import { AppFooter } from "@/components/AppFooter";
import { AppSidebar, VIEW_LABELS, type ViewName } from "@/components/AppSidebar";
import { AuthExpiredBanner } from "@/components/AuthExpiredBanner";
import { DownloaderMissingBanner } from "@/components/DownloaderMissingBanner";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ImportServerDialog } from "@/components/ImportServerDialog";
import { InstancesModal } from "@/components/InstancesModal";
import { Button } from "@/components/ui/button";
import { confirmDiscardConfigChanges } from "@/lib/unsavedChanges";
import { cn } from "@/lib/utils";
import { AuthRequiredView } from "@/views/AuthRequiredView";
import { BackupView } from "@/views/BackupView";
import { ConfigView } from "@/views/ConfigView";
import { DashboardView } from "@/views/DashboardView";
import { ExperimentalView } from "@/views/ExperimentalView";
import { ModsView } from "@/views/ModsView";
import { OnboardingView } from "@/views/OnboardingView";
import { PortForwardingView } from "@/views/PortForwardingView";
import { RemoteView } from "@/views/RemoteView";
import { ServerView } from "@/views/ServerView";
import { SettingsView } from "@/views/SettingsView";
import { UpdateView } from "@/views/UpdateView";

/**
 * Widest content column per view (`--page-max`, read by `page-wrap`). Pages cap at 1440 px so
 * forms and lists stay readable on a big monitor; the dashboard adds columns instead, and the
 * console uses the whole window.
 */
const PAGE_MAX: Partial<Record<ViewName, string>> = {
  dashboard: "[--page-max:2000px]",
  server: "[--page-max:none]",
};

export default function App() {
  const { data: settings, isLoading, isError, error: settingsError, refetch } = useSettings();
  const {
    data: authStatus,
    isLoading: authLoading,
    isError: authError,
    refetch: refetchAuth,
  } = useAuthStatus();
  const { data: appInfo } = useAppInfo();
  const { pendingCount: updatesPendingCount } = useAggregatedPendingUpdates();
  const [activeView, setActiveView] = useState<ViewName>("dashboard");
  const [experimentalScrollTo, setExperimentalScrollTo] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [manageInstancesOpen, setManageInstancesOpen] = useState(false);
  const [configDirty, setConfigDirty] = useState(false);
  const [configDiscardSignal, setConfigDiscardSignal] = useState(0);

  // Show error with retry when backend connection fails (e.g. WSL/VM graphics issues)
  if (isError || authError) {
    const retry = () => {
      clearBackendUrlCache();
      refetch();
      refetchAuth();
    };
    return (
      <div className="relative flex h-screen w-screen flex-col">
        <AppBackdrop />
        <div className="relative z-0 flex flex-1 flex-col items-center justify-center gap-4 select-text">
          <p className="text-sm text-destructive">Could not connect to the backend.</p>
          {(settingsError ?? (authError ? new Error("Authentication check failed") : null)) && (
            <p className="text-xs text-muted-foreground max-w-md text-center font-mono">
              {(settingsError as Error)?.message ?? "Authentication check failed"}
            </p>
          )}
          <p className="text-xs text-muted-foreground max-w-md text-center">
            On Linux, if the window stays blank or the backend can't be reached, try launching with
            WEBKIT_DISABLE_DMABUF_RENDERER=1 hytale-server-manager first, and on WSL or VMs also
            LIBGL_ALWAYS_SOFTWARE=1 hytale-server-manager. If the app was running, check backend
            logs via the install dialog or{" "}
            <code className="text-[11px]">/api/debug/recent-logs</code>.
          </p>
          <Button onClick={retry}>Retry</Button>
          <a
            href="https://github.com/Stormster/hytale-server-manager/issues"
            target="_blank"
            rel="noreferrer"
            className="text-xs text-muted-foreground hover:text-foreground hover:underline"
          >
            Report issue
          </a>
        </div>
        <AppFooter />
      </div>
    );
  }

  // Show loading while settings and auth are being fetched
  if (isLoading || authLoading) {
    return (
      <div className="relative flex h-screen w-screen flex-col">
        <AppBackdrop />
        <div className="relative z-0 flex flex-1 flex-col items-center justify-center gap-3">
          <Loader2 className="h-8 w-8 text-muted-foreground motion-safe:animate-spin" />
          <p className="text-sm text-muted-foreground">Loading...</p>
        </div>
        <AppFooter />
      </div>
    );
  }

  // Show onboarding first on fresh install (before directory selection and auth)
  if (!settings?.onboarding_completed || !settings?.root_dir) {
    return <OnboardingView />;
  }

  // Show auth required if not authenticated (needed for downloads)
  if (!authStatus?.has_credentials) {
    return <AuthRequiredView />;
  }

  const allowConfigContextChange = () => {
    if (!configDirty) return true;
    if (!confirmDiscardConfigChanges()) return false;
    setConfigDirty(false);
    setConfigDiscardSignal((value) => value + 1);
    return true;
  };

  const handleNavigate = (view: ViewName, scrollTo?: string) => {
    if (view !== activeView && !allowConfigContextChange()) return;
    setActiveView(view);
    if (view === "experimental" && scrollTo) setExperimentalScrollTo(scrollTo);
  };

  return (
    <div className="relative flex h-screen w-screen flex-col overflow-hidden select-none">
      <AppBackdrop />
      <div className="relative z-10 flex flex-1 overflow-hidden">
        <AppSidebar
          active={activeView}
          onNavigate={handleNavigate}
          onAddServer={() => setAddOpen(true)}
          onImportServer={() => setImportOpen(true)}
          onManageInstances={() => setManageInstancesOpen(true)}
          onBeforeInstanceChange={allowConfigContextChange}
          updatesPendingCount={updatesPendingCount}
          remoteEnabled={appInfo?.remote_enabled === true}
        />
        {/* No page fill: the backdrop art shows behind the whole shell. Cards and panels carry
            their own surface. */}
        <main
          className={cn(
            "relative z-0 flex min-w-0 flex-1 flex-col overflow-hidden",
            PAGE_MAX[activeView],
          )}
        >
          {/* Same column as the page below, so the banners line up with the content. */}
          <div className="page-wrap shrink-0">
            <AuthExpiredBanner onNavigateToSettings={() => handleNavigate("settings")} />
            <DownloaderMissingBanner onNavigateToSettings={() => handleNavigate("settings")} />
          </div>
          <div className="flex-1 overflow-y-auto">
            {/* One view throwing shows an error panel here; the sidebar and dialogs keep working.
                Keyed by view, so navigating away clears it. */}
            <ErrorBoundary
              key={activeView}
              scope="view"
              name={VIEW_LABELS[activeView]}
              // Switching server retries a crashed view without remounting a healthy one.
              resetKeys={[settings?.active_instance]}
              onError={() => {
                // A crashed ConfigView can't report its unsaved edits any more; don't keep
                // asking to discard changes that are no longer on screen.
                if (activeView === "config") setConfigDirty(false);
              }}
            >
              {activeView === "dashboard" && (
                <DashboardView
                  onNavigate={handleNavigate}
                  onAddServer={() => setAddOpen(true)}
                  onImportServer={() => setImportOpen(true)}
                />
              )}
              {activeView === "server" && (
                <ServerView
                  onNavigate={handleNavigate}
                  onNavigateToCustomCommands={() =>
                    handleNavigate("experimental", "custom-commands")
                  }
                  onBeforeInstanceChange={allowConfigContextChange}
                />
              )}
              {activeView === "updates" && <UpdateView onNavigate={handleNavigate} />}
              {activeView === "backups" && <BackupView onNavigate={handleNavigate} />}
              {activeView === "mods" && <ModsView />}
              {activeView === "config" && (
                <ConfigView discardSignal={configDiscardSignal} onDirtyChange={setConfigDirty} />
              )}
              {activeView === "port-forwarding" && <PortForwardingView />}
              {activeView === "experimental" && (
                <ExperimentalView
                  scrollToSection={experimentalScrollTo}
                  onScrollDone={() => setExperimentalScrollTo(null)}
                />
              )}
              {appInfo?.remote_enabled && activeView === "remote" && <RemoteView />}
              {activeView === "settings" && <SettingsView />}
            </ErrorBoundary>
          </div>
        </main>
      </div>

      <AddServerDialog open={addOpen} onOpenChange={setAddOpen} />
      <ImportServerDialog open={importOpen} onOpenChange={setImportOpen} />
      <InstancesModal
        open={manageInstancesOpen}
        onOpenChange={setManageInstancesOpen}
        onAddServer={() => setAddOpen(true)}
        onImportServer={() => setImportOpen(true)}
      />
    </div>
  );
}
