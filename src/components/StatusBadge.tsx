import { type ServerState, StatusIndicator } from "@/components/StatusIndicator";

type StatusVariant = "ok" | "warning" | "error" | "info" | "neutral";

/** Older call sites pass a colour variant; each maps to a state of the status language. */
const variantState: Record<StatusVariant, ServerState> = {
  ok: "running",
  warning: "warning",
  error: "crashed",
  info: "info",
  neutral: "stopped",
};

interface StatusBadgeProps {
  text: string;
  variant?: StatusVariant;
  /** Overrides `variant` with an exact state (e.g. "stopping", "restarting"). */
  state?: ServerState;
  className?: string;
}

/** Status shape + colour + text (StatusIndicator), with the original text/variant API. */
export function StatusBadge({ text, variant = "neutral", state, className }: StatusBadgeProps) {
  return (
    <StatusIndicator state={state ?? variantState[variant]} label={text} className={className} />
  );
}
