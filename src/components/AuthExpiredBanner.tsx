import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, KeyRound, X } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { api, subscribeSSE } from "@/api/client";
import { useAuthHealth } from "@/api/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { buildSignInUrl, parseAuthOutput } from "@/lib/authOutput";
import { openExternalUrl } from "@/lib/openUrl";

export function AuthExpiredBanner({ onNavigateToSettings }: { onNavigateToSettings?: () => void }) {
  const { data: authHealth } = useAuthHealth(true);
  const queryClient = useQueryClient();
  const [reauthing, setReauthing] = useState(false);
  const authLinesRef = useRef<string[]>([]);
  const autoOpenedRef = useRef(false);

  const expired = !!authHealth?.auth_expired;

  const handleReauth = () => {
    if (reauthing) return;
    setReauthing(true);
    authLinesRef.current = [];
    autoOpenedRef.current = false;

    subscribeSSE(
      "/api/auth/refresh",
      {
        onEvent(event, data) {
          const d = data as Record<string, unknown>;
          if (event === "output") {
            const line = String(d.line ?? "");
            authLinesRef.current = [...authLinesRef.current, line];
            if (!autoOpenedRef.current) {
              const { authUrl } = parseAuthOutput(authLinesRef.current);
              if (authUrl) {
                autoOpenedRef.current = true;
                void openExternalUrl(buildSignInUrl(authUrl));
              }
            }
          } else if (event === "done") {
            const code = Number(d.code ?? 1);
            setReauthing(false);
            queryClient.invalidateQueries({ queryKey: ["auth", "status"] });
            queryClient.invalidateQueries({ queryKey: ["auth", "health"] });
            queryClient.invalidateQueries({ queryKey: ["updater", "all-instances"] });
            if (code === 0) {
              toast.success("Auth refreshed successfully");
            } else {
              toast.error("Auth refresh failed. Please try again.");
            }
          }
        },
        onError() {
          setReauthing(false);
          toast.error("Connection error");
        },
      },
      { method: "POST" },
    );
  };

  const handleCancel = async () => {
    try {
      await api("/api/auth/cancel", { method: "POST" });
    } catch {
      // The stream's done/error handler still clears the spinner.
    }
    setReauthing(false);
  };

  if (!expired) return null;

  return (
    <div className="mx-6 mt-4 flex flex-col gap-2 rounded-md border border-status-crashed/40 bg-status-crashed/10 px-3 py-2 text-foreground [@media(max-height:700px)]:mt-2 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-center gap-2">
        <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0 text-status-crashed" />
        <div className="min-w-0">
          {/* A short window keeps the banner to one line; the rest stays in a tooltip and for screen readers. */}
          <p
            className="text-sm"
            title={[
              "Update checks and downloads will fail until you re-authenticate.",
              authHealth?.error,
            ]
              .filter(Boolean)
              .join("\n")}
          >
            Hytale auth expired.
            <span className="[@media(max-height:700px)]:sr-only">
              {" "}
              Update checks and downloads will fail until you re-authenticate.
            </span>
          </p>
          {authHealth?.error && (
            <p className="break-words text-xs text-muted-foreground [@media(max-height:700px)]:sr-only">
              {authHealth.error}
            </p>
          )}
        </div>
      </div>
      <div className="flex gap-2">
        {onNavigateToSettings && (
          <Button variant="outline" size="sm" onClick={onNavigateToSettings}>
            Settings
          </Button>
        )}
        <Button size="sm" onClick={handleReauth} disabled={reauthing} className="gap-1.5">
          <KeyRound className="h-3.5 w-3.5" />
          {reauthing ? "Re-authenticating..." : "Re-auth now"}
        </Button>
        {reauthing && (
          <Button variant="outline" size="sm" onClick={handleCancel} className="gap-1.5">
            <X className="h-3.5 w-3.5" />
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}
