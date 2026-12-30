import { CheckCircle2, ExternalLink, Upload, XCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, apiUpload } from "@/api/client";
import { useAppInfo } from "@/api/hooks/useInfo";
import { useSettings, useUpdateSettings } from "@/api/hooks/useSettings";
import { AddonCustomCommandsManager } from "@/components/Addon";
import { useAppLifecycle } from "@/components/AppLifecycleProvider";
import { PageHeader } from "@/components/common/PageHeader";
import { ExperimentalAutoUpdateSettings } from "@/components/ExperimentalAutoUpdateSettings";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  ACTION_HIGHLIGHT_CLASS,
  ACTION_HIGHLIGHT_MS,
  consumePendingActionHighlight,
} from "@/lib/pendingActionHighlight";
import { cn } from "@/lib/utils";

const FEATURE_LABELS: Record<string, string> = {
  json_checker: "JSON Checker (raw config editor)",
  custom_commands: "Custom Console Commands",
  auto_update: "Server auto-update",
};

const LICENSE_URL = "https://hytalemanager.com/license";

export const CUSTOM_COMMANDS_SECTION_ID = "hsm-custom-commands-section";

interface ExperimentalViewProps {
  scrollToSection?: string | null;
  onScrollDone?: () => void;
}

/** Non-blocking notice when the backend installed an addon it could not verify against the
 * pinned release key. The backend sends signature_warning only while a key is pinned. */
function showSignatureWarning(warning: string | null | undefined) {
  if (!warning) return;
  toast.warning(`${warning} It was installed anyway.`, {
    description: "Only install addon files you downloaded from hytalemanager.com.",
    duration: 10_000,
  });
}

