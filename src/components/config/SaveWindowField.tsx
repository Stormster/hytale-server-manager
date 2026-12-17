import { FormRow } from "@/components/common/FormRow";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** Same limits and default as the backend (services/settings.py, services/server.py). */
export const SAVE_WINDOW_MIN = 10;
export const SAVE_WINDOW_MAX = 600;
export const SAVE_WINDOW_DEFAULT = 90;

export type SaveWindowParse = { ok: true; seconds: number | null } | { ok: false; error: string };

/** "" means the default (null); otherwise a whole number of seconds inside the allowed range. */
export function parseSaveWindow(text: string): SaveWindowParse {
  const t = text.trim();
  if (t === "") return { ok: true, seconds: null };
  const n = /^\d+$/.test(t) ? Number(t) : Number.NaN;
  if (!(n >= SAVE_WINDOW_MIN && n <= SAVE_WINDOW_MAX)) {
    return {
      ok: false,
      error: `Save window must be a whole number from ${SAVE_WINDOW_MIN} to ${SAVE_WINDOW_MAX} seconds.`,
    };
  }
  return { ok: true, seconds: n };
}

/**
 * A stored value as the backend applies it: clamped to the range (and rounded for the text box),
 * so an old or hand-edited value such as 90.5 or 900 never blocks saving the other settings.
 */
export function storedSaveWindow(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(SAVE_WINDOW_MAX, Math.max(SAVE_WINDOW_MIN, value));
}

export function saveWindowText(value: unknown): string {
  const seconds = storedSaveWindow(value);
  return seconds === null ? "" : String(Math.round(seconds));
}

interface SaveWindowFieldProps {
  /** Text in the box; empty means "use the default". */
  value: string;
  onChange: (value: string) => void;
  /** The saved value (null = default); the "Current" line shows this, not the unsaved text. */
  savedSeconds: number | null;
}

export function SaveWindowField({ value, onChange, savedSeconds }: SaveWindowFieldProps) {
  const parsed = parseSaveWindow(value);
  return (
    <FormRow
      htmlFor="save-window"
      label="Save window"
      hint={`How long the server gets to save the world when you stop it, before it is forced to close. Default ${SAVE_WINDOW_DEFAULT} s.`}
    >
      <div className="flex items-center gap-2">
        <Input
          id="save-window"
          type="text"
          inputMode="numeric"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={String(SAVE_WINDOW_DEFAULT)}
          aria-invalid={!parsed.ok}
          className="h-8 w-24 font-mono text-xs"
        />
        <span className="text-xs text-muted-foreground">seconds</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 text-xs"
          disabled={value === ""}
          onClick={() => onChange("")}
        >
          Reset to default
        </Button>
      </div>
      <p className="text-xs text-muted-foreground" data-testid="save-window-effective">
        Current: {savedSeconds ?? SAVE_WINDOW_DEFAULT} s{savedSeconds === null ? " (default)" : ""}
      </p>
      {!parsed.ok && (
        <p className="text-xs text-destructive" role="alert">
          {parsed.error}
        </p>
      )}
    </FormRow>
  );
}
