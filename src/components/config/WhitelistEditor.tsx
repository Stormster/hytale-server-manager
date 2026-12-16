import { Plus, Trash2, Users } from "lucide-react";
import { useMemo } from "react";
import { EmptyState } from "@/components/common/EmptyState";
import { SectionHeader } from "@/components/common/SectionHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

interface WhitelistEditorProps {
  content: string;
  onChange: (content: string) => void;
  statusMsg: string;
  onSave: () => void;
  isSaving: boolean;
}

interface WhitelistData {
  enabled?: boolean;
  list?: string[];
}

export function WhitelistEditor({
  content,
  onChange,
  statusMsg,
  onSave,
  isSaving,
}: WhitelistEditorProps) {
  const { data, error } = useMemo(() => {
    try {
      const parsed: unknown = JSON.parse(content);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          data: null,
          error: "Unrecognized format: expected a JSON object.",
        };
      }
      const d = parsed as WhitelistData;
      if (d.enabled !== undefined && typeof d.enabled !== "boolean") {
        return {
          data: null,
          error: "Unrecognized format: enabled must be true or false.",
        };
      }
      if (
        d.list !== undefined &&
        (!Array.isArray(d.list) || d.list.some((entry) => typeof entry !== "string"))
      ) {
        return {
          data: null,
          error: "Unrecognized format: list must contain only player names or UUID strings.",
        };
      }
      return { data: d, error: null };
    } catch (e) {
      return { data: null, error: `Invalid JSON: ${(e as Error).message}` };
    }
  }, [content]);

  if (error) {
    return (
      <div className="flex flex-col gap-4">
        <div className="rounded-md border border-destructive/50 bg-destructive/10 p-3">
          <p className="text-sm font-medium text-destructive">
            This file cannot be safely edited as a form.
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {error} Switch to Raw JSON to inspect or edit it without losing data.
          </p>
        </div>
        <div className="flex justify-end border-t border-border pt-3">
          <Button size="sm" disabled>
            Save
          </Button>
        </div>
      </div>
    );
  }

  if (!data) return null;

  const enabled = Boolean(data.enabled ?? false);
  const list = Array.isArray(data.list) ? [...data.list] : [];

  const setEnabled = (v: boolean) => {
    onChange(JSON.stringify({ ...data, enabled: v, list }, null, 2));
  };

  const setList = (newList: string[]) => {
    onChange(JSON.stringify({ ...data, enabled, list: newList }, null, 2));
  };

  const addEntry = () => {
    setList([...list, ""]);
  };

  const updateEntry = (index: number, value: string) => {
    const next = [...list];
    next[index] = value;
    setList(next);
  };

  const removeEntry = (index: number) => {
    setList(list.filter((_, i) => i !== index));
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3 rounded-md border border-border bg-background/40 px-3 py-2.5">
        <Label htmlFor="whitelistEnabled" className="text-sm">
          Enable whitelist
        </Label>
        <Switch id="whitelistEnabled" checked={enabled} onCheckedChange={setEnabled} />
      </div>

      <div className="space-y-2">
        <SectionHeader
          icon={Users}
          trailing={
            <Button type="button" variant="outline" size="sm" onClick={addEntry}>
              <Plus className="mr-1 h-3.5 w-3.5" />
              Add
            </Button>
          }
        >
          Allowed players
        </SectionHeader>
        <div className="max-h-72 space-y-1.5 overflow-y-auto rounded-md border border-border p-2">
          {list.length === 0 ? (
            <EmptyState title="No entries" className="py-4">
              Click Add to allow a player.
            </EmptyState>
          ) : (
            list.map((entry, i) => (
              <div key={i} className="flex items-center gap-2">
                <Input
                  value={entry}
                  onChange={(e) => updateEntry(i, e.target.value)}
                  placeholder="UUID or username"
                  className="h-8 flex-1 text-sm"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 shrink-0"
                  onClick={() => removeEntry(i)}
                  title="Remove"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="flex items-center justify-between border-t border-border pt-3">
        <span className="text-xs text-muted-foreground">{statusMsg}</span>
        <Button size="sm" onClick={onSave} disabled={isSaving}>
          {isSaving ? "Saving..." : "Save"}
        </Button>
      </div>
    </div>
  );
}
