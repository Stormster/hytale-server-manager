import { TriangleAlert } from "lucide-react";

/** Non-blocking warning for a servers folder inside a cloud-synced folder. Renders nothing without a provider. */
export function CloudSyncWarning({ provider }: { provider?: string | null }) {
  if (!provider) return null;
  return (
    <p
      role="status"
      className="flex items-start gap-2 rounded-md border border-status-busy/40 bg-status-busy/10 px-3 py-2 text-xs text-foreground"
    >
      <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-busy" aria-hidden="true" />
      <span>
        This folder is synced by {provider}. Running servers in a synced folder can corrupt worlds
        and backups. Choose a folder outside {provider}.
      </span>
    </p>
  );
}
