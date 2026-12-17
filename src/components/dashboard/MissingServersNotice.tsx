import { FolderOpen, FolderSearch, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { useForgetMissingInstances, useMissingInstances } from "@/api/hooks/useMissingInstances";
import { useUpdateSettings } from "@/api/hooks/useSettings";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { canPickFolder, pickFolder } from "@/lib/pickFolder";

/**
 * Tells the user when servers the manager remembers are no longer on disk (moved, renamed,
 * deleted, or a drive that isn't connected). Nothing here touches files: "Forget these"
 * only removes the names from the list; saved settings stay.
 */
export function MissingServersNotice() {
  const { data } = useMissingInstances();
  const forget = useForgetMissingInstances();
  const updateSettings = useUpdateSettings();
  const [confirmOpen, setConfirmOpen] = useState(false);

  if (!data) return null;
  const { root_dir: rootDir, root_exists: rootExists, missing } = data;
  const rootMissing = !!rootDir && !rootExists;
  if (!rootMissing && missing.length === 0) return null;

  const handleChoose = async () => {
    const picked = await pickFolder();
    if (picked) updateSettings.mutate({ root_dir: picked });
  };

  const handleOpen = async () => {
    const { openPathInExplorer } = await import("@/lib/openPath");
    await openPathInExplorer(rootDir);
  };

  const handleForget = () => {
    forget.mutate(missing, { onSettled: () => setConfirmOpen(false) });
  };

  const count = missing.length;
  const noun = count === 1 ? "server" : "servers";

  return (
    <section
      aria-label="Missing servers"
      className="space-y-3 rounded-lg border border-status-busy/40 bg-status-busy/10 px-4 py-3"
    >
      <div className="flex items-start gap-3">
        <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-status-busy" aria-hidden="true" />
        <div className="min-w-0 space-y-1">
          {rootMissing ? (
            <>
              <p className="text-sm font-semibold">
                Your servers folder <span className="break-all font-mono">{rootDir}</span> can't be
                found
              </p>
              <p className="text-sm text-muted-foreground">
                If it's on an external or network drive, connect it and this will clear.
              </p>
            </>
          ) : (
            <>
              <p className="text-sm font-semibold">
                {count} {noun} {count === 1 ? "wasn't" : "weren't"} found in{" "}
                <span className="break-all font-mono">{rootDir}</span>
              </p>
              <ul className="list-disc pl-5 text-sm">
                {missing.map((name) => (
                  <li key={name}>{name}</li>
                ))}
              </ul>
              <p className="text-sm text-muted-foreground">
                They may have been moved, renamed or deleted outside the app. Nothing has been
                deleted by the manager.
              </p>
            </>
          )}
        </div>
      </div>
      <div className="flex flex-wrap gap-2 pl-7">
        {canPickFolder() && (
          <Button
            size="sm"
            variant="outline"
            onClick={handleChoose}
            disabled={updateSettings.isPending}
            className="gap-1.5"
          >
            <FolderSearch aria-hidden="true" />
            Choose servers folder
          </Button>
        )}
        {rootExists && canPickFolder() && (
          <Button size="sm" variant="outline" onClick={handleOpen} className="gap-1.5">
            <FolderOpen aria-hidden="true" />
            Open folder
          </Button>
        )}
        {!rootMissing && count > 0 && (
          <Button size="sm" variant="outline" onClick={() => setConfirmOpen(true)}>
            Forget these
          </Button>
        )}
      </div>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent hideOverlay>
          <DialogHeader>
            <DialogTitle>Forget missing servers</DialogTitle>
            <DialogDescription>
              Remove {count} {noun} from the manager's list? No files are touched, and their saved
              settings are kept in case you bring them back.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleForget} disabled={forget.isPending}>
              {forget.isPending ? "Removing..." : "Forget"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
