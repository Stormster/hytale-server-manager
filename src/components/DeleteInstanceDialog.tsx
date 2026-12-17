import { useState } from "react";
import { useDeleteInstance } from "@/api/hooks/useInstances";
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

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  instanceName: string | null;
}

export function DeleteInstanceDialog({ open, onOpenChange, instanceName }: Props) {
  const [deleteFiles, setDeleteFiles] = useState(true);
  const deleteInstance = useDeleteInstance();

  const handleDelete = () => {
    if (!instanceName) return;
    deleteInstance.mutate(
      { name: instanceName, deleteFiles },
      {
        onSuccess: () => {
          handleClose();
        },
      },
    );
  };

  const handleClose = () => {
    setDeleteFiles(true);
    deleteInstance.reset();
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent hideOverlay>
        <DialogHeader>
          <DialogTitle>Remove Server Instance</DialogTitle>
          <DialogDescription>
            {instanceName
              ? `Remove "${instanceName}" from the manager?`
              : "Remove this server instance?"}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex items-start gap-3 space-x-2">
            <input
              id="delete-files"
              type="checkbox"
              checked={deleteFiles}
              onChange={(e) => setDeleteFiles(e.target.checked)}
              className="mt-1 h-4 w-4 rounded border-2 border-input bg-background accent-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            />
            <div className="grid gap-1.5 leading-none">
              <Label htmlFor="delete-files" className="cursor-pointer text-sm font-medium">
                Delete files from disk
              </Label>
              <p className="text-xs text-muted-foreground">
                {deleteFiles
                  ? "The server folder will be permanently deleted."
                  : "Only remove from the manager. Files stay in your servers folder."}
              </p>
            </div>
          </div>

          {deleteInstance.isError && (
            <p className="text-sm text-status-crashed">{(deleteInstance.error as Error).message}</p>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={handleClose}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={handleDelete}
              disabled={deleteInstance.isPending}
            >
              {deleteInstance.isPending ? "Removing…" : "Remove"}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
