import { FolderOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useRootCheck, useSettings, useUpdateSettings } from "@/api/hooks/useSettings";
import { AppBackdrop } from "@/components/AppBackdrop";
import { AppFooter } from "@/components/AppFooter";
import { CloudSyncWarning } from "@/components/CloudSyncWarning";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { pickFolder } from "@/lib/pickFolder";

const DEFAULT_PLACEHOLDER = "e.g. C:\\Users\\You\\Hytale Servers";

export function OnboardingView() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const defaultPath = settings?.default_root_dir ?? "";
  const [rootDir, setRootDir] = useState("");
  const initialized = useRef(false);
  const { data: rootCheck } = useRootCheck(rootDir);

  useEffect(() => {
    if (defaultPath && !initialized.current) {
      setRootDir(defaultPath);
      initialized.current = true;
    }
  }, [defaultPath]);

  const handleBrowse = async () => {
    // Outside the desktop app the user types the path instead.
    const selected = await pickFolder();
    if (selected) setRootDir(selected);
  };

  const handleSubmit = () => {
    const path = rootDir.trim() || defaultPath;
    if (!path) return;
    updateSettings.mutate({ root_dir: path });
  };

  return (
    <div className="relative flex h-screen w-screen flex-col">
      <AppBackdrop />
      <div className="relative z-0 flex flex-1 items-center justify-center p-6">
        <Card className="w-full max-w-lg">
          <CardHeader className="space-y-2 p-6 pb-4">
            <CardTitle className="text-[22px] font-extrabold">
              Welcome to Hytale Server Manager
            </CardTitle>
            <p className="text-sm font-normal text-muted-foreground">
              Choose a folder where your server instances will be stored. Each server you create
              will live in its own subfolder here.
            </p>
          </CardHeader>
          <CardContent className="space-y-4 p-6 pt-0">
            <div className="space-y-2">
              <Label htmlFor="root-dir">Servers Root Folder</Label>
              <div className="flex gap-2">
                <Input
                  id="root-dir"
                  type="text"
                  value={rootDir}
                  onChange={(e) => setRootDir(e.target.value)}
                  placeholder={DEFAULT_PLACEHOLDER}
                  className="flex-1"
                />
                <Button variant="outline" size="icon" onClick={handleBrowse}>
                  <FolderOpen className="h-4 w-4" />
                </Button>
              </div>
              <CloudSyncWarning provider={rootCheck?.cloud_sync} />
              <p className="text-xs text-muted-foreground">
                This folder will contain all your Hytale server instances, as well as the shared
                downloader and credentials.
              </p>
            </div>

            <Button
              onClick={handleSubmit}
              disabled={(!rootDir.trim() && !defaultPath) || updateSettings.isPending}
              className="w-full"
            >
              {updateSettings.isPending ? "Setting up..." : "Get Started"}
            </Button>

            {updateSettings.isError && (
              <p className="text-sm text-status-crashed">
                {(updateSettings.error as Error).message}
              </p>
            )}
          </CardContent>
        </Card>
      </div>
      <AppFooter />
    </div>
  );
}
