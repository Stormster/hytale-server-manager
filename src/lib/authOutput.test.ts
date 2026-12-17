import { describe, expect, it } from "vitest";
import {
  AuthLineTracker,
  buildSignInUrl,
  formatAuthCode,
  isDeviceUrl,
  parseAuthOutput,
} from "./authOutput";

const VERIFY = "https://oauth.accounts.hytale.com/oauth2/device/verify";

describe("parseAuthOutput", () => {
  it("returns nulls when there is no auth output", () => {
    expect(parseAuthOutput(["Downloading server...", "done"])).toEqual({
      authUrl: null,
      baseUrl: null,
      code: null,
    });
  });

  it("extracts the verify URL, the full URL and the user code", () => {
    const out = parseAuthOutput([
      "Open this URL to sign in:",
      VERIFY,
      `Or visit ${VERIFY}?user_code=abcd-1234 directly`,
    ]);
    expect(out.baseUrl).toBe(VERIFY);
    expect(out.authUrl).toBe(`${VERIFY}?user_code=abcd-1234`);
    expect(out.code).toBe("abcd-1234");
  });

  it("falls back to the 'Authorization code:' line when the URL has no code", () => {
    const out = parseAuthOutput([VERIFY, "Authorization code: WXYZ-9876"]);
    expect(out.authUrl).toBe(VERIFY);
    expect(out.code).toBe("WXYZ-9876");
  });

  it("ignores URLs on other hosts", () => {
    const out = parseAuthOutput(["see https://evil.example.com/oauth?user_code=zzzz-0000"]);
    expect(out.authUrl).toBeNull();
    expect(out.code).toBe("zzzz-0000");
  });
});

describe("buildSignInUrl", () => {
  it("wraps Hytale device URLs in the login flow with an encoded return_to", () => {
    const url = `${VERIFY}?user_code=abcd-1234`;
    expect(buildSignInUrl(url)).toBe(
      `https://accounts.hytale.com/login?return_to=${encodeURIComponent(url)}`,
    );
  });

  it("opens the server's browser-flow authorize URL exactly as printed", () => {
    const url =
      "https://oauth.accounts.hytale.com/oauth2/auth?response_type=code&client_id=hytale-server&redirect_uri=https%3A%2F%2Faccounts.hytale.com%2Fconsent%2Fclient&scope=openid+offline+auth%3Aserver&state=abc&code_challenge=xyz&code_challenge_method=S256";
    expect(buildSignInUrl(url)).toBe(url);
  });

  it("wraps the bare device verify page too", () => {
    expect(buildSignInUrl(VERIFY)).toBe(
      `https://accounts.hytale.com/login?return_to=${encodeURIComponent(VERIFY)}`,
    );
  });

  it("opens the URL from real server output unwrapped, end to end", () => {
    const printed =
      "https://oauth.accounts.hytale.com/oauth2/auth?response_type=code&client_id=hytale-server&redirect_uri=https%3A%2F%2Faccounts.hytale.com%2Fconsent%2Fclient&scope=openid+offline+auth%3Aserver&state=eyJzdGF0ZSI6IkRzcyIsInBvcnQiOiI2MTU0NyJ9&code_challenge=ihYQvoWE11n7IXWxEWxEecjy6O42GdD32NRAIBOgcNU&code_challenge_method=S256";
    const lines = [
      "[2026/12/17 19:43:19   INFO]                [CommandManager] Console executed command: auth login Browser",
      "Starting OAuth2 browser flow. Check browser or console for URL.",
      "[2026/12/17 19:43:19   INFO]               [AbstractCommand] Starting OAuth browser flow...",
      `[2026/12/17 19:43:19   INFO]               [AbstractCommand] ${printed}`,
    ];
    const { authUrl, code } = parseAuthOutput(lines);
    expect(authUrl).toBe(printed);
    expect(code).toBeNull();
    expect(buildSignInUrl(authUrl!)).toBe(printed);
  });

  it("passes other hosts through unchanged", () => {
    expect(buildSignInUrl("https://example.com/x")).toBe("https://example.com/x");
  });

  it("passes unparsable input through unchanged", () => {
    expect(buildSignInUrl("not a url")).toBe("not a url");
  });
});

