import { Power } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useSettings, useUpdateSettings } from "@/api/hooks/useSettings";
import { SectionHeader } from "@/components/common/SectionHeader";
import { StatusIndicator } from "@/components/StatusIndicator";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { autostartEnabled, isDesktopApp, setAutostart, trayAvailable } from "@/lib/desktopShell";

const IS_WINDOWS = typeof navigator !== "undefined" && /windows/i.test(navigator.userAgent);

/**
 * Settings > "Background & startup": close to tray, start at login, desktop
 * notifications. Close to tray and notifications are backend settings
 * (close_to_tray, desktop_notifications); start at login is the OS entry
 * itself, read back from the shell rather than stored.
 */
export function BackgroundStartupSettings() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const desktop = isDesktopApp();
  const [tray, setTray] = useState<boolean | null>(null);
  const [atLogin, setAtLogin] = useState<boolean | null>(null);
  const [savingLogin, setSavingLogin] = useState(false);

  useEffect(() => {
    if (!desktop) return;
    let live = true;
    // The tray host can start after login (Linux), so re-check when the
    // window comes back instead of trusting the first answer.
    const checkTray = () => void trayAvailable().then((v) => live && setTray(v));
    const onVisible = () => {
      if (document.visibilityState === "visible") checkTray();
    };
    checkTray();
    void autostartEnabled().then((v) => live && setAtLogin(v));
    window.addEventListener("focus", checkTray);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      window.removeEventListener("focus", checkTray);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [desktop]);

  const closeToTray = settings?.close_to_tray ?? true;
  const notifications = settings?.desktop_notifications ?? true;

  const toggleLogin = async (enabled: boolean) => {
    setSavingLogin(true);
    try {
      setAtLogin(await setAutostart(enabled));
    } catch (err) {
      toast.error("Could not change the startup setting", {
        description: err instanceof Error ? err.message : String(err),
      });
      setAtLogin(await autostartEnabled());
    } finally {
      setSavingLogin(false);
    }
  };

  return (
    <section
      aria-labelledby="settings-background-heading"
      className="space-y-4 rounded-lg border border-border bg-card px-4 py-4"
    >
      <SectionHeader icon={Power}>
        <span id="settings-background-heading">Background &amp; startup</span>
      </SectionHeader>
      <div className="space-y-4">
        {!desktop ? (
          <p className="text-xs text-muted-foreground">Available in the desktop app.</p>
        ) : null}
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-0.5">
            <Label htmlFor="close-to-tray">Close button hides to the tray</Label>
            <p className="text-xs text-muted-foreground">
              Servers keep running. Quit from the tray icon's menu to stop them and exit.
            </p>
            {desktop && tray === false && closeToTray ? (
              <StatusIndicator
                state="warning"
                label="No tray found on this desktop, so closing the window quits the manager."
                className="items-start whitespace-normal font-medium"
              />
            ) : null}
          </div>
          <Switch
            id="close-to-tray"
            checked={closeToTray}
            disabled={!desktop || !settings || updateSettings.isPending}
            onCheckedChange={(v) => updateSettings.mutate({ close_to_tray: v })}
          />
        </div>
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-0.5">
            <Label htmlFor="start-at-login">
              {IS_WINDOWS ? "Start with Windows" : "Start when you log in"}
            </Label>
            <p className="text-xs text-muted-foreground">
              Opens hidden in the tray (minimized if there is no tray). Servers set to start when
              the manager opens start too.
            </p>
          </div>
          <Switch
            id="start-at-login"
            checked={atLogin === true}
            disabled={!desktop || atLogin === null || savingLogin}
            onCheckedChange={(v) => void toggleLogin(v)}
          />
        </div>
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-0.5">
            <Label htmlFor="desktop-notifications">Desktop notifications</Label>
            <p className="text-xs text-muted-foreground">
              When a server crashes, and when auto-restart gives up.
            </p>
          </div>
          <Switch
            id="desktop-notifications"
            checked={notifications}
            disabled={!desktop || !settings || updateSettings.isPending}
            onCheckedChange={(v) => updateSettings.mutate({ desktop_notifications: v })}
          />
        </div>
      </div>
    </section>
  );
}
