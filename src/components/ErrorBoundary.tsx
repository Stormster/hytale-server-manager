import { Copy, RotateCcw, TriangleAlert } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";

interface ErrorBoundaryProps {
  children: ReactNode;
  /** "app" wraps the whole UI (main.tsx); "view" wraps the active page (App.tsx). */
  scope?: "app" | "view";
  /** Name shown in the panel and in the copied details, e.g. "Dashboard". */
  name?: string;
  /** Called once when a render error is caught (after React's own logging). */
  onError?: (error: Error, info: ErrorInfo) => void;
  /**
   * When any of these change while the error panel shows, the boundary resets (e.g. the active
   * instance). Unlike a `key`, this doesn't remount healthy children.
   */
  resetKeys?: readonly unknown[];
}

interface ErrorBoundaryState {
  error: Error | null;
  componentStack: string | null;
}

/**
 * Catches a render error below it and shows a calm panel instead of a blank window.
 * "Reload view" clears the error and renders the children again; give the boundary a
 * `key` that changes on navigation so leaving the page clears it too.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, componentStack: null };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return { error: toError(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const err = toError(error);
    this.setState({ componentStack: info.componentStack ?? null });
    console.error(`[ErrorBoundary:${this.props.scope ?? "view"}]`, err, info.componentStack);
    this.props.onError?.(err, info);
  }

  componentDidUpdate(prev: ErrorBoundaryProps): void {
    if (this.state.error && keysChanged(prev.resetKeys, this.props.resetKeys)) this.reset();
  }

  reset = (): void => {
    this.setState({ error: null, componentStack: null });
  };

  render(): ReactNode {
    const { error, componentStack } = this.state;
    if (!error) return this.props.children;
    return (
      <ErrorPanel
        error={error}
        componentStack={componentStack}
        scope={this.props.scope ?? "view"}
        name={this.props.name}
        onReset={this.reset}
      />
    );
  }
}

function keysChanged(a: readonly unknown[] = [], b: readonly unknown[] = []): boolean {
  return a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
}

function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(typeof value === "string" ? value : "Unknown error");
}

/** Plain-text report for "Copy details". */
export function formatErrorDetails(
  error: Error,
  componentStack: string | null,
  name?: string,
): string {
  const lines = [
    `Hytale Server Manager error${name ? ` in ${name}` : ""}`,
    `${error.name}: ${error.message}`,
  ];
  if (error.stack) lines.push("", "Stack:", error.stack);
  if (componentStack) lines.push("", "Component stack:", componentStack.trim());
  return lines.join("\n");
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the textarea fallback (clipboard API blocked or missing).
  }
  const ta = document.createElement("textarea");
  try {
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

function ErrorPanel({
  error,
  componentStack,
  scope,
  name,
  onReset,
}: {
  error: Error;
  componentStack: string | null;
  scope: "app" | "view";
  name?: string;
  onReset: () => void;
}) {
  const [copied, setCopied] = useState<"idle" | "ok" | "failed">("idle");
  const title =
    scope === "app"
      ? "Something went wrong"
      : `${name ? `The ${name} page` : "This page"} ran into a problem`;

  const handleCopy = async () => {
    const ok = await copyText(formatErrorDetails(error, componentStack, name));
    setCopied(ok ? "ok" : "failed");
  };

  return (
    <div
      className={
        scope === "app"
          ? "flex h-screen w-screen items-center justify-center bg-background p-6"
          : "flex w-full justify-center p-6"
      }
    >
      <div
        role="alert"
        data-error-boundary={scope}
        className="w-full max-w-xl select-text rounded-md border border-border bg-card p-5"
      >
        <div className="flex items-start gap-3">
          <TriangleAlert
            aria-hidden="true"
            className="mt-0.5 h-5 w-5 shrink-0 text-status-crashed"
            strokeWidth={2.25}
          />
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="text-base font-bold text-foreground">{title}</h2>
            <p className="text-sm text-muted-foreground">
              {scope === "app"
                ? "The window hit an unexpected error. Your servers keep running."
                : "The rest of the app still works, and your servers keep running. Reload the view to try again."}
            </p>
          </div>
        </div>
        <pre className="mt-4 max-h-40 overflow-auto rounded-sm border border-border bg-background px-3 py-2 font-mono text-xs whitespace-pre-wrap break-words text-foreground">
          {error.message || error.name}
        </pre>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={onReset}>
            <RotateCcw />
            Reload view
          </Button>
          <Button size="sm" variant="outline" onClick={handleCopy}>
            <Copy />
            Copy details
          </Button>
          <span className="text-xs text-muted-foreground" aria-live="polite">
            {copied === "ok" ? "Copied" : copied === "failed" ? "Couldn't copy" : ""}
          </span>
        </div>
      </div>
    </div>
  );
}
