import { ChevronDown, ChevronUp, Copy, ExternalLink } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { LogConsole } from "@/components/LogConsole";
import { Button } from "@/components/ui/button";
import { buildSignInUrl, formatAuthCode, isDeviceUrl, parseAuthOutput } from "@/lib/authOutput";
import { openExternalUrl } from "@/lib/openUrl";

interface AuthFlowDisplayProps {
  lines: string[];
  className?: string;
}

export function AuthFlowDisplay({ lines, className }: AuthFlowDisplayProps) {
  const [showConsole, setShowConsole] = useState(false);
  const parsed = parseAuthOutput(lines);
  const displayCode = parsed.code ? formatAuthCode(parsed.code) : null;

  const handleOpenUrl = async () => {
    if (!parsed.authUrl) return;
    await openExternalUrl(buildSignInUrl(parsed.authUrl));
  };

  const handleCopyUrl = async () => {
    if (!parsed.authUrl) return;
    try {
      await navigator.clipboard.writeText(buildSignInUrl(parsed.authUrl));
      toast.success("Link copied to clipboard");
    } catch {
      toast.error("Failed to copy");
    }
  };

  const handleCopyCode = async () => {
    if (!displayCode) return;
    try {
      await navigator.clipboard.writeText(displayCode);
      toast.success("Code copied to clipboard");
    } catch {
      toast.error("Failed to copy");
    }
  };

  return (
    <div className={className}>
      {/* Parsed OAuth UI: flows within the parent panel */}
      {(parsed.authUrl || parsed.code) && (
        <div className="space-y-3">
          {parsed.authUrl && (
            <div className="space-y-2">
              <p className="text-sm font-medium">Visit this link to sign in:</p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleOpenUrl}
                  className="flex-1 flex items-center gap-2 min-w-0 rounded-md border border-input bg-background px-3 py-2 text-left text-sm text-foreground hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring transition-colors cursor-pointer truncate"
                >
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{parsed.authUrl}</span>
                </button>
                <Button
                  variant="outline"
                  size="icon"
                  onClick={handleCopyUrl}
                  title="Copy link"
                  className="shrink-0"
                >
                  <Copy className="h-4 w-4" />
                </Button>
              </div>
              {isDeviceUrl(parsed.authUrl) && (
                <p className="text-xs text-muted-foreground">
                  Already signed in and ended up on your account page?{" "}
                  <button
                    type="button"
                    onClick={() => void openExternalUrl(parsed.authUrl!)}
                    className="rounded-sm font-medium text-status-update hover:underline cursor-pointer focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    Open the code page directly
                  </button>
                </p>
              )}
            </div>
          )}
          {displayCode && (
            <div className="space-y-2">
              <p className="text-sm font-medium">
                Or enter this code at{" "}
                {parsed.baseUrl ? (
                  <button
                    type="button"
                    onClick={() => openExternalUrl(buildSignInUrl(parsed.baseUrl!))}
                    className="text-status-update hover:underline cursor-pointer font-medium"
                  >
                    oauth.accounts.hytale.com
                  </button>
                ) : (
                  "the login page"
                )}
                :
              </p>
              <div className="flex items-center gap-2">
                <code className="flex-1 rounded-md border border-input bg-background px-3 py-2 text-lg font-mono tracking-wider text-foreground">
                  {displayCode}
                </code>
                <Button variant="outline" size="icon" onClick={handleCopyCode}>
                  <Copy className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Collapsible console */}
      <div className="space-y-1">
        <Button
          variant="ghost"
          size="sm"
          className="h-8 text-muted-foreground hover:text-foreground"
          onClick={() => setShowConsole(!showConsole)}
        >
          {showConsole ? (
            <ChevronUp className="h-4 w-4 mr-1" />
          ) : (
            <ChevronDown className="h-4 w-4 mr-1" />
          )}
          {showConsole ? "Hide" : "Show"} console
        </Button>
        {showConsole && <LogConsole lines={lines} className="h-[140px]" />}
      </div>
    </div>
  );
}
