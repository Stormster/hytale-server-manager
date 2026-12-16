import { describe, expect, it } from "vitest";
import { buildSignInUrl, formatAuthCode, parseAuthOutput } from "./authOutput";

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
  it("wraps Hytale OAuth URLs in the login flow with an encoded return_to", () => {
    const url = `${VERIFY}?user_code=abcd-1234`;
    expect(buildSignInUrl(url)).toBe(
      `https://accounts.hytale.com/login?return_to=${encodeURIComponent(url)}`,
    );
  });

  it("passes other hosts through unchanged", () => {
    expect(buildSignInUrl("https://example.com/x")).toBe("https://example.com/x");
  });

  it("passes unparsable input through unchanged", () => {
    expect(buildSignInUrl("not a url")).toBe("not a url");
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
