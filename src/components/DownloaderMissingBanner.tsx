import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Download } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { subscribeSSE } from "@/api/client";
import { useAppInfo } from "@/api/hooks/useInfo";
import { Button } from "@/components/ui/button";

export function DownloaderMissingBanner({
  onNavigateToSettings,
}: {
  onNavigateToSettings?: () => void;
}) {
  const { data: appInfo } = useAppInfo();
  const queryClient = useQueryClient();
  const [fetching, setFetching] = useState(false);

  const missing = appInfo && !appInfo.has_downloader;

  const handleDownload = () => {
    if (fetching) return;
    setFetching(true);

    subscribeSSE(
      "/api/info/fetch-downloader",
      {
        onEvent(event, data) {
          const d = data as Record<string, unknown>;
          if (event === "done") {
            const ok = d.ok as boolean;
            const msg = d.message as string;
            setFetching(false);
            queryClient.invalidateQueries({ queryKey: ["info"] });
            if (ok) {
              toast.success("Downloader installed successfully");
            } else {
              toast.error(msg || "Download failed");
            }
          }
        },
        onError() {
          setFetching(false);
          toast.error("Connection error");
        },
      },
      { method: "POST" },
    );
  };

  if (!missing) return null;

  return (
    <div className="mx-6 mt-4 flex flex-col gap-2 rounded-md border border-status-busy/40 bg-status-busy/10 px-3 py-2 text-foreground [@media(max-height:700px)]:mt-2 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-center gap-2">
        <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0 text-status-busy" />
        {/* A short window keeps the banner to one line; the rest stays in a tooltip and for screen readers. */}
        <p
          className="text-sm"
          title="Server installs and updates are disabled until it is downloaded."
        >
          Hytale downloader not found.
          <span className="[@media(max-height:700px)]:sr-only">
            {" "}
            Server installs and updates are disabled until it is downloaded.
          </span>
        </p>
      </div>
      <div className="flex gap-2">
        {onNavigateToSettings && (
          <Button variant="outline" size="sm" onClick={onNavigateToSettings}>
            Settings
          </Button>
        )}
        <Button size="sm" onClick={handleDownload} disabled={fetching} className="gap-1.5">
          <Download className="h-3.5 w-3.5" />
          {fetching ? "Downloading…" : "Download now"}
        </Button>
      </div>
    </div>
  );
}