export function ExperimentalView({ scrollToSection, onScrollDone }: ExperimentalViewProps = {}) {
  const { data: appInfo, refetch: refetchAppInfo } = useAppInfo();
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const { requestRestart } = useAppLifecycle();
  const savedKeySet = settings?.experimental_addon_license_key_set === true;
  const savedKeyPreview = settings?.experimental_addon_license_key_preview ?? null;
  const [licenseKey, setLicenseKey] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [verifyingLicense, setVerifyingLicense] = useState(false);
  const [installingFromSite, setInstallingFromSite] = useState(false);
  const [checkingForUpdates, setCheckingForUpdates] = useState(false);
  const [uninstallingAddon, setUninstallingAddon] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<{
    checked: boolean;
    update_available: boolean;
    latest_version?: string | null;
    current_version?: string | null;
    reason?: string;
  } | null>(null);
  /** null = unknown, true/false = result of last verify (for current key). */
  const [licenseVerified, setLicenseVerified] = useState<boolean | null>(null);
  const [licenseError, setLicenseError] = useState("");
  const verifiedKeyRef = useRef<string>("");
  const updateInstallButtonRef = useRef<HTMLButtonElement | null>(null);
  const flashTimeoutRef = useRef<number | null>(null);
  const [highlightUpdateInstall, setHighlightUpdateInstall] = useState(false);
  const [pendingHighlight] = useState(() => consumePendingActionHighlight());

  const addonLoaded = appInfo?.experimental_addon_loaded === true;
  const addonInstalled = appInfo?.experimental_addon_installed === true;
  /** Usable only when still on disk — uninstall leaves process memory until restart. */
  const addonUsable = addonLoaded && addonInstalled;
  const needsUnloadRestart = addonLoaded && !addonInstalled;
  const features = appInfo?.experimental_addon_features ?? [];
  const hasFeatures = features.length > 0;
  const autoUpdateLine = appInfo
    ? appInfo.experimental_addon_update_reason === "no_license_key"
      ? "Latest addon: enter your license key to check."
      : appInfo.experimental_addon_update_error
        ? "Latest addon: check failed."
        : appInfo.experimental_addon_latest_version
          ? appInfo.experimental_addon_update_available
            ? `Latest addon v${appInfo.experimental_addon_latest_version} (update available)`
            : `Latest addon v${appInfo.experimental_addon_latest_version}${
                appInfo.experimental_addon_installed_version
                  ? ` — installed v${appInfo.experimental_addon_installed_version}`
                  : ""
              } (up to date)`
          : null
    : null;

  const hasLicenseInput = Boolean(licenseKey.trim() || savedKeySet);
  const canDownload = savedKeySet && !licenseKey.trim() && !verifyingLicense && !installingFromSite;

  const handleRejection = useCallback(
    (reason: string) => {
      if (reason !== "invalid_license" && reason !== "activation_limit") return false;
      setLicenseVerified(false);
      setLicenseError(
        reason === "activation_limit"
          ? "All five installations are in use. Contact support for an activation reset."
          : "License invalid or inactive. Check your key or recover it on the website.",
      );
      void refetchAppInfo();
      return true;
    },
    [refetchAppInfo],
  );

  /** Call verify API and update licenseVerified state. Returns true if valid. */
  const runVerify = useCallback(
    async (explicitKey?: string): Promise<boolean> => {
      const key = (explicitKey ?? licenseKey).trim();
      if (!key && !savedKeySet) return false;
      try {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        const body: { license_key?: string } = {};
        if (key) {
          body.license_key = key;
          headers["x-license-key"] = key;
        }
        const res = await api<{ ok?: boolean; valid?: boolean }>("/api/addon/license/verify", {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
        const valid = res.valid === true;
        if (res.valid === false) handleRejection("invalid_license");
        else setLicenseError(valid ? "" : "Could not verify your license. Try again.");
        setLicenseVerified(valid);
        verifiedKeyRef.current = key || "__stored__";
        return valid;
      } catch (err) {
        const reason = (err as Error).message;
        if (!handleRejection(reason)) {
          setLicenseError("Could not verify your license. Check your connection and try again.");
        }
        setLicenseVerified(false);
        verifiedKeyRef.current = key || "__stored__";
        return false;
      }
    },
    [licenseKey, savedKeySet, handleRejection],
  );

  // Verify saved keys only. Typing a key must never consume an activation.
  useEffect(() => {
    if (licenseKey.trim() || !savedKeySet) {
      setLicenseVerified(null);
      verifiedKeyRef.current = "";
      return;
    }
    if (verifiedKeyRef.current === "__stored__") return;
    setVerifyingLicense(true);
    runVerify().finally(() => setVerifyingLicense(false));
  }, [licenseKey, savedKeySet, runVerify]);

  useEffect(() => {
    if (scrollToSection !== "custom-commands" || !onScrollDone) return;
    const el = document.getElementById(CUSTOM_COMMANDS_SECTION_ID);
    if (!el) {
      onScrollDone();
      return;
    }
    // Addon UI mounts asynchronously; run extra passes so the final position is accurate.
    requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      window.setTimeout(() => el.scrollIntoView({ behavior: "smooth", block: "start" }), 220);
      window.setTimeout(() => el.scrollIntoView({ behavior: "smooth", block: "start" }), 520);
      onScrollDone();
    });
  }, [scrollToSection, onScrollDone]);

  useEffect(() => {
    const updateAvailable =
      updateStatus?.update_available === true ||
      appInfo?.experimental_addon_update_available === true;
    if (pendingHighlight !== "experimental-addon-update" || !updateAvailable) return;
    updateInstallButtonRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "center",
    });
    if (flashTimeoutRef.current != null) {
      window.clearTimeout(flashTimeoutRef.current);
    }
    setHighlightUpdateInstall(true);
    flashTimeoutRef.current = window.setTimeout(() => {
      setHighlightUpdateInstall(false);
      flashTimeoutRef.current = null;
    }, ACTION_HIGHLIGHT_MS);
  }, [
    appInfo?.experimental_addon_update_available,
    pendingHighlight,
    updateStatus?.update_available,
  ]);

  useEffect(() => {
    return () => {
      if (flashTimeoutRef.current != null) {
        window.clearTimeout(flashTimeoutRef.current);
      }
    };
  }, []);

  const handleInstallFile = useCallback(
    async (file: File) => {
      if (!file.name.toLowerCase().endsWith(".whl")) {
        toast.error("Please select a .whl file");
        return;
      }
      setInstalling(true);
      try {
        const form = new FormData();
        form.append("file", file);
        const res = await apiUpload<{
          ok: boolean;
          message: string;
          signature_warning?: string | null;
        }>("/api/addon/install", form);
        if (res.ok) {
          toast.success(res.message);
          showSignatureWarning(res.signature_warning);
          await refetchAppInfo();
        } else {
          toast.error(res.message || "Install failed");
        }
      } catch (err) {
        toast.error((err as Error).message);
      } finally {
        setInstalling(false);
      }
    },
    [refetchAppInfo],
  );

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(false);
      const file = e.dataTransfer.files[0];
      if (file) handleInstallFile(file);
    },
    [handleInstallFile],
  );
  const onDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(true);
  }, []);
  const onDragLeave = useCallback(() => setDragOver(false), []);

  const saveLicense = async () => {
    const key = licenseKey.trim();
    if (!key) {
      toast.error("Enter a license key to save.");
      return;
    }
    setVerifyingLicense(true);
    const valid = await runVerify(key);
    setVerifyingLicense(false);
    if (!valid) return;
    updateSettings.mutate(
      { experimental_addon_license_key: key },
      {
        onSuccess: () => {
          verifiedKeyRef.current = "__stored__";
          setLicenseKey("");
        },
      },
    );
  };

  const clearLicense = () => {
    updateSettings.mutate(
      { experimental_addon_license_key: "" },
      {
        onSuccess: () => {
          setLicenseKey("");
          setLicenseVerified(null);
          verifiedKeyRef.current = "";
          toast.success("License key cleared.");
        },
      },
    );
  };

  const verifyLicense = useCallback(async () => {
    const key = licenseKey.trim();
    if (!key && !savedKeySet) {
      toast.error("Enter your license key first.");
      return;
    }
    setVerifyingLicense(true);
    try {
      const valid = await runVerify(key || undefined);
      if (valid) toast.success("License key is valid.");
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setVerifyingLicense(false);
    }
  }, [licenseKey, savedKeySet, runVerify]);

  /** Verify the saved license before downloading. */
  const ensureLicenseValid = useCallback(async (): Promise<boolean> => {
    const key = licenseKey.trim();
    if (!key && !savedKeySet) {
      toast.error("Enter your license key first.");
      return false;
    }
    if (key) {
      toast.error("Save the key before continuing.");
      return false;
    }
    if (licenseVerified === false) {
      toast.error("Verify your license before continuing.");
      return false;
    }
    if (licenseVerified === true && verifiedKeyRef.current === "__stored__") return true;
    setVerifyingLicense(true);
    try {
      const valid = await runVerify(key || undefined);

      return valid;
    } finally {
      setVerifyingLicense(false);
    }
  }, [licenseKey, savedKeySet, licenseVerified, runVerify]);

  const installFromSite = useCallback(
    async (options?: { forceReinstall?: boolean }) => {
      if (!(await ensureLicenseValid())) return;
      const force = Boolean(options?.forceReinstall);
      const diskV = (appInfo?.experimental_addon_installed_version ?? "").trim();
      setInstallingFromSite(true);
      try {
        const body: {
          current_version?: string;
          force_reinstall?: boolean;
        } = {};
        if (force) body.force_reinstall = true;
        else if (diskV) body.current_version = diskV;

        const res = await api<{
          ok: boolean;
          update_available?: boolean;
          message?: string;
          reason?: string;
          signature_warning?: string | null;
        }>("/api/addon/update/install", {
          method: "POST",
          body: JSON.stringify(body),
        });
        if (res.update_available === false) {
          toast.info(res.message || "No addon update available.");
          setUpdateStatus({
            checked: true,
            update_available: false,
            latest_version: undefined,
            current_version: undefined,
            reason: res.reason,
          });
          await refetchAppInfo();
        } else {
          toast.success(res.message || "Addon updated. Restart the app to activate.");
          showSignatureWarning(res.signature_warning);
          setUpdateStatus({
            checked: true,
            update_available: false,
            latest_version: undefined,
            current_version: undefined,
            reason: "restart_required",
          });
          await refetchAppInfo();
        }
      } catch (err) {
        if (!handleRejection((err as Error).message)) toast.error((err as Error).message);
      } finally {
        setInstallingFromSite(false);
      }
    },
    [
      ensureLicenseValid,
      handleRejection,
      refetchAppInfo,
      appInfo?.experimental_addon_installed_version,
    ],
  );

  const checkForUpdates = useCallback(async () => {
    if (!(await ensureLicenseValid())) return;
    const diskV = (appInfo?.experimental_addon_installed_version ?? "").trim();
    setCheckingForUpdates(true);
    try {
      const body: { current_version?: string } = {};
      if (diskV) body.current_version = diskV;
      const res = await api<{
        ok: boolean;
        update_available?: boolean;
        latest_version?: string;
        current_version?: string | null;
        reason?: string;
      }>("/api/addon/update/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      setUpdateStatus({
        checked: true,
        update_available: Boolean(res.update_available),
        latest_version: res.latest_version,
        current_version: res.current_version,
        reason: res.reason,
      });
      if (res.update_available) {
        toast.success("Addon update available.");
      } else {
        toast.info("Addon is up to date.");
      }
    } catch (err) {
      if (!handleRejection((err as Error).message)) toast.error((err as Error).message);
    } finally {
      setCheckingForUpdates(false);
    }
  }, [ensureLicenseValid, handleRejection, appInfo?.experimental_addon_installed_version]);

  const uninstallAddon = useCallback(async () => {
    setUninstallingAddon(true);
    try {
      const res = await api<{ ok: boolean; removed?: boolean; message?: string }>(
        "/api/addon/uninstall",
        {
          method: "POST",
        },
      );
      toast.success(res.message || "Addon uninstalled. Restart the app.");
      setUpdateStatus(null);
      await refetchAppInfo();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setUninstallingAddon(false);
    }
  }, [refetchAppInfo]);

  const updateStatusText = updateStatus
    ? updateStatus.update_available
      ? `Update available${updateStatus.latest_version ? `: v${updateStatus.latest_version}` : ""}`
      : updateStatus.reason === "restart_required"
        ? null
        : `Up to date${updateStatus.latest_version ? ` (latest v${updateStatus.latest_version})` : ""}`
    : null;
  const showRestartRequired =
    updateStatus?.reason === "restart_required" ||
    (addonInstalled &&
      !hasFeatures &&
      savedKeySet &&
      !licenseKey.trim() &&
      licenseVerified === true);

  const licenseStatusLine = !hasLicenseInput ? null : verifyingLicense ? (
    <p className="text-xs text-muted-foreground">Verifying license…</p>
  ) : licenseVerified === true ? (
    <p className="flex items-center gap-1 text-xs text-status-running">
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
      License verified
    </p>
  ) : licenseVerified === false ? (
    <p role="alert" className="flex items-center gap-1 text-xs text-status-crashed">
      <XCircle className="h-3.5 w-3.5 shrink-0" />
      {licenseError}
    </p>
  ) : null;

  const licensePlaceholder =
    savedKeySet && !licenseKey.trim()
      ? savedKeyPreview
        ? `Saved (${savedKeyPreview})`
        : "License key saved"
      : "Paste your license key";

  return (
    <div className="flex h-full flex-col">
      <div className="flex-1 overflow-y-auto">
        <div className="page-wrap space-y-4 px-6 py-5">
          <PageHeader title="Pro" subtitle="Manage your Hytale Manager Pro license and addon." />

          <div
            className={cn("grid items-start gap-4", addonUsable && hasFeatures && "xl:grid-cols-2")}
          >
            <div
              className={cn(
                "min-w-0",
                addonUsable && hasFeatures ? "space-y-4" : "grid items-start gap-4 xl:grid-cols-2",
              )}
            >
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">
                    {hasFeatures ? "Hytale Manager Pro" : "Get Pro"}
                  </CardTitle>
                  <p className="text-sm text-muted-foreground">
                    {hasFeatures
                      ? "Your license covers this installation and all servers you manage here."
                      : "Schedule server updates, check JSON files and save custom console commands."}
                  </p>
                </CardHeader>
                <CardContent className="space-y-4">
                  {!hasFeatures && (
                    <ol className="list-inside list-decimal space-y-2 text-sm text-muted-foreground">
                      <li>Get your license key on the website.</li>
                      <li>Paste the key here and select Save.</li>
                      <li>Download the addon and restart the manager.</li>
                    </ol>
                  )}
                  <a
                    href={LICENSE_URL}
                    target="_blank"
                    rel="noreferrer"
                    className={buttonVariants({ variant: hasFeatures ? "outline" : "default" })}
                  >
                    <ExternalLink className="h-4 w-4" aria-hidden="true" />
                    {hasFeatures ? "Recover license" : "Buy Pro or recover a key"}
                  </a>
                </CardContent>
              </Card>

              {/* Unified status + license + install/update */}
              {(() => {
                const addonActive = addonUsable && hasFeatures;
                const updateAvailable =
                  updateStatus?.update_available === true ||
                  appInfo?.experimental_addon_update_available === true;
                const showReinstall = addonActive && !updateAvailable;
                const licenseLabel = !hasLicenseInput
                  ? "Not set"
                  : verifyingLicense
                    ? "Checking…"
                    : licenseVerified === true
                      ? "Valid"
                      : licenseVerified === false
                        ? "Unverified"
                        : "—";

                return (
                  <Card className="min-w-0">
                    <CardHeader>
                      <CardTitle className="text-base">Addon & license</CardTitle>
                      <p className="text-sm text-muted-foreground">
                        {addonActive ? (
                          "Manage your license, check for updates, or uninstall."
                        ) : (
                          <>
                            Paste your key from{" "}
                            <a
                              href={LICENSE_URL}
                              target="_blank"
                              rel="noreferrer"
                              className="text-foreground underline underline-offset-2 hover:text-primary"
                            >
                              hytalemanager.com/license
                            </a>
                            , save it and install the addon.
                          </>
                        )}
                      </p>
                    </CardHeader>
                    <CardContent className="space-y-4">
                      <div className="grid gap-2 text-sm sm:grid-cols-3">
                        <div className="rounded-md border border-border bg-background/40 px-3 py-2">
                          <p className="text-xs text-muted-foreground">Installed</p>
                          <p className="font-medium">{addonInstalled ? "Yes" : "No"}</p>
                        </div>
                        <div className="rounded-md border border-border bg-background/40 px-3 py-2">
                          <p className="text-xs text-muted-foreground">Loaded</p>
                          <p className="font-medium">
                            {addonLoaded
                              ? addonInstalled
                                ? "Yes"
                                : "Yes — restart to clear"
                              : "No"}
                          </p>
                        </div>
                        <div className="rounded-md border border-border bg-background/40 px-3 py-2">
                          <p className="text-xs text-muted-foreground">License</p>
                          <p className="font-medium">{licenseLabel}</p>
                        </div>
                      </div>

                      <div className="space-y-2">
                        <Label htmlFor="experimental-license">License key</Label>
                        <div className="flex flex-wrap gap-2">
                          <Input
                            id="experimental-license"
                            type="password"
                            disabled={verifyingLicense || updateSettings.isPending}
                            placeholder={licensePlaceholder}
                            value={licenseKey}
                            onChange={(e) => setLicenseKey(e.target.value)}
                            className="min-w-32 flex-1 font-mono text-sm"
                          />
                          <Button
                            onClick={saveLicense}
                            disabled={
                              verifyingLicense || updateSettings.isPending || !licenseKey.trim()
                            }
                          >
                            Save
                          </Button>
                          {savedKeySet && (
                            <Button
                              variant="outline"
                              onClick={clearLicense}
                              disabled={updateSettings.isPending || verifyingLicense}
                            >
                              Remove
                            </Button>
                          )}
                        </div>
                        {licenseStatusLine}
                      </div>

                      <div className="flex flex-wrap gap-2">
                        {licenseVerified === false && !licenseKey.trim() && (
                          <Button
                            variant="outline"
                            onClick={verifyLicense}
                            disabled={verifyingLicense || installingFromSite}
                          >
                            {verifyingLicense ? "Verifying..." : "Verify license"}
                          </Button>
                        )}
                        {!addonActive ? (
                          <Button onClick={() => void installFromSite()} disabled={!canDownload}>
                            {installingFromSite ? "Downloading..." : "Download & install addon"}
                          </Button>
                        ) : (
                          <>
                            <Button
                              variant="outline"
                              onClick={checkForUpdates}
                              disabled={checkingForUpdates || !canDownload}
                            >
                              {checkingForUpdates ? "Checking..." : "Check for updates"}
                            </Button>
                            {updateAvailable && (
                              <Button
                                ref={updateInstallButtonRef}
                                onClick={() => void installFromSite()}
                                disabled={!canDownload}
                                className={
                                  highlightUpdateInstall ? ACTION_HIGHLIGHT_CLASS : undefined
                                }
                              >
                                {installingFromSite
                                  ? "Downloading..."
                                  : "Download & install update"}
                              </Button>
                            )}
                            {showReinstall && (
                              <Button
                                variant="outline"
                                onClick={() => void installFromSite({ forceReinstall: true })}
                                disabled={!canDownload}
                                title="Re-download the latest addon from the site. Use if the install looks corrupted."
                              >
                                {installingFromSite ? "Downloading..." : "Reinstall addon"}
                              </Button>
                            )}
                            {addonInstalled && (
                              <Button
                                variant="outline"
                                onClick={uninstallAddon}
                                disabled={uninstallingAddon || installingFromSite}
                              >
                                {uninstallingAddon ? "Uninstalling..." : "Uninstall addon"}
                              </Button>
                            )}
                          </>
                        )}
                      </div>

                      {autoUpdateLine && (
                        <p className="text-xs text-muted-foreground">{autoUpdateLine}</p>
                      )}
                      {showRestartRequired && (
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-xs text-muted-foreground">
                            Restart the manager to load Pro.
                          </p>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2.5 text-xs"
                            onClick={() => void requestRestart()}
                          >
                            Restart
                          </Button>
                        </div>
                      )}
                      {needsUnloadRestart && (
                        <div className="flex flex-wrap items-center gap-2 rounded-md border border-status-busy/40 bg-status-busy/10 px-3 py-2">
                          <p className="flex-1 text-xs text-foreground">
                            Addon files were removed. Restart to unload it from memory and clear
                            feature UI.
                          </p>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2.5 text-xs"
                            onClick={() => void requestRestart()}
                          >
                            Restart
                          </Button>
                        </div>
                      )}
                      {updateStatusText && (
                        <p className="text-xs text-muted-foreground">{updateStatusText}</p>
                      )}
                      {!needsUnloadRestart && (
                        <p className="text-xs text-muted-foreground">
                          Restart the app after install, update, or uninstall so the addon load
                          state refreshes.
                        </p>
                      )}
                    </CardContent>
                  </Card>
                );
              })()}

              {/* Manual .whl fallback when addon is not usable yet */}
              {(!addonUsable || !hasFeatures) && (
                <Card>
                  <CardHeader>
                    <CardTitle className="text-base">Advanced / manual install</CardTitle>
                    <p className="text-sm text-muted-foreground">
                      Drag and drop the <code className="rounded bg-muted px-1 text-xs">.whl</code>{" "}
                      file here, or click to browse. Fallback for offline, testing, or emergencies
                      only.
                    </p>
                  </CardHeader>
                  <CardContent>
                    <div
                      onDrop={onDrop}
                      onDragOver={onDragOver}
                      onDragLeave={onDragLeave}
                      className={cn(
                        "rounded-md border-2 border-dashed p-8 text-center transition-colors",
                        dragOver ? "border-primary bg-accent" : "border-border",
                      )}
                    >
                      <input
                        type="file"
                        accept=".whl"
                        className="hidden"
                        id="addon-whl-input"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) handleInstallFile(f);
                          e.target.value = "";
                        }}
                      />
                      <label
                        htmlFor="addon-whl-input"
                        className="flex cursor-pointer flex-col items-center gap-2"
                      >
                        <Upload className="h-10 w-10 text-muted-foreground" />
                        <span className="text-sm text-muted-foreground">
                          {installing ? "Installing…" : "Drop .whl here or click to select"}
                        </span>
                      </label>
                    </div>
                  </CardContent>
                </Card>
              )}
            </div>
            <div className="min-w-0 space-y-4">
              {/* Addon usable: feature toggles and settings (requires files on disk) */}
              {addonUsable && hasFeatures && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2 text-base">
                      <CheckCircle2 className="h-4 w-4 text-status-running" aria-hidden="true" />
                      Pro addon active
                    </CardTitle>
                    <p className="text-sm text-muted-foreground">
                      Toggle individual features below. All are on by default.
                    </p>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {features.map((featureId) => {
                      const enabled =
                        appInfo?.experimental_addon_feature_flags?.[featureId] !== false;
                      const label = FEATURE_LABELS[featureId] ?? featureId;
                      return (
                        <div key={featureId} className="flex items-center justify-between gap-4">
                          <Label
                            htmlFor={`exp-feature-${featureId}`}
                            className="cursor-pointer text-sm font-normal"
                          >
                            {label}
                          </Label>
                          <Switch
                            id={`exp-feature-${featureId}`}
                            checked={enabled}
                            onCheckedChange={(checked) => {
                              const flags = {
                                ...(appInfo?.experimental_addon_feature_flags ?? {}),
                                [featureId]: checked,
                              };
                              updateSettings.mutate({
                                experimental_addon_feature_flags: flags,
                              });
                            }}
                            disabled={updateSettings.isPending}
                          />
                        </div>
                      );
                    })}
                  </CardContent>
                </Card>
              )}

              {addonUsable &&
                hasFeatures &&
                features.includes("auto_update") &&
                appInfo?.experimental_addon_feature_flags?.["auto_update"] !== false && (
                  <ExperimentalAutoUpdateSettings />
                )}

              {/* Custom Console Commands management */}
              <div id={CUSTOM_COMMANDS_SECTION_ID}>
                {addonUsable &&
                  hasFeatures &&
                  features.includes("custom_commands") &&
                  appInfo?.experimental_addon_feature_flags?.["custom_commands"] !== false && (
                    <AddonCustomCommandsManager />
                  )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
