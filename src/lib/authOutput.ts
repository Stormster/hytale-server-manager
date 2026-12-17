/**
 * Parse OAuth device-flow output from the Hytale downloader / server.
 * Extracts the auth URL and user code for display in the GUI.
 */
export interface ParsedAuthOutput {
  authUrl: string | null;
  baseUrl: string | null;
  code: string | null;
}

const URL_RE = /https:\/\/oauth\.accounts\.hytale\.com\/[^\s<>"{}|\\^`[\]]+/g;
const CODE_RE = /(?:Authorization code|user_code=)(?:\s*:\s*)?([a-z0-9]+(?:-[a-z0-9]+)?)/i;

function userCodeFromUrl(url: string): string | null {
  try {
    return new URL(url).searchParams.get("user_code");
  } catch {
    const m = url.match(/[?&]user_code=([a-z0-9-]+)/i);
    return m?.[1] ?? null;
  }
}

/**
 * Wrap a Hytale device-code URL (/oauth2/device/...) in the account login flow so that
 * signing in returns to the device page. Opening the verify URL directly while signed out
 * drops the user on /settings and orphans the code, because the identity provider does not
 * set return_to on its own.
 *
 * Only device URLs are wrapped. A standard authorize URL (/oauth2/auth, printed by the
 * server's "auth login browser" flow) already sends a signed-out user through login and
 * back; wrapping it breaks the flow for a signed-in user, who lands on /settings instead.
 * Non-Hytale URLs are passed through.
 */
export function buildSignInUrl(url: string): string {
  if (!isDeviceUrl(url)) return url;
  return `https://accounts.hytale.com/login?return_to=${encodeURIComponent(url)}`;
}

/** True for a Hytale device-code URL (/oauth2/device or below), the only kind buildSignInUrl wraps. */
export function isDeviceUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.hostname !== "oauth.accounts.hytale.com") return false;
    const path = u.pathname.toLowerCase();
    return path === "/oauth2/device" || path.startsWith("/oauth2/device/");
  } catch {
    return false;
  }
}

/** Format an 8-char device code as XXXX-XXXX to match the Hytale authorize page. */
export function formatAuthCode(code: string): string {
  const clean = code.replace(/[^a-zA-Z0-9]/g, "");
  if (clean.length === 8) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return code;
}

export function parseAuthOutput(lines: string[]): ParsedAuthOutput {
  const text = lines.join("\n");
  const urls = text.match(URL_RE) ?? [];

  const authUrl = urls.find((u) => u.includes("user_code=")) ?? urls[0] ?? null;
  const baseUrl = urls.find((u) => !u.includes("user_code=")) ?? null;

  const codeFromUrl = authUrl ? userCodeFromUrl(authUrl) : null;
  const codeMatch = text.match(CODE_RE);
  const code = codeFromUrl ?? codeMatch?.[1] ?? null;

  return { authUrl, baseUrl, code };
}

export const AUTH_NEEDED = /no server tokens configured/i;
export const AUTH_ALREADY_LOADED = /token refresh scheduled|session service client initialized/i;
export const AUTH_SUCCESS = /authentication successful/i;
export const PERSISTENCE_DONE =
  /credential storage changed to:\s*\w+|swapped credential store to:\s*\w+/i;

const AUTH_RELEVANT =
  /oauth\.accounts\.hytale\.com|authorization code|user_code=|authentication successful|credential storage changed to|swapped credential store to/i;

/** Most auth-relevant lines kept: a login prints a handful. */
const MAX_RELEVANT_LINES = 200;

/**
 * Watches console lines for the server's login output without ever re-reading
 * old lines: each line is tested once as it arrives. `relevant` holds only the
 * lines the auth modal needs (plus the line after each, because the code can
 * wrap onto the next line), so the modal parses a few lines, not the console.
 */
export class AuthLineTracker {
  needed = false;
  loaded = false;
  relevant: string[] = [];
  private carry = false;

  /** Feed lines in arrival order. Returns true when `needed`, `loaded` or `relevant` changed. */
  feed(lines: readonly string[]): boolean {
    let changed = false;
    for (const line of lines) {
      if (!this.needed && AUTH_NEEDED.test(line)) {
        this.needed = true;
        changed = true;
      }
      if (!this.loaded && AUTH_ALREADY_LOADED.test(line)) {
        this.loaded = true;
        changed = true;
      }
      if (this.carry || AUTH_RELEVANT.test(line)) {
        this.carry = AUTH_RELEVANT.test(line);
        this.relevant.push(line);
        if (this.relevant.length > MAX_RELEVANT_LINES) this.relevant.shift();
        changed = true;
      }
    }
    if (changed) this.relevant = [...this.relevant];
    return changed;
  }

  reset(): void {
    this.needed = false;
    this.loaded = false;
    this.relevant = [];
    this.carry = false;
  }
}
