import { CheckCircle2, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { subscribeSSE } from "@/api/client";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

const STUCK_TIMEOUT_MS = 30_000;

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess?: () => void;
}

export function InstallServerDialog({ open, onOpenChange, onSuccess }: Props) {
  const [channel, setChannel] = useState("release");
  const [step, setStep] = useState<"form" | "installing" | "done">("form");
  const [progress, setProgress] = useState(0);
  const [status, setStatus] = useState("");
  const [detail, setDetail] = useState("");
  const [result, setResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [statusLog, setStatusLog] = useState<string[]>([]);
  const [stuck, setStuck] = useState(false);
  const abortRef = useRef<(() => void) | null>(null);
  const lastActivityRef = useRef<number>(Date.now());

  useEffect(() => {
    if (step !== "installing") return;
    const iv = setInterval(() => {
      if (Date.now() - lastActivityRef.current >= STUCK_TIMEOUT_MS) {
        setStuck(true);
      }
    }, 5000);
    return () => clearInterval(iv);
  }, [step]);

  const handleInstall = async () => {
    setStep("installing");
    setProgress(0);
    setStatus("Preparing...");
    setDetail("");
    setResult(null);
    setStatusLog([]);
    setStuck(false);
    lastActivityRef.current = Date.now();

    const { api } = await import("@/api/client");
    try {
      await api("/api/health");
    } catch {
      setResult({ ok: false, message: "Unable to connect. Please try again." });
      setStep("done");
      return;
    }

    setStatus("Checking setup...");
    const ready = await api<{ ok: boolean; error?: string }>("/api/updater/setup-ready");
    if (!ready.ok && ready.error) {
      setResult({ ok: false, message: ready.error });
      setStep("done");
      return;
    }

    setStatus("Starting installation...");
    abortRef.current = subscribeSSE(`/api/updater/setup?patchline=${encodeURIComponent(channel)}`, {
      onEvent(event, data) {
        lastActivityRef.current = Date.now();
        const d = data as Record<string, unknown>;
        if (event === "status") {
          const msg = d.message as string;
          setStatus(msg);
          setStatusLog((prev) => [...prev, msg]);
        } else if (event === "progress") {
          setProgress(d.percent as number);
          setDetail(d.detail as string);
        } else if (event === "done") {
          setResult({
            ok: d.ok as boolean,
            message: d.message as string,
          });
          setStep("done");
          if (d.ok) setProgress(100);
        }
      },
      onError(err) {
        const msg = err?.message || "Connection error";
        setResult({ ok: false, message: msg });
        setStep("done");
      },
    });
  };

  const handleCancelInstall = () => {
    abortRef.current?.();
    abortRef.current = null;
    toast.info("Installation cancelled.");
    handleClose();
  };

  const handleClose = () => {
    abortRef.current?.();
    abortRef.current = null;
    const wasOk = result?.ok;
    setChannel("release");
    setStep("form");
    setProgress(0);
    setStatus("");
    setDetail("");
    setStatusLog([]);
    setStuck(false);
    setResult(null);
    if (wasOk) onSuccess?.();
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent
        onPointerDownOutside={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>Install Server</DialogTitle>
          <DialogDescription>
            Download and install the Hytale server for this instance. Choose your update channel.
          </DialogDescription>
        </DialogHeader>

        {step === "form" && (
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>Update Channel</Label>
              <RadioGroup value={channel} onValueChange={setChannel}>
                <div className="flex items-center space-x-2">
                  <RadioGroupItem value="release" id="install-ch-release" />
                  <Label htmlFor="install-ch-release">Release (recommended, stable)</Label>
                </div>
                <div className="flex items-center space-x-2">
                  <RadioGroupItem value="pre-release" id="install-ch-pre" />
                  <Label htmlFor="install-ch-pre">Pre-Release (experimental)</Label>
                </div>
              </RadioGroup>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={handleClose}>
                Cancel
              </Button>
              <Button onClick={handleInstall}>Install</Button>
            </DialogFooter>
          </div>
        )}

        {step === "installing" && (
          <div className="space-y-3 py-2">
            <p className="text-sm">
              {detail ? (
                <>
                  {status}
                  {status && " — "}
                  <span className="text-muted-foreground">{detail}</span>
                </>
              ) : (
                status || "Preparing..."
              )}
            </p>
            <div className="flex items-center gap-3">
              <Progress value={progress} className="flex-1 h-3" />
              <span className="text-sm font-medium w-12 text-right">{Math.round(progress)}%</span>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={handleCancelInstall}>
                Cancel
              </Button>
            </DialogFooter>
            {stuck && (
              <div className="rounded-md border border-status-busy/40 bg-status-busy/10 p-3 space-y-2">
                <p className="text-sm text-status-busy">
                  Taking longer than expected. Possible causes:
                </p>
                <ul className="text-xs text-muted-foreground list-disc list-inside space-y-0.5">
                  <li>Network or firewall blocking the download</li>
                  <li>Auth expired – try Refresh Auth in Settings</li>
                </ul>
                <div className="pt-1 flex flex-wrap gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={async () => {
                      try {
                        const { api } = await import("@/api/client");
                        const res = await api<{ logs: string }>("/api/debug/recent-logs");
                        const header = `--- Install stuck, no output ---\nFrontend log: ${statusLog.join(" | ") || "(none)"}\n\nBackend logs:\n`;
                        await navigator.clipboard.writeText(
                          header + (res?.logs ?? "(failed to fetch)"),
                        );
                        toast.success("Debug info copied");
                      } catch {
                        const header = `--- Install stuck ---\nFrontend: ${statusLog.join(" | ") || "no output"}\n`;
                        await navigator.clipboard.writeText(header);
                        toast.success("Debug info copied");
                      }
                    }}
                  >
                    Copy debug info
                  </Button>
                  {statusLog.length > 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 text-xs"
                      onClick={() => {
                        navigator.clipboard.writeText(statusLog.join("\n"));
                        toast.success("Log copied");
                      }}
                    >
                      Copy frontend log
                    </Button>
                  )}
                </div>
                {statusLog.length > 0 ? (
                  <pre className="text-xs text-muted-foreground font-mono bg-background/50 rounded p-2 max-h-24 overflow-y-auto whitespace-pre-wrap wrap-break-word">
                    {statusLog.join("\n")}
                  </pre>
                ) : (
                  <p className="text-xs text-muted-foreground pt-1">
                    No output received. Copy debug info and share when reporting the issue.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {step === "done" && result && (
          <div className="space-y-3 py-2">
            <p
              className={`flex items-center gap-2 text-sm font-medium ${result.ok ? "text-status-running" : "text-status-crashed"}`}
            >
              {result.ok ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              ) : (
                <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
              )}
              {result.message}
            </p>
            {!result.ok && (
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  try {
                    const { api } = await import("@/api/client");
                    const res = await api<{ logs: string }>("/api/debug/recent-logs");
                    const header = `--- Install failed ---\nError: ${result.message}\n\nBackend logs:\n`;
                    await navigator.clipboard.writeText(
                      header + (res?.logs ?? "(failed to fetch)"),
                    );
                    toast.success("Debug info copied");
                  } catch {
                    await navigator.clipboard.writeText(
                      `--- Install failed ---\nError: ${result.message}`,
                    );
                    toast.success("Copied");
                  }
                }}
              >
                Copy debug info
              </Button>
            )}
            <DialogFooter>
              <Button onClick={handleClose}>{result.ok ? "Done" : "Close"}</Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
