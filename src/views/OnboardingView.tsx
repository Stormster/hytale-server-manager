import { FolderOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useSettings, useUpdateSettings } from "@/api/hooks/useSettings";
import { AppBackdrop } from "@/components/AppBackdrop";
import { AppFooter } from "@/components/AppFooter";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";

const DEFAULT_PLACEHOLDER = "e.g. Documents / Hytale Servers";

export function OnboardingView() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const defaultPath = settings?.default_root_dir ?? "";
  const [rootDir, setRootDir] = useState("");
  const initialized = useRef(false);

  useEffect(() => {
    if (defaultPath && !initialized.current) {
      setRootDir(defaultPath);
      initialized.current = true;
    }
  }, [defaultPath]);

  const handleBrowse = async () => {
    try {
      // Try Tauri dialog API
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({ directory: true, multiple: false });
      if (selected) {
        setRootDir(selected as string);
      }
    } catch {
      // Not in Tauri – user types path manually
    }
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
                <input
                  id="root-dir"
                  type="text"
                  value={rootDir}
                  onChange={(e) => setRootDir(e.target.value)}
                  placeholder={DEFAULT_PLACEHOLDER}
                  className="flex-1 rounded-md border border-input bg-input px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
                <Button variant="outline" size="icon" onClick={handleBrowse}>
                  <FolderOpen className="h-4 w-4" />
                </Button>
              </div>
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