describe("isDeviceUrl", () => {
  it("matches only the device path and its children", () => {
    expect(isDeviceUrl(VERIFY)).toBe(true);
    expect(isDeviceUrl("https://oauth.accounts.hytale.com/oauth2/device")).toBe(true);
    expect(isDeviceUrl("https://oauth.accounts.hytale.com/OAuth2/Device/verify")).toBe(true);
    expect(isDeviceUrl("https://oauth.accounts.hytale.com/oauth2/devicefoo")).toBe(false);
    expect(isDeviceUrl("https://oauth.accounts.hytale.com/oauth2/auth?x=1")).toBe(false);
    expect(isDeviceUrl("https://example.com/oauth2/device/verify")).toBe(false);
    expect(isDeviceUrl("not a url")).toBe(false);
  });
});

describe("formatAuthCode", () => {
  it("formats 8 characters as XXXX-XXXX", () => {
    expect(formatAuthCode("abcd1234")).toBe("abcd-1234");
    expect(formatAuthCode("abcd-1234")).toBe("abcd-1234");
  });

  it("leaves other lengths alone", () => {
    expect(formatAuthCode("abc123")).toBe("abc123");
  });
});

describe("AuthLineTracker", () => {
  const NEEDED = "[WARN] No server tokens configured. Use /auth login";
  const LOADED = "[INFO] Token refresh scheduled in 3600s";

  it("detects the same states as scanning the joined console text", () => {
    const t = new AuthLineTracker();
    expect(t.feed(["booting", "loading"])).toBe(false);
    expect(t.needed).toBe(false);
    expect(t.feed([NEEDED])).toBe(true);
    expect(t.needed).toBe(true);
    expect(t.loaded).toBe(false);
    expect(t.feed([LOADED])).toBe(true);
    expect(t.loaded).toBe(true);
  });

  it("detects the alternate loaded message", () => {
    const t = new AuthLineTracker();
    t.feed(["Session Service Client initialized"]);
    expect(t.loaded).toBe(true);
  });

  it("keeps only auth-relevant lines for the modal", () => {
    const t = new AuthLineTracker();
    t.feed(["noise 1", `Visit ${VERIFY}?user_code=abcd-1234`, "noise 2", "noise 3"]);
    expect(parseAuthOutput(t.relevant)).toMatchObject({ code: "abcd-1234" });
    expect(t.relevant.length).toBeLessThanOrEqual(2);
  });

  it("keeps the line after a relevant one, for a code that wraps", () => {
    const t = new AuthLineTracker();
    t.feed(["Authorization code:", "abcd-1234", "noise"]);
    expect(parseAuthOutput(t.relevant).code).toBe("abcd-1234");
  });

  it("gives the same answer however lines are batched", () => {
    const lines = [
      "a",
      `Open ${VERIFY}`,
      `Code: ${VERIFY}?user_code=wxyz-9876`,
      "Authentication successful!",
      "b",
    ];
    const whole = new AuthLineTracker();
    whole.feed(lines);
    const single = new AuthLineTracker();
    for (const l of lines) single.feed([l]);
    expect(single.relevant).toEqual(whole.relevant);
    expect(parseAuthOutput(whole.relevant)).toEqual(parseAuthOutput(lines));
  });

  it("bounds the lines it keeps", () => {
    const t = new AuthLineTracker();
    for (let i = 0; i < 1000; i++) t.feed([`user_code=aaaa-${i}`]);
    expect(t.relevant.length).toBeLessThanOrEqual(200);
  });

  it("resets", () => {
    const t = new AuthLineTracker();
    t.feed([NEEDED, `user_code=aaaa-1111`]);
    t.reset();
    expect(t).toMatchObject({ needed: false, loaded: false, relevant: [] });
  });
});
